import {createHash, randomBytes, timingSafeEqual} from 'crypto';

import axios from 'axios';
import {BrowserWindow, shell} from 'electron';
import {GenericRequest, LoginConsentProvisioningRequest} from 'verus-typescript-primitives';

import {pushMessage} from '../../../ipc/ipc';
import {StorageIdentity} from '../../utils/appAuthorization';
import {
  CALLBACK_MAX_BYTES,
  createWebhookRequestConfig,
  getWebhookWithDeadline,
  parsePublicHttpsUrl,
  postWebhookWithDeadline,
} from '../../utils/loginConsentSecurity';
import {ReservedPluginTypes} from '../../utils/plugin/builtin';

const PROVISIONING_CAPABILITY_BYTES = 32;
const PROVISIONING_SESSION_MAX_AGE_MS = 4 * 60 * 60 * 1000;
const PROVISIONING_MAX_VERIFICATION_ATTEMPTS = 3;
const PROVISIONING_MAX_SIGN_ATTEMPTS = 8;
const PROVISIONING_MAX_SUBMISSIONS = 8;
const PROVISIONING_MAX_STATUS_REQUESTS = 32;
const PROVISIONING_MAX_STATUS_URIS = 4;
const PROVISIONING_STATUS_MIN_INTERVAL_MS = 1000;
const REQUEST_NOT_VERIFIED = 'Desktop has not verified the signature of this request.';

export interface RedirectInfo {
  type?: string;
  vdxfkey?: string;
  uri: string;
}

export interface RequestRedirect {
  uri: string;
  vdxfkey: string;
}

export interface OriginInfo {
  id: string;
  search_builtin: boolean;
}

export interface ResponseURIJson {
  type: string;
  uri: string;
}

export interface SingleURIResult {
  type?: 'v1';
  responseKey?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  response: any;
  redirect: RedirectInfo | null;
}

export interface MultiURIResult {
  type: 'v2';
  response: string;
  uris: ResponseURIJson[];
}

export type DeeplinkResponse = SingleURIResult | MultiURIResult | {error: string};

export interface Deeplink {
  id: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

// Where a request's provisioning goes, and the challenge ID its provisioning request must carry.
export interface ProvisioningTarget {
  challengeId: string;
  webhookUri: string;
  signerId: string;
}

export interface ProvisioningSession {
  capability: Buffer;
  challengeId: string;
  signerId: string;
  createdAt: number;
  webhookUri: string;
  requestVerified: boolean;
  verificationAttempts: number;
  verificationInFlight: boolean;
  signAttempts: number;
  signingInFlight: boolean;
  signedRequests: Map<string, {serialized: string; value: unknown}>;
  submissions: number;
  submissionInFlight: boolean;
  statusUris: Set<string>;
  statusRequests: number;
  statusInFlight: boolean;
  lastStatusAt: number;
}

// The request details Desktop executes for the consent window, each at most once.
export type DetailKind =
  | 'app-encryption'
  | 'identity-update'
  | 'invoice'
  | 'data-packet'
  | 'app-authorization';

export interface PendingEntry {
  fingerprint: string;
  systemId: string;
  chainTicker?: string;
  requestHash?: string;
  responseSigned?: boolean;
  // v2: the response Desktop signed for this window, the only one it delivers.
  signedResponse?: string;
  // Whose credentials the window may read: the app the request is from.
  credentialScope?: string | null;
  // The request's app encryption and identity update details, each executable once.
  boundDetails?: string[];
  // v2: Desktop only delivers the answer with its details encrypted.
  requiresEncryptedDetails?: boolean;
  signatureVerified: boolean;
  request?: GenericRequest;
  answers?: Map<string, unknown>;
  credentials?: Map<string, string[]>;
  identity?: string;
  storageIdentities?: StorageIdentity[];
  inFlight: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  window: any;
  provisioning: ProvisioningSession | null;
  claimId?: string;
}

export interface LoginConsentUiDependencies {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  httpClient?: any;
  shell?: {openExternal(url: string): Promise<void>};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lookup?: any;
  now?: () => number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const consentWindowsOf = (api: any, dependencies: LoginConsentUiDependencies = {}) => {
  if (api.consentWindows != null) return api.consentWindows;

  const httpClient = dependencies.httpClient || axios;
  const externalShell = dependencies.shell || shell;
  const lookup = dependencies.lookup;
  const now = dependencies.now || Date.now;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const requireLoginConsentCaller = (req: any): void => {
    if (
      req == null ||
      req.api_header == null ||
      req.api_header.builtin !== true ||
      req.api_header.app_id !== ReservedPluginTypes.VERUS_LOGIN_CONSENT_UI
    ) {
      throw new Error('Provisioning transport is restricted to Login Consent');
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parseProvisioningServiceResponse = (response: any): any => {
    let value = response && response.data;
    if (typeof value === 'string') {
      if (Buffer.byteLength(value, 'utf8') > CALLBACK_MAX_BYTES) {
        throw new Error('Provisioning service response is too large');
      }
      try {
        value = JSON.parse(value);
      } catch {
        throw new Error('Provisioning service returned invalid JSON');
      }
    }
    if (value == null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Provisioning service returned an invalid response');
    }
    return value;
  };

  const pendingRequests = new Map<number, PendingEntry>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const provisioningRequestFingerprint = (request: any): string =>
    createHash('sha256')
      .update(new LoginConsentProvisioningRequest(request).toBuffer())
      .digest('hex');

  const stableJsonValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stableJsonValue);
    if (value != null && typeof value === 'object') {
      const object = value as Record<string, unknown>;
      return Object.keys(object)
        .sort()
        .reduce<Record<string, unknown>>((result, key) => {
          if (object[key] !== undefined) result[key] = stableJsonValue(object[key]);
          return result;
        }, {});
    }
    return value;
  };

  const exactRequestSnapshot = (request: unknown): {serialized: string; value: unknown} => {
    // First use the value's normal JSON representation (including toJSON on
    // primitive class instances), exactly as the API response transport does.
    const transportValue = JSON.parse(JSON.stringify(request));
    const value = stableJsonValue(transportValue);
    const serialized = JSON.stringify(value);
    return Object.freeze({
      serialized,
      value,
    });
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unsignedProvisioningRequestFingerprint = (request: any): string => {
    const parsed = new LoginConsentProvisioningRequest(request);
    parsed.signature = undefined;
    return createHash('sha256').update(parsed.toBuffer()).digest('hex');
  };

  const decodeProvisioningCapability = (capability: unknown): Buffer | null => {
    if (
      typeof capability !== 'string' ||
      capability.length !== PROVISIONING_CAPABILITY_BYTES * 2 ||
      !/^[0-9a-f]+$/i.test(capability)
    ) {
      return null;
    }
    return Buffer.from(capability, 'hex');
  };

  const pendingEntryIsLive = (entry: PendingEntry | undefined): boolean => {
    const window = entry && entry.window;
    return (
      window != null &&
      (typeof window.isDestroyed !== 'function' || !window.isDestroyed()) &&
      (window.webContents == null ||
        typeof window.webContents.isDestroyed !== 'function' ||
        !window.webContents.isDestroyed())
    );
  };

  const pendingEntryIsLiveAndVisible = (entry: PendingEntry | undefined): boolean => {
    const window = entry && entry.window;
    return (
      pendingEntryIsLive(entry) && (typeof window.isVisible !== 'function' || window.isVisible())
    );
  };

  const pendingEntryIsInteractive = (entry: PendingEntry | undefined): boolean => {
    const window = entry && entry.window;
    return (
      pendingEntryIsLiveAndVisible(entry) &&
      (typeof window.isFocused !== 'function' || window.isFocused())
    );
  };

  const findProvisioningEntry = (
    capability: unknown,
    {requireFocus = true, requireVisibility = true} = {}
  ): {windowId: number; entry: PendingEntry & {provisioning: ProvisioningSession}} => {
    const received = decodeProvisioningCapability(capability);
    let match: {
      windowId: number;
      entry: PendingEntry & {provisioning: ProvisioningSession};
    } | null = null;

    // Do not use a capability string as a Map key. Compare all live sessions
    // in constant time so a shared builtin API secret cannot become an oracle
    // for partially-correct capability values.
    for (const [windowId, entry] of pendingRequests.entries()) {
      const expected = entry.provisioning && entry.provisioning.capability;
      if (
        received != null &&
        Buffer.isBuffer(expected) &&
        expected.length === received.length &&
        timingSafeEqual(expected, received)
      ) {
        match = {windowId, entry: entry as PendingEntry & {provisioning: ProvisioningSession}};
      }
    }

    if (match == null) {
      throw new Error('Provisioning capability is invalid or expired');
    }

    const {windowId, entry} = match;
    if (now() - entry.provisioning.createdAt > PROVISIONING_SESSION_MAX_AGE_MS) {
      pendingRequests.delete(windowId);
      throw new Error('Provisioning capability is invalid or expired');
    }
    if (!pendingEntryIsLive(entry)) {
      throw new Error('The corresponding Login Consent window is no longer active');
    }
    if (requireVisibility && !pendingEntryIsLiveAndVisible(entry)) {
      throw new Error('The corresponding Login Consent window must be live and visible');
    }
    if (requireFocus && !pendingEntryIsInteractive(entry)) {
      throw new Error('The corresponding Login Consent window must be visible and focused');
    }

    return match;
  };

  const assertSameProvisioningChallenge = (
    entry: PendingEntry & {provisioning: ProvisioningSession},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request: any
  ): LoginConsentProvisioningRequest => {
    const parsed = new LoginConsentProvisioningRequest(request);
    if (
      parsed.challenge == null ||
      parsed.challenge.challenge_id !== entry.provisioning.challengeId
    ) {
      throw new Error('Provisioning request does not belong to this login-consent session');
    }
    return parsed;
  };

  const addLearnedStatusUri = (
    entry: PendingEntry & {provisioning: ProvisioningSession},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    response: any
  ): void => {
    const infoUri =
      response &&
      response.decision &&
      response.decision.result &&
      response.decision.result.info_uri;
    if (infoUri == null || infoUri === '') return;
    if (typeof infoUri !== 'string') {
      throw new Error('Provisioning service returned an invalid status URI');
    }

    // Validate synchronously now and resolve/pin DNS only if it is later used.
    parsePublicHttpsUrl(infoUri);
    const statusUris = entry.provisioning.statusUris;
    if (!statusUris.has(infoUri) && statusUris.size >= PROVISIONING_MAX_STATUS_URIS) {
      throw new Error('Provisioning service returned too many status URIs');
    }
    statusUris.add(infoUri);
  };

  // Verifying the exact request a window was opened for, with that window's capability,
  // is what lets its provisioning session sign. fingerprintOf hashes the request for its version.
  const beginRequestVerification = (capability: unknown, fingerprintOf: () => string) => {
    const {windowId, entry} = findProvisioningEntry(capability);
    const session = entry.provisioning;
    if (session.verificationInFlight) {
      throw new Error('Login consent request verification is already in progress');
    }
    if (session.verificationAttempts >= PROVISIONING_MAX_VERIFICATION_ATTEMPTS) {
      throw new Error('Login consent verification limit reached for this consent session');
    }
    if (fingerprintOf() !== entry.fingerprint) {
      throw new Error('Login consent request does not belong to this provisioning session');
    }

    session.verificationAttempts += 1;
    session.verificationInFlight = true;
    let finished = false;
    return Object.freeze({
      confirm() {
        if (finished) throw new Error('Login consent verification claim is no longer active');
        if (pendingRequests.get(windowId) !== entry || !pendingEntryIsLive(entry)) {
          throw new Error('The corresponding Login Consent window is no longer active');
        }
        session.requestVerified = true;
        session.verificationInFlight = false;
        finished = true;
      },
      release() {
        if (finished) return;
        session.verificationInFlight = false;
        finished = true;
      },
    });
  };

  // verify_request (v1): the login request as JSON.
  const beginProvisioningSigning = (
    capability: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request: any,
    signingAddress: unknown
  ) => {
    const {windowId, entry} = findProvisioningEntry(capability);
    const session = entry.provisioning;
    if (session.requestVerified !== true) {
      throw new Error('The original login consent request has not been verified');
    }
    if (session.signingInFlight) {
      throw new Error('A provisioning signing request is already in progress');
    }
    if (session.signAttempts >= PROVISIONING_MAX_SIGN_ATTEMPTS) {
      throw new Error('Provisioning signing limit reached for this consent session');
    }

    const parsed = assertSameProvisioningChallenge(entry, request);
    if (parsed.signature != null) {
      throw new Error('Provisioning request must be unsigned before wallet signing');
    }
    if (typeof signingAddress !== 'string' || parsed.signing_address !== signingAddress) {
      throw new Error('Provisioning signing address does not match the request');
    }

    const unsignedFingerprint = unsignedProvisioningRequestFingerprint(parsed);
    session.signAttempts += 1;
    session.signingInFlight = true;
    let finished = false;
    return Object.freeze({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      register(signedRequest: any) {
        if (finished) throw new Error('Provisioning signing claim is no longer active');
        const current = pendingRequests.get(windowId);
        if (current !== entry || !pendingEntryIsInteractive(entry)) {
          throw new Error('The corresponding Login Consent window is no longer active');
        }
        const signed = assertSameProvisioningChallenge(entry, signedRequest);
        if (signed.signature == null) {
          throw new Error('Wallet did not return a signed provisioning request');
        }
        if (unsignedProvisioningRequestFingerprint(signed) !== unsignedFingerprint) {
          throw new Error('Wallet returned a different provisioning request after signing');
        }
        session.signedRequests.set(
          provisioningRequestFingerprint(signed),
          exactRequestSnapshot(signedRequest)
        );
        session.signingInFlight = false;
        finished = true;
      },
      release() {
        if (finished) return;
        session.signingInFlight = false;
        finished = true;
      },
    });
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const beginProvisioningSubmission = (capability: unknown, request: any) => {
    const {windowId, entry} = findProvisioningEntry(capability);
    const session = entry.provisioning;
    if (session.submissionInFlight) {
      throw new Error('A provisioning submission is already in progress');
    }
    if (session.submissions >= PROVISIONING_MAX_SUBMISSIONS) {
      throw new Error('Provisioning submission limit reached for this consent session');
    }

    const signed = assertSameProvisioningChallenge(entry, request);
    if (signed.signature == null) {
      throw new Error('Provisioning request must be signed');
    }
    const fingerprint = provisioningRequestFingerprint(signed);
    const registeredRequest = session.signedRequests.get(fingerprint);
    const submittedRequest = exactRequestSnapshot(request);
    if (registeredRequest == null || registeredRequest.serialized !== submittedRequest.serialized) {
      throw new Error(
        'Provisioning request was not signed for this consent session or was already submitted'
      );
    }
    session.signedRequests.delete(fingerprint);

    session.submissions += 1;
    session.submissionInFlight = true;
    let finished = false;
    return Object.freeze({
      uri: session.webhookUri,
      request: registeredRequest.value,
      recordResponse(response: unknown) {
        if (finished) throw new Error('Provisioning submission claim is no longer active');
        if (pendingRequests.get(windowId) !== entry || !pendingEntryIsLive(entry)) {
          throw new Error('The corresponding Login Consent window is no longer active');
        }
        addLearnedStatusUri(entry, response);
      },
      release() {
        if (finished) return;
        session.submissionInFlight = false;
        finished = true;
      },
    });
  };

  const provisioningSourceOf = (
    capability: unknown
  ): {signerId: string; systemId: string} => {
    const {entry} = findProvisioningEntry(capability, {
      requireFocus: false,
      requireVisibility: false,
    });

    return {signerId: entry.provisioning.signerId, systemId: entry.systemId};
  };

  const beginProvisioningStatusRequest = (capability: unknown, uri: unknown) => {
    const {windowId, entry} = findProvisioningEntry(capability, {
      requireFocus: false,
      requireVisibility: false,
    });
    const session = entry.provisioning;
    const requestedAt = now();
    if (session.statusInFlight) {
      throw new Error('A provisioning status request is already in progress');
    }
    if (session.statusRequests >= PROVISIONING_MAX_STATUS_REQUESTS) {
      throw new Error('Provisioning status request limit reached for this consent session');
    }
    if (typeof uri !== 'string' || !session.statusUris.has(uri)) {
      throw new Error('Provisioning status URI was not issued for this consent session');
    }
    if (requestedAt - session.lastStatusAt < PROVISIONING_STATUS_MIN_INTERVAL_MS) {
      throw new Error('Provisioning status requests are being made too quickly');
    }

    session.statusRequests += 1;
    session.lastStatusAt = requestedAt;
    session.statusInFlight = true;
    let finished = false;
    return Object.freeze({
      uri,
      recordResponse(response: unknown) {
        if (finished) throw new Error('Provisioning status claim is no longer active');
        if (pendingRequests.get(windowId) !== entry || !pendingEntryIsLive(entry)) {
          throw new Error('The corresponding Login Consent window is no longer active');
        }
        addLearnedStatusUri(entry, response);
      },
      release() {
        if (finished) return;
        session.statusInFlight = false;
        finished = true;
      },
    });
  };

  const interactiveEntries = (matches: (entry: PendingEntry) => boolean): [number, PendingEntry][] =>
    [...pendingRequests.entries()].filter(
      ([, entry]) => matches(entry) && entry.inFlight !== true && pendingEntryIsInteractive(entry)
    );

  const matchingEntries = (matches: (entry: PendingEntry) => boolean): [number, PendingEntry][] =>
    interactiveEntries(entry => matches(entry) && entry.signatureVerified === true);

  const assertSignatureVerified = (matches: (entry: PendingEntry) => boolean): void => {
    if (interactiveEntries(matches).length > 0) throw new Error(REQUEST_NOT_VERIFIED);
  };

  const assertSameIdentity = (entry: PendingEntry, identity?: string): void => {
    if (identity != null && entry.identity != null && entry.identity !== identity) {
      throw new Error('All details in one response must use the same identity.');
    }
  };

  const assertSameScope = (entry: PendingEntry, scope?: string): void => {
    if (entry.credentialScope !== scope) {
      throw new Error('App keys are only derived for the app this request is from.');
    }
  };

  const markSignatureVerified = (fingerprint: string): void => {
    for (const entry of pendingRequests.values()) {
      if (entry.fingerprint === fingerprint) entry.signatureVerified = true;
    }
  };

  const beginPendingClaim = (matches: [number, PendingEntry][]) => {
    if (matches.length !== 1) {
      throw new Error('No matching focused login-consent request is pending');
    }
    const [windowId, entry] = matches[0];
    entry.inFlight = true;
    const claimId = randomBytes(16).toString('hex');
    entry.claimId = claimId;
    let finished = false;
    return Object.freeze({
      consume(signedResponse?: string) {
        if (finished) return;
        finished = true;
        const current = pendingRequests.get(windowId);
        if (current !== entry || current.claimId !== claimId) return;
        if (current.requestHash == null) {
          pendingRequests.delete(windowId);
          return;
        }
        current.responseSigned = true;
        current.signedResponse = signedResponse;
        current.inFlight = false;
        delete current.claimId;
      },
      release() {
        if (finished) return;
        finished = true;
        const current = pendingRequests.get(windowId);
        if (current === entry && current.claimId === claimId) {
          current.inFlight = false;
          delete current.claimId;
        }
      },
    });
  };

  const beginVerifiedClaim = (matches: (entry: PendingEntry) => boolean) => {
    const found = matchingEntries(matches);
    if (found.length === 0) assertSignatureVerified(matches);
    return beginPendingClaim(found);
  };

  const minimizeAfterPost = (): void => {
    setTimeout(() => {
      if (typeof api.minimizeApp === 'function') api.minimizeApp();
    }, 250);
  };

  // Handles the multiple responses in V2 requests.
  const createProvisioningSession = (
    targetOf: () => ProvisioningTarget | null
  ): {session: ProvisioningSession | null; error: string | null} => {
    try {
      const target = targetOf();
      if (target == null) return {session: null, error: null};

      const session: ProvisioningSession = {
        capability: randomBytes(PROVISIONING_CAPABILITY_BYTES),
        challengeId: target.challengeId,
        signerId: target.signerId,
        createdAt: now(),
        webhookUri: target.webhookUri,
        requestVerified: false,
        verificationAttempts: 0,
        verificationInFlight: false,
        signAttempts: 0,
        signingInFlight: false,
        signedRequests: new Map(),
        submissions: 0,
        submissionInFlight: false,
        statusUris: new Set(),
        statusRequests: 0,
        statusInFlight: false,
        lastStatusAt: 0,
      };

      return {session, error: null};
    } catch (error) {
      if (typeof api.log === 'function') {
        api.log(error, 'loginConsentUi.provisioningCapability');
      }
      return {
        session: null,
        error: `Getting a new identity is unavailable for this request. ${(error as Error).message}`,
      };
    }
  };

  api.setPost(
    '/native/verusid/provision/submit_id_provisioning_request',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let submissionClaim: any = null;
      try {
        requireLoginConsentCaller(req);
        const {capability, request} = req.body || {};
        if (request == null || typeof request !== 'object' || Array.isArray(request)) {
          throw new Error('Provisioning request must be an object');
        }
        const serializedRequest = JSON.stringify(request);
        if (Buffer.byteLength(serializedRequest, 'utf8') > CALLBACK_MAX_BYTES) {
          throw new Error('Provisioning request is too large');
        }
        submissionClaim = beginProvisioningSubmission(capability, request);
        const {url, config} = await createWebhookRequestConfig(submissionClaim.uri, {lookup});
        const response = await postWebhookWithDeadline(
          httpClient,
          url,
          submissionClaim.request,
          config
        );
        const parsedResponse = parseProvisioningServiceResponse(response);
        submissionClaim.recordResponse(parsedResponse);
        res.send(
          JSON.stringify({
            msg: 'success',
            result: parsedResponse,
          })
        );
      } catch (error) {
        res.send(JSON.stringify({msg: 'error', result: (error as Error).message}));
      } finally {
        if (submissionClaim != null) submissionClaim.release();
      }
    },
    true
  );

  api.setPost(
    '/native/verusid/provision/get_id_provisioning_status',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let statusClaim: any = null;
      try {
        requireLoginConsentCaller(req);
        const {capability, uri} = req.body || {};
        statusClaim = beginProvisioningStatusRequest(capability, uri);
        const {url, config} = await createWebhookRequestConfig(statusClaim.uri, {lookup});
        const response = await getWebhookWithDeadline(httpClient, url, config);
        const parsedResponse = parseProvisioningServiceResponse(response);
        statusClaim.recordResponse(parsedResponse);
        res.send(
          JSON.stringify({
            msg: 'success',
            result: parsedResponse,
          })
        );
      } catch (error) {
        res.send(JSON.stringify({msg: 'error', result: (error as Error).message}));
      } finally {
        if (statusClaim != null) statusClaim.release();
      }
    },
    true
  );

  const fromRequestWindow = (message?: string): Error =>
    Object.assign(new Error(message), {fromRequestWindow: true});

  const openConsentWindow = (
    deeplink: Deeplink,
    originInfo: OriginInfo,
    {
      systemId,
      push = {},
      targetOf,
      entryOf,
      onResult,
    }: {
      systemId: string;
      push?: Record<string, unknown>;
      targetOf: () => ProvisioningTarget | null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      entryOf: (window: any, provisioning: ProvisioningSession | null) => PendingEntry;
      onResult: (
        data: SingleURIResult | MultiURIResult,
        entry: PendingEntry | null
      ) => Promise<void>;
    }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> =>
    new Promise((resolve, reject) => {
      try {
        let pendingWindowId: number | null = null;
        let pendingEntry: PendingEntry | null = null;

        const pluginStart = api.startPlugin(
          ReservedPluginTypes.VERUS_LOGIN_CONSENT_UI,
          true,
          async (data: DeeplinkResponse) => {
            try {
              if (data == null) {
                reject(fromRequestWindow('The request window was closed.'));
                return;
              }

              if ('error' in data) {
                reject(fromRequestWindow(data.error));
                return;
              }

              await onResult(data, pendingEntry);
              resolve(data.response);
            } catch (e) {
              reject(e);
            } finally {
              if (pendingWindowId != null) pendingRequests.delete(pendingWindowId);
            }
          },
          (pluginWindow: BrowserWindow) => {
            if (api.currentUser == null) {
              pluginWindow.close();
              return;
            }

            pendingWindowId = pluginWindow.id;
            const {session: provisioning, error: provisioningError} =
              createProvisioningSession(targetOf);

            pendingEntry = entryOf(pluginWindow, provisioning);
            pendingRequests.set(pluginWindow.id, pendingEntry);
            if (typeof pluginWindow.once === 'function') {
              pluginWindow.once('closed', () => pendingRequests.delete(pluginWindow.id));
            }

            pushMessage(
              pluginWindow,
              {
                deeplink: deeplink,
                ...push,
                origin_app_info: originInfo,
                provisioning_capability:
                  provisioning == null ? null : provisioning.capability.toString('hex'),
                provisioning_error: provisioningError,
                request_system_id: systemId,
              },
              'VERUS_LOGIN_CONSENT_REQUEST'
            );
          },
          830,
          550,
          false
        );

        Promise.resolve(pluginStart).catch(reject);
      } catch (e) {
        reject(e);
      }
    });

  const assertSignedIn = (): void => {
    if (api.currentUser == null) {
      throw new Error('Sign in to Verus Desktop to open this request.');
    }
  };

  const closeAll = (): void => {
    for (const [id, entry] of pendingRequests) {
      pendingRequests.delete(id);
      if (entry.window != null && !entry.window.isDestroyed?.()) entry.window.close();
    }
  };

  api.consentWindows = {
    httpClient,
    externalShell,
    lookup,
    now,
    requireLoginConsentCaller,
    pendingRequests,
    pendingEntryIsLive,
    pendingEntryIsLiveAndVisible,
    pendingEntryIsInteractive,
    beginRequestVerification,
    beginProvisioningSigning,
    beginProvisioningSubmission,
    provisioningSourceOf,
    beginProvisioningStatusRequest,
    interactiveEntries,
    matchingEntries,
    assertSignatureVerified,
    assertSameIdentity,
    assertSameScope,
    markSignatureVerified,
    beginPendingClaim,
    beginVerifiedClaim,
    minimizeAfterPost,
    openConsentWindow,
    assertSignedIn,
    closeAll,
  };

  return api.consentWindows;
};
