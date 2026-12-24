import {createHash} from 'crypto';

import base64url from 'base64url';
import {
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  LOGIN_CONSENT_ID_PROVISIONING_WEBHOOK_VDXF_KEY,
  LOGIN_CONSENT_REDIRECT_VDXF_KEY,
  LOGIN_CONSENT_REQUEST_VDXF_KEY,
  LOGIN_CONSENT_RESPONSE_VDXF_KEY,
  LOGIN_CONSENT_WEBHOOK_VDXF_KEY,
  LoginConsentRequest,
  LoginConsentResponse,
} from 'verus-typescript-primitives';

import {chainTickerOf} from '../../utils/genericRequest';
import {
  bindRedirectToRequest,
  createWebhookRequestConfig,
  parseBrowserRedirectUrl,
  parsePublicHttpsUrl,
  postWebhookWithDeadline,
  snapshotRequestRedirects,
} from '../../utils/loginConsentSecurity';
import {assertSupportedLoginRequest} from '../../utils/requestRules';
import {
  consentWindowsOf,
  Deeplink,
  LoginConsentUiDependencies,
  MultiURIResult,
  OriginInfo,
  PendingEntry,
  ProvisioningSession,
  ProvisioningTarget,
  RequestRedirect,
  SingleURIResult,
} from './consentwindows';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export = (api: any, dependencies: LoginConsentUiDependencies = {}) => {
  const {
    httpClient,
    externalShell,
    lookup,
    pendingRequests,
    pendingEntryIsLive,
    beginRequestVerification,
    matchingEntries,
    markSignatureVerified,
    beginVerifiedClaim,
    minimizeAfterPost,
    openConsentWindow,
    assertSignedIn,
  } = consentWindowsOf(api, dependencies);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi = {} as any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const requestFingerprint = (request: any): string =>
    createHash('sha256').update(new LoginConsentRequest(request).toBuffer()).digest('hex');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const responseRequestFingerprint = (response: any): string => {
    const parsedResponse = new LoginConsentResponse(response);
    return requestFingerprint(parsedResponse.decision.request);
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const provisioningWebhookForRequest = (request: any): string | null => {
    const parsedRequest = new LoginConsentRequest(request);
    const matches = (parsedRequest.challenge.provisioning_info || []).filter(
      item => item.vdxfkey === LOGIN_CONSENT_ID_PROVISIONING_WEBHOOK_VDXF_KEY.vdxfid
    );

    if (matches.length === 0) return null;
    if (matches.length !== 1 || typeof matches[0].data !== 'string') {
      throw new Error('Login consent request must contain exactly one provisioning webhook');
    }

    // Reject an unusable/unsafe endpoint before issuing a capability. DNS is
    // still resolved and pinned immediately before each outbound request.
    parsePublicHttpsUrl(matches[0].data);
    return matches[0].data;
  };

  // v1: the webhook is in provisioning_info and the challenge is the login challenge.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loginProvisioningTarget = (request: any): ProvisioningTarget | null => {
    const webhookUri = provisioningWebhookForRequest(request);
    if (webhookUri == null) return null;
    const loginRequest = new LoginConsentRequest(request);
    return {
      challengeId: loginRequest.challenge.challenge_id,
      webhookUri,
      signerId: loginRequest.signing_id,
    };
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.beginProvisioningRequestVerification = (capability: unknown, request: any) =>
    beginRequestVerification(capability, () => requestFingerprint(request));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.confirmLoginRequestSignature = (request: any): void =>
    markSignatureVerified(requestFingerprint(request));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.loginRequestChain = async (request: any): Promise<string> => {
    const fingerprint = requestFingerprint(request);
    const entry = [...pendingRequests.values()].find(
      candidate => pendingEntryIsLive(candidate) && candidate.fingerprint === fingerprint
    );
    if (entry == null) throw new Error('This sign-in is not the request this window is answering.');
    entry.chainTicker ??= await chainTickerOf(api, entry.systemId);

    return entry.chainTicker;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pendingResponseMatcher = (response: any) => {
    const fingerprint = responseRequestFingerprint(response);
    return (entry: PendingEntry) => entry.fingerprint === fingerprint;
  };

  // A v2 response names its request by hash; each window's request can be answered once.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matchingPendingEntries = (response: any): [number, PendingEntry][] =>
    matchingEntries(pendingResponseMatcher(response));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.hasPendingResponse = (response: any): boolean => {
    try {
      return matchingPendingEntries(response).length === 1;
    } catch {
      return false;
    }
  };

  // The consent window may only read the credentials of the app its focused request is from, and
  // only for a v2 request whose answer Desktop delivers encrypted, so credentials can only leave
  // sealed to the app. A v1 login has no way to ask for encryption, so it gets none.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.beginPendingResponse = (response: any) =>
    beginVerifiedClaim(pendingResponseMatcher(response));

  api.loginConsentUi.handle_redirect = async (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    response: any,
    redirectinfo: RequestRedirect,
    responseKey: string = LOGIN_CONSENT_RESPONSE_VDXF_KEY.vdxfid
  ): Promise<null> => {
    const {vdxfkey, uri} = redirectinfo;

    const handlers = new Map<string, () => Promise<null>>([
      [
        LOGIN_CONSENT_WEBHOOK_VDXF_KEY.vdxfid,
        async () => {
          const {url, config} = await createWebhookRequestConfig(uri, {lookup});
          minimizeAfterPost();
          await postWebhookWithDeadline(httpClient, url, response, config);
          return null;
        },
      ],
      [
        LOGIN_CONSENT_REDIRECT_VDXF_KEY.vdxfid,
        async () => {
          if (responseKey !== LOGIN_CONSENT_RESPONSE_VDXF_KEY.vdxfid) {
            throw new Error(`Unsupported response key for redirecting: ${responseKey}`);
          }

          const url = parseBrowserRedirectUrl(uri);
          const res = new LoginConsentResponse(response);
          url.searchParams.set(responseKey, base64url(res.toBuffer()));

          await externalShell.openExternal(url.toString());
          return null;
        },
      ],
    ]);

    const handler = handlers.get(vdxfkey);
    if (handler == null) {
      throw new Error('Unsupported login consent redirect type');
    }

    return handler();
  };

  // A request detail the consent window may have Desktop execute, as kind:hex. Both the request
  // and the route turn the detail into JSON and back the same way, so they compare equal.
  // An invoice is bound by its bytes, since its route reads it from the request. A data packet is
  // bound once per item and statement, each signed with its own approval.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const toLoginConsentDeeplink = (request: any): Deeplink =>
    request != null &&
    typeof request === 'object' &&
    typeof request.id === 'string' &&
    'data' in request
      ? request
      : {id: LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid, data: request};

  const snapshotLoginRequest = (deeplink: Deeplink) => {
    if (deeplink == null || typeof deeplink !== 'object') {
      throw new Error('Login consent deeplink is invalid');
    }
    if (deeplink.id !== LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid) {
      throw new Error('Unsupported login consent deeplink type');
    }

    const loginRequest = new LoginConsentRequest(deeplink.data);
    assertSupportedLoginRequest(loginRequest);

    return Object.freeze({
      fingerprint: requestFingerprint(deeplink.data),
      systemId: loginRequest.system_id,
      credentialScope:
        typeof deeplink.data?.signing_id === 'string' ? deeplink.data.signing_id : null,
      redirects: snapshotRequestRedirects(deeplink.data),
      signatureVerified: false,
    });
  };

  // The name Desktop used for opening a v1 login before generic requests, kept for its callers.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.request = (request: any, originInfo: any) => {
    const deeplink = toLoginConsentDeeplink(request);
    const handler =
      deeplink.id === GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid
        ? api.genericRequestUi
        : api.loginConsentUi;

    return handler.deeplink(deeplink, originInfo);
  };

  api.loginConsentUi.deeplink = async (
    deeplink: Deeplink,
    originInfo: OriginInfo
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> => {
    assertSignedIn();
    const snapshot = snapshotLoginRequest(deeplink);

    return openConsentWindow(deeplink, originInfo, {
      systemId: snapshot.systemId,
      push: {request: deeplink.data},
      targetOf: () => loginProvisioningTarget(deeplink.data),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      entryOf: (window: any, provisioning: ProvisioningSession | null): PendingEntry => ({
        fingerprint: snapshot.fingerprint,
        systemId: snapshot.systemId,
        credentialScope: snapshot.credentialScope,
        boundDetails: [],
        signatureVerified: snapshot.signatureVerified,
        answers: new Map(),
        credentials: new Map(),
        inFlight: false,
        window,
        provisioning,
      }),
      onResult: async (data: SingleURIResult | MultiURIResult) => {
        if (data.type === 'v2') {
          throw new Error('Login consent result does not match the original request');
        }

        if (data.redirect) {
          const boundRedirect = bindRedirectToRequest(
            {uri: data.redirect.uri, vdxfkey: data.redirect.type ?? data.redirect.vdxfkey},
            snapshot.redirects
          );
          await api.loginConsentUi.handle_redirect(data.response, boundRedirect, data.responseKey);
        }
      },
    });
  };

  api.setPost(
    '/plugin/builtin/verus_login_consent_ui/request',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {request} = req.body;
      const {app_id, builtin} = req.api_header;

      try {
        const retObj = {
          msg: 'success',
          result: await api.loginConsentUi.request(request, {
            id: app_id,
            search_builtin: builtin,
          }),
        };

        res.send(JSON.stringify(retObj));
      } catch (e) {
        const retObj = {
          msg: 'error',
          result: (e as Error).message,
        };

        res.send(JSON.stringify(retObj));
      }
    }
  );

  return api;
};