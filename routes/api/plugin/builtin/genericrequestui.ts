import {createHash} from 'crypto';

import base64url from 'base64url';
import {
  AppAuthorizationRequestOrdinalVDXFObject,
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  Credential,
  DataPacketRequestOrdinalVDXFObject,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GENERIC_RESPONSE_DEEPLINK_VDXF_KEY,
  GenericRequest,
  GenericResponse,
  IdentityUpdateRequestDetails,
  IdentityUpdateRequestOrdinalVDXFObject,
  ProvisionIdentityDetailsOrdinalVDXFObject,
  ResponseURI,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {hasAppAuthorizationRequest, requestsStorageIdentities} from 'verusid-ts-client';

import {appAuthorizationChecks, StorageIdentity} from '../../utils/appAuthorization';
import {delegatedOperationsOf, Reservation} from '../../utils/delegatedOperations';
import {
  assertConsentCaller,
  assertNamedSigner,
  assertSupportedRequest,
  parseGenericRequestHex,
  requestedCredentialKeys,
  requestHashOf,
  requestSystemOf,
} from '../../utils/genericRequest';
import {
  assertResponseAnswersRequest,
  storageIdentitiesIn,
} from '../../utils/genericResponseAnswers';
import {
  createWebhookRequestConfig,
  parseBrowserRedirectUrl,
  parsePublicHttpsUrl,
  postWebhookWithDeadline,
} from '../../utils/loginConsentSecurity';
import {assertSignInNotExpired, canBeUnsigned} from '../../utils/requestRules';
import {
  consentWindowsOf,
  Deeplink,
  DetailKind,
  LoginConsentUiDependencies,
  MultiURIResult,
  OriginInfo,
  PendingEntry,
  ProvisioningSession,
  ProvisioningTarget,
  ResponseURIJson,
  SingleURIResult,
} from './consentwindows';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('../../utils/constants/dev_options');

const snapshotResponseUris = (request: GenericRequest): readonly ResponseURIJson[] =>
  Object.freeze((request.responseURIs ?? []).map(uri => Object.freeze(uri.toJson())));

// Like bindRedirectToRequest: the consent window may only answer to URIs the request named.
const bindResponseUrisToRequest = (
  selectedUris: unknown,
  requestUris: readonly ResponseURIJson[]
): ResponseURIJson[] => {
  if (!Array.isArray(selectedUris)) {
    throw new Error('Generic response URI selection is invalid');
  }

  return selectedUris.map(selected => {
    if (selected == null || typeof selected.type !== 'string' || typeof selected.uri !== 'string') {
      throw new Error('Generic response URI selection is invalid');
    }

    const match = requestUris.find(({type, uri}) => type === selected.type && uri === selected.uri);
    if (match == null) {
      throw new Error('Generic response URI was not present in the original request');
    }

    return match;
  });
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export = (api: any, dependencies: LoginConsentUiDependencies = {}) => {
  const {
    httpClient,
    externalShell,
    lookup,
    pendingRequests,
    pendingEntryIsLive,
    beginRequestVerification,
    interactiveEntries,
    matchingEntries,
    assertSignatureVerified,
    assertSameIdentity,
    assertSameScope,
    markSignatureVerified,
    beginVerifiedClaim,
    minimizeAfterPost,
    openConsentWindow,
    assertSignedIn,
  } = consentWindowsOf(api, dependencies);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.genericRequestUi = {} as any;

  const operations = delegatedOperationsOf(api);

  const reserveOperation = async (
    request: GenericRequest,
    step: string,
    user?: string,
    keepAnswer = false
  ): Promise<Reservation | null> => {
    const expiresAt = await appAuthorizationChecks(api).delegatedUntil(ROOT_SYSTEM_NAME, request);
    if (expiresAt == null) return null;

    return operations.reserve(
      requestHashOf(request).toString('hex'),
      expiresAt,
      step,
      user,
      keepAnswer
    );
  };

  // Prefixed so a generic request window can never match a v1 response in sign_response.
  const genericRequestFingerprint = (request: GenericRequest): string =>
    `v2:${createHash('sha256').update(request.toBuffer()).digest('hex')}`;

  // v2: the webhook is the uri of the one provision identity detail, and the consent window
  // uses the request ID as the challenge ID (extractGenericProvisioningRequestContext).
  const genericProvisioningTarget = (request: GenericRequest): ProvisioningTarget | null => {
    const details = request.details.filter(
      (detail): detail is ProvisionIdentityDetailsOrdinalVDXFObject =>
        detail instanceof ProvisionIdentityDetailsOrdinalVDXFObject
    );
    if (details.length === 0) return null;
    if (details.length !== 1) {
      throw new Error('Generic request must contain exactly one provision identity detail');
    }

    const {uri} = details[0].data;
    if (uri == null) return null;
    if (!request.hasRequestID() || request.requestID == null) {
      throw new Error('Generic provisioning request is missing a request ID');
    }
    if (!request.isSigned() || request.signature == null) {
      throw new Error('Generic provisioning request must be signed');
    }

    const webhookUri = uri.getUriString();
    // Same rule as v1: reject an unusable/unsafe endpoint before issuing a capability.
    parsePublicHttpsUrl(webhookUri);
    return {
      challengeId: request.requestID.toAddress(),
      webhookUri,
      signerId: request.signature.identityID.toIAddress(),
    };
  };

  // verify_generic_request (v2): the generic request as hex.
  api.genericRequestUi.beginGenericProvisioningRequestVerification = (
    capability: unknown,
    request: unknown
  ) =>
    beginRequestVerification(capability, () =>
      genericRequestFingerprint(parseGenericRequestHex(request))
    );

  const isHandshake = (request?: GenericRequest): boolean =>
    request != null && hasAppAuthorizationRequest(request);

  const approvalKey = (entry: PendingEntry): string =>
    detailKey('app-authorization', entry.requestHash);

  api.genericRequestUi.confirmGenericRequestSignature = (request: GenericRequest): void =>
    markSignatureVerified(genericRequestFingerprint(request));

  api.genericRequestUi.keptRequestOf = (requestHex: unknown): GenericRequest => {
    const fingerprint = genericRequestFingerprint(parseGenericRequestHex(requestHex));
    const [match] = interactiveEntries(
      entry => entry.fingerprint === fingerprint && entry.request != null
    );
    if (match == null) throw new Error('This is not the request this window is answering.');

    return match[1].request as GenericRequest;
  };

  const genericResponseMatcher = (response: string) => {
    const genericResponse = new GenericResponse();
    genericResponse.fromBuffer(Buffer.from(response, 'hex'));
    if (genericResponse.requestHash == null) throw new Error('The response has no request hash');
    const requestHash = genericResponse.requestHash.toString('hex');
    return (entry: PendingEntry) =>
      entry.requestHash === requestHash && entry.responseSigned !== true;
  };

  const matchingGenericResponseEntries = (response: string): [number, PendingEntry][] =>
    matchingEntries(genericResponseMatcher(response));

  api.genericRequestUi.hasPendingCredentialScope = (scope: string): boolean =>
    typeof scope === 'string' &&
    matchingEntries(
      entry =>
        entry.credentialScope != null &&
        entry.credentialScope === scope &&
        entry.requestHash != null &&
        entry.requiresEncryptedDetails === true
    ).length > 0;

  // The consent window may only have Desktop execute a detail of its own focused request, once.
  // release() puts it back if executing failed, so the window can try again.
  api.genericRequestUi.beginPendingDetail = (
    kind: DetailKind,
    detailJSON: unknown,
    identity?: string,
    scope?: string
  ) => {
    const key = detailKey(kind, detailJSON);
    const isBound = (entry: PendingEntry) => entry.boundDetails?.includes(key) === true;
    const [match] = matchingEntries(isBound);
    if (match == null) {
      assertSignatureVerified(isBound);
      throw new Error('This request detail is not part of the focused login-consent request');
    }

    const [, entry] = match;
    assertSameIdentity(entry, identity);
    if (kind === 'app-encryption') {
      assertSameScope(entry, scope);
      if (isHandshake(entry.request) && entry.answers?.has(approvalKey(entry)) !== true) {
        throw new Error('Approve the app before its keys are made.');
      }
    }
    const details = entry.boundDetails as string[];
    details.splice(details.indexOf(key), 1);
    let finished = false;

    return Object.freeze({
      request: entry.request,
      reserve: () => reserveOperation(entry.request as GenericRequest, key, identity),
      consume(answer?: unknown) {
        if (finished) return;
        finished = true;
        if (identity != null) entry.identity = identity;
        if (answer !== undefined) entry.answers?.set(key, answer);
      },
      release() {
        if (finished) return;
        finished = true;
        details.push(key);
      },
    });
  };

  api.genericRequestUi.pendingRequestOf = (
    kind: DetailKind,
    detailJSON: unknown
  ): GenericRequest | undefined =>
    matchingEntries(entry => entry.boundDetails?.includes(detailKey(kind, detailJSON)) === true)[0]?.[1]
      .request;

  api.genericRequestUi.pendingRequestByHash = (requestHash: unknown): GenericRequest => {
    const isRequest = (entry: PendingEntry) =>
      entry.request != null && entry.requestHash != null && entry.requestHash === requestHash;
    const [match] = matchingEntries(isRequest);
    if (match == null) {
      assertSignatureVerified(isRequest);
      throw new Error('This request is not the focused login-consent request');
    }

    return match[1].request as GenericRequest;
  };

  api.genericRequestUi.approvalOf = (
    requestHash: unknown
  ): {request: GenericRequest; identity: string} => {
    const entry = [...pendingRequests.values()].find(
      candidate =>
        pendingEntryIsLive(candidate) &&
        candidate.signatureVerified === true &&
        candidate.requestHash === requestHash &&
        candidate.identity != null &&
        candidate.answers?.has(approvalKey(candidate)) === true
    );
    if (entry == null) throw new Error('This request has no approval to check.');

    return {request: entry.request as GenericRequest, identity: entry.identity as string};
  };

  // For the execute routes: only the consent window gets a claim on its detail.
  api.genericRequestUi.beginCallerDetail = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    req: any,
    kind: DetailKind,
    detailJSON: unknown,
    identity?: string,
    scope?: string
  ) => {
    assertConsentCaller(req);
    return api.genericRequestUi.beginPendingDetail(kind, detailJSON, identity, scope);
  };

  const credentialEntries = (scope: string): [number, PendingEntry][] =>
    matchingEntries(
      entry => entry.credentialScope === scope && entry.requiresEncryptedDetails === true
    );

  api.genericRequestUi.pendingCredentialKeys = (scope: string): string[] => {
    const [match] = credentialEntries(scope);
    return match?.[1].request == null ? [] : requestedCredentialKeys(match[1].request);
  };

  api.genericRequestUi.pendingCredentialRequest = (scope: string): GenericRequest => {
    const [match] = credentialEntries(scope);
    if (match?.[1].request == null) {
      throw new Error('No focused login-consent request is pending for this scope');
    }

    return match[1].request;
  };

  api.genericRequestUi.recordCredentials = (
    scope: string,
    identity: string,
    credentials: Array<Record<string, unknown>>
  ): void => {
    const matches = credentialEntries(scope);
    if (matches.length !== 1) {
      throw new Error('No focused login-consent request is pending for this scope');
    }

    const [, entry] = matches[0];
    assertSameIdentity(entry, identity);
    assertNamedSigner(entry.request, identity);
    entry.credentials?.set(
      identity,
      credentials.map(credential =>
        new Credential(JSON.parse(JSON.stringify(credential))).toBuffer().toString('hex')
      )
    );
  };

  api.genericRequestUi.hasPendingGenericResponse = (response: string): boolean => {
    try {
      return matchingGenericResponseEntries(response).length === 1;
    } catch {
      return false;
    }
  };

  // Claims the one matching window while it signs. consume() ends it: a v1 window is removed,
  // a v2 window stays open for its other calls but can't sign another response.
  api.genericRequestUi.beginPendingGenericResponse = (response: string) => {
    const matches = matchingGenericResponseEntries(response);
    if (matches.length === 1) {
      const [, entry] = matches[0];
      const parsed = new GenericResponse();
      parsed.fromBuffer(Buffer.from(response, 'hex'));
      assertResponseAnswersRequest(entry.request as GenericRequest, parsed, {
        answerOf: (kind, detailJSON) => entry.answers?.get(detailKey(kind, detailJSON)),
        credentialsOf: identity => entry.credentials?.get(identity) ?? [],
        identity: entry.identity ?? null,
      });
      const request = entry.request as GenericRequest;
      entry.storageIdentities = storageIdentitiesIn(parsed.details[0]);
      return Object.freeze({
        ...beginVerifiedClaim(genericResponseMatcher(response)),
        request,
        reserve: () =>
          requestsStorageIdentities(request)
            ? null
            : reserveOperation(request, 'response', parsed.signature.identityID.toIAddress(), true),
      });
    }
    return beginVerifiedClaim(genericResponseMatcher(response));
  };

  const deliver = async (
    request: GenericRequest,
    response: string,
    uris: ResponseURIJson[],
    storageIdentities?: StorageIdentity[]
  ): Promise<void> => {
    await assertMayRelease(request, response, storageIdentities);
    if (uris.length) assertSignInNotExpired(request);
    await api.genericRequestUi.respond(response, uris);
  };

  const assertMayRelease = async (
    request: GenericRequest,
    response: string,
    storageIdentities?: StorageIdentity[]
  ): Promise<void> => {
    const signed = new GenericResponse();
    signed.fromBuffer(Buffer.from(response, 'hex'));
    const signer = signed.signature.identityID.toIAddress();
    const checks = appAuthorizationChecks(api);

    await checks.assertMayRelease(ROOT_SYSTEM_NAME, request, signer);
    await checks.assertStorageAnswer(ROOT_SYSTEM_NAME, request, signer, storageIdentities);
  };

  // Add a slight delay to allow the user to see the desktop GUI briefly.
  api.genericRequestUi.respond = async (
    response: string,
    uris: ResponseURIJson[]
  ): Promise<void> => {
    if (!uris || uris.length === 0) return;

    // Convert JSON objects to ResponseURI instances and find the first POST URI, fallback to REDIRECT.
    const responseUris = uris.map(uri => ResponseURI.fromJson(uri));
    const selectedUri =
      responseUris.find(uri => uri.type.eq(ResponseURI.TYPE_POST)) ??
      responseUris.find(uri => uri.type.eq(ResponseURI.TYPE_REDIRECT));

    if (!selectedUri) return;

    // Deserialize the response from hex string to Buffer
    const responseBuffer = Buffer.from(response, 'hex');

    // Handle POST URI.
    if (selectedUri.type.eq(ResponseURI.TYPE_POST)) {
      const {url, config} = await createWebhookRequestConfig(selectedUri.getUriString(), {lookup});
      minimizeAfterPost();
      await postWebhookWithDeadline(httpClient, url, responseBuffer, {
        ...config,
        headers: {'Content-Type': 'application/octet-stream'},
      });
      return;
    }

    // Handle REDIRECT URI.
    const url = parseBrowserRedirectUrl(selectedUri.getUriString());
    url.searchParams.set(GENERIC_RESPONSE_DEEPLINK_VDXF_KEY.vdxfid, base64url(responseBuffer));
    await externalShell.openExternal(url.toString());
  };

  // Handles the old redirect URIs in V1 requests.
  const detailKey = (kind: DetailKind, json: unknown): string => {
    if (kind === 'app-authorization') {
      return `${kind}:${String(json)}`;
    }
    if (kind === 'invoice') {
      return `${kind}:${(json as {toBuffer(): Buffer}).toBuffer().toString('hex')}`;
    }
    if (kind === 'data-packet') {
      const {packet, objectIndex} = json as {packet: {toBuffer(): Buffer}; objectIndex: number};
      return `${kind}:${packet.toBuffer().toString('hex')}:${objectIndex}`;
    }

    const detail =
      kind === 'app-encryption'
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          AppEncryptionRequestDetails.fromJson(json as any)
        : // eslint-disable-next-line @typescript-eslint/no-explicit-any
          IdentityUpdateRequestDetails.fromJson(json as any);
    return `${kind}:${detail.toBuffer().toString('hex')}`;
  };

  const boundDetailsOf = (request: GenericRequest): string[] =>
    request.details.flatMap(detail => {
      if (detail instanceof AppEncryptionRequestOrdinalVDXFObject) {
        return [detailKey('app-encryption', detail.data.toJson())];
      }
      if (detail instanceof IdentityUpdateRequestOrdinalVDXFObject) {
        return [detailKey('identity-update', detail.data.toJson())];
      }
      if (detail instanceof VerusPayInvoiceDetailsOrdinalVDXFObject) {
        return [detailKey('invoice', detail.data)];
      }
      if (detail instanceof AppAuthorizationRequestOrdinalVDXFObject) {
        return [detailKey('app-authorization', requestHashOf(request).toString('hex'))];
      }
      if (detail instanceof DataPacketRequestOrdinalVDXFObject) {
        const count = detail.data.signableObjects.length + (detail.data.statements ?? []).length;
        return Array.from({length: count}, (_, objectIndex) =>
          detailKey('data-packet', {packet: detail.data, objectIndex})
        );
      }
      return [];
    });

  // Callers of /request used to send a v1 LoginConsentRequest as JSON. Anything without the
  // deeplink shape ({id, data}) is treated as one, so those callers keep working.
  const snapshotGenericRequest = (deeplink: Deeplink) => {
    if (deeplink == null || typeof deeplink !== 'object') {
      throw new Error('Login consent deeplink is invalid');
    }
    if (deeplink.id !== GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid) {
      throw new Error('Unsupported login consent deeplink type');
    }

    const request = parseGenericRequestHex(deeplink.data);
    assertSupportedRequest(request);

    return Object.freeze({
      fingerprint: genericRequestFingerprint(request),
      systemId: requestSystemOf(request),
      credentialScope: request.appOrDelegatorID
        ? request.appOrDelegatorID.toIAddress()
        : (request.signature?.identityID.toIAddress() ?? null),
      requestHash: requestHashOf(request).toString('hex'),
      boundDetails: Object.freeze(boundDetailsOf(request)),
      responseUris: snapshotResponseUris(request),
      requiresEncryptedDetails: request.hasEncryptResponseToAddress(),
      signatureVerified: canBeUnsigned(request),
      request,
    });
  };

  api.genericRequestUi.deeplink = async (
    deeplink: Deeplink,
    originInfo: OriginInfo
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> => {
    assertSignedIn();
    const snapshot = snapshotGenericRequest(deeplink);

    const saved = await operations.responseOf(snapshot.requestHash).catch(() => null);
    if (saved != null) {
      return deliver(snapshot.request, saved, [...snapshot.responseUris]);
    }

    return openConsentWindow(deeplink, originInfo, {
      systemId: snapshot.systemId,
      targetOf: () => genericProvisioningTarget(snapshot.request),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      entryOf: (window: any, provisioning: ProvisioningSession | null): PendingEntry => ({
        fingerprint: snapshot.fingerprint,
        systemId: snapshot.systemId,
        requestHash: snapshot.requestHash,
        credentialScope: snapshot.credentialScope,
        boundDetails: [...snapshot.boundDetails],
        requiresEncryptedDetails: snapshot.requiresEncryptedDetails,
        signatureVerified: snapshot.signatureVerified,
        request: snapshot.request,
        answers: new Map(),
        credentials: new Map(),
        inFlight: false,
        window,
        provisioning,
      }),
      onResult: async (
        data: SingleURIResult | MultiURIResult,
        pendingEntry: PendingEntry | null
      ) => {
        if (data.type !== 'v2') {
          if (data.response != null || data.redirect != null) {
            throw new Error('Login consent result does not match the original request');
          }
          return;
        }

        if (pendingEntry?.signedResponse == null || pendingEntry.signedResponse !== data.response) {
          throw new Error('Desktop only delivers the response it signed for this request');
        }
        await deliver(
          snapshot.request,
          data.response,
          bindResponseUrisToRequest(data.uris, snapshot.responseUris),
          pendingEntry.storageIdentities
        );
      },
    });
  };

  return api;
};
