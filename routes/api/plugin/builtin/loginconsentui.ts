import {createHash, randomBytes, timingSafeEqual} from 'crypto';

import axios from 'axios';
import base64url from 'base64url';
import {BrowserWindow, shell} from 'electron';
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
  LOGIN_CONSENT_ID_PROVISIONING_WEBHOOK_VDXF_KEY,
  LOGIN_CONSENT_REDIRECT_VDXF_KEY,
  LOGIN_CONSENT_REQUEST_VDXF_KEY,
  LOGIN_CONSENT_RESPONSE_VDXF_KEY,
  LOGIN_CONSENT_WEBHOOK_VDXF_KEY,
  LoginConsentProvisioningRequest,
  LoginConsentRequest,
  LoginConsentResponse,
  ProvisionIdentityDetailsOrdinalVDXFObject,
  ResponseURI,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {hasAppAuthorizationRequest} from 'verusid-ts-client';

import {pushMessage} from '../../../ipc/ipc';
import {appAuthorizationChecks} from '../../utils/appAuthorization';
import {
  assertConsentCaller,
  assertNamedSigner,
  assertSupportedRequest,
  chainTickerOf,
  parseGenericRequestHex,
  requestedCredentialKeys,
  requestHashOf,
  requestSystemOf,
} from '../../utils/genericRequest';
import {assertResponseAnswersRequest} from '../../utils/genericResponseAnswers';
import {
  bindRedirectToRequest,
  CALLBACK_MAX_BYTES,
  createWebhookRequestConfig,
  getWebhookWithDeadline,
  parseBrowserRedirectUrl,
  parsePublicHttpsUrl,
  postWebhookWithDeadline,
  snapshotRequestRedirects,
} from '../../utils/loginConsentSecurity';
import {ReservedPluginTypes} from '../../utils/plugin/builtin';
import {
  assertSignInNotExpired,
  assertSupportedLoginRequest,
  canBeUnsigned,
} from '../../utils/requestRules';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('../../utils/constants/dev_options');

const PROVISIONING_CAPABILITY_BYTES = 32;
const PROVISIONING_SESSION_MAX_AGE_MS = 4 * 60 * 60 * 1000;
const PROVISIONING_MAX_VERIFICATION_ATTEMPTS = 3;
const PROVISIONING_MAX_SIGN_ATTEMPTS = 8;
const PROVISIONING_MAX_SUBMISSIONS = 8;
const PROVISIONING_MAX_STATUS_REQUESTS = 32;
const PROVISIONING_MAX_STATUS_URIS = 4;
const PROVISIONING_STATUS_MIN_INTERVAL_MS = 1000;
const REQUEST_NOT_VERIFIED = 'Desktop has not verified the signature of this request.';

interface RedirectInfo {
  type?: string;
  vdxfkey?: string;
  uri: string;
}

interface RequestRedirect {
  uri: string;
  vdxfkey: string;
}

interface OriginInfo {
  id: string;
  search_builtin: boolean;
}

interface ResponseURIJson {
  type: string;
  uri: string;
}

interface SingleURIResult {
  type?: 'v1';
  responseKey?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  response: any;
  redirect: RedirectInfo | null;
}

interface MultiURIResult {
  type: 'v2';
  response: string;
  uris: ResponseURIJson[];
}

type DeeplinkResponse = SingleURIResult | MultiURIResult | {error: string};

interface Deeplink {
  id: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

type DeeplinkSnapshot =
  | {
      version: 'v1';
      fingerprint: string;
      systemId: string;
      credentialScope: string | null;
      redirects: readonly RequestRedirect[];
      signatureVerified: boolean;
    }
  | {
      version: 'v2';
      fingerprint: string;
      systemId: string;
      credentialScope: string | null;
      requestHash: string;
      boundDetails: readonly string[];
      responseUris: readonly ResponseURIJson[];
      requiresEncryptedDetails: boolean;
      signatureVerified: boolean;
      request: GenericRequest;
    };

// Where a request's provisioning goes, and the challenge ID its provisioning request must carry.
interface ProvisioningTarget {
  challengeId: string;
  webhookUri: string;
  signerId: string;
}

interface ProvisioningSession {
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
type DetailKind =
  | 'app-encryption'
  | 'identity-update'
  | 'invoice'
  | 'data-packet'
  | 'app-authorization';

interface PendingEntry {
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
  inFlight: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  window: any;
  provisioning: ProvisioningSession | null;
  claimId?: string;
}

interface LoginConsentUiDependencies {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  httpClient?: any;
  shell?: {openExternal(url: string): Promise<void>};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lookup?: any;
  now?: () => number;
}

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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi = {} as any;
  const pendingRequests = new Map<number, PendingEntry>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const requestFingerprint = (request: any): string =>
    createHash('sha256').update(new LoginConsentRequest(request).toBuffer()).digest('hex');

  // Prefixed so a generic request window can never match a v1 response in sign_response.
  const genericRequestFingerprint = (request: GenericRequest): string =>
    `v2:${createHash('sha256').update(request.toBuffer()).digest('hex')}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const responseRequestFingerprint = (response: any): string => {
    const parsedResponse = new LoginConsentResponse(response);
    return requestFingerprint(parsedResponse.decision.request);
  };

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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.beginProvisioningRequestVerification = (capability: unknown, request: any) =>
    beginRequestVerification(capability, () => requestFingerprint(request));

  // verify_generic_request (v2): the generic request as hex.
  api.loginConsentUi.beginGenericProvisioningRequestVerification = (
    capability: unknown,
    request: unknown
  ) =>
    beginRequestVerification(capability, () =>
      genericRequestFingerprint(parseGenericRequestHex(request))
    );

  api.loginConsentUi.beginProvisioningSigning = (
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
  api.loginConsentUi.beginProvisioningSubmission = (capability: unknown, request: any) => {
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

  api.loginConsentUi.provisioningSourceOf = (
    capability: unknown
  ): {signerId: string; systemId: string} => {
    const {entry} = findProvisioningEntry(capability, {
      requireFocus: false,
      requireVisibility: false,
    });

    return {signerId: entry.provisioning.signerId, systemId: entry.systemId};
  };

  api.loginConsentUi.beginProvisioningStatusRequest = (capability: unknown, uri: unknown) => {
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

  const isHandshake = (request?: GenericRequest): boolean =>
    request != null && hasAppAuthorizationRequest(request);

  const approvalKey = (entry: PendingEntry): string =>
    detailKey('app-authorization', entry.requestHash);

  const markSignatureVerified = (fingerprint: string): void => {
    for (const entry of pendingRequests.values()) {
      if (entry.fingerprint === fingerprint) entry.signatureVerified = true;
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.confirmLoginRequestSignature = (request: any): void =>
    markSignatureVerified(requestFingerprint(request));

  api.loginConsentUi.confirmGenericRequestSignature = (request: GenericRequest): void =>
    markSignatureVerified(genericRequestFingerprint(request));

  api.loginConsentUi.keptRequestOf = (requestHex: unknown): GenericRequest => {
    const fingerprint = genericRequestFingerprint(parseGenericRequestHex(requestHex));
    const [match] = interactiveEntries(
      entry => entry.fingerprint === fingerprint && entry.request != null
    );
    if (match == null) throw new Error('This is not the request this window is answering.');

    return match[1].request as GenericRequest;
  };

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
  const genericResponseMatcher = (response: string) => {
    const genericResponse = new GenericResponse();
    genericResponse.fromBuffer(Buffer.from(response, 'hex'));
    if (genericResponse.requestHash == null) throw new Error('The response has no request hash');
    const requestHash = genericResponse.requestHash.toString('hex');
    return (entry: PendingEntry) =>
      entry.requestHash === requestHash && entry.responseSigned !== true;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matchingPendingEntries = (response: any): [number, PendingEntry][] =>
    matchingEntries(pendingResponseMatcher(response));

  const matchingGenericResponseEntries = (response: string): [number, PendingEntry][] =>
    matchingEntries(genericResponseMatcher(response));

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
  api.loginConsentUi.hasPendingCredentialScope = (scope: string): boolean =>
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
  api.loginConsentUi.beginPendingDetail = (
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

  api.loginConsentUi.hasPendingDetail = (kind: DetailKind, detailJSON: unknown): boolean =>
    matchingEntries(entry => entry.boundDetails?.includes(detailKey(kind, detailJSON)) === true)
      .length > 0;

  api.loginConsentUi.pendingRequestOf = (
    kind: DetailKind,
    detailJSON: unknown
  ): GenericRequest | undefined =>
    matchingEntries(entry => entry.boundDetails?.includes(detailKey(kind, detailJSON)) === true)[0]?.[1]
      .request;

  api.loginConsentUi.pendingRequestByHash = (requestHash: unknown): GenericRequest => {
    const isRequest = (entry: PendingEntry) =>
      entry.request != null && entry.requestHash != null && entry.requestHash === requestHash;
    const [match] = matchingEntries(isRequest);
    if (match == null) {
      assertSignatureVerified(isRequest);
      throw new Error('This request is not the focused login-consent request');
    }

    return match[1].request as GenericRequest;
  };

  api.loginConsentUi.approvalOf = (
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
  api.loginConsentUi.beginCallerDetail = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    req: any,
    kind: DetailKind,
    detailJSON: unknown,
    identity?: string,
    scope?: string
  ) => {
    assertConsentCaller(req);
    return api.loginConsentUi.beginPendingDetail(kind, detailJSON, identity, scope);
  };

  const credentialEntries = (scope: string): [number, PendingEntry][] =>
    matchingEntries(
      entry => entry.credentialScope === scope && entry.requiresEncryptedDetails === true
    );

  api.loginConsentUi.pendingCredentialKeys = (scope: string): string[] => {
    const [match] = credentialEntries(scope);
    return match?.[1].request == null ? [] : requestedCredentialKeys(match[1].request);
  };

  api.loginConsentUi.pendingCredentialRequest = (scope: string): GenericRequest => {
    const [match] = credentialEntries(scope);
    if (match?.[1].request == null) {
      throw new Error('No focused login-consent request is pending for this scope');
    }

    return match[1].request;
  };

  api.loginConsentUi.recordCredentials = (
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

  api.loginConsentUi.hasPendingGenericResponse = (response: string): boolean => {
    try {
      return matchingGenericResponseEntries(response).length === 1;
    } catch {
      return false;
    }
  };

  // Claims the one matching window while it signs. consume() ends it: a v1 window is removed,
  // a v2 window stays open for its other calls but can't sign another response.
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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.beginPendingResponse = (response: any) =>
    beginVerifiedClaim(pendingResponseMatcher(response));

  api.loginConsentUi.beginPendingGenericResponse = (response: string) => {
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
      return Object.freeze({
        ...beginVerifiedClaim(genericResponseMatcher(response)),
        request: entry.request,
      });
    }
    return beginVerifiedClaim(genericResponseMatcher(response));
  };

  const assertMayRelease = async (request: GenericRequest, response: string): Promise<void> => {
    const signed = new GenericResponse();
    signed.fromBuffer(Buffer.from(response, 'hex'));

    await appAuthorizationChecks(api).assertMayRelease(
      ROOT_SYSTEM_NAME,
      request,
      signed.signature.identityID.toIAddress()
    );
  };

  // Add a slight delay to allow the user to see the desktop GUI briefly.
  const minimizeAfterPost = (): void => {
    setTimeout(() => {
      if (typeof api.minimizeApp === 'function') api.minimizeApp();
    }, 250);
  };

  // Handles the multiple responses in V2 requests.
  api.loginConsentUi.respond = async (response: string, uris: ResponseURIJson[]): Promise<void> => {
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const toLoginConsentDeeplink = (request: any): Deeplink =>
    request != null &&
    typeof request === 'object' &&
    typeof request.id === 'string' &&
    'data' in request
      ? request
      : {id: LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid, data: request};

  // Reads the request the consent window will answer, so its answer can be bound to it.
  const snapshotDeeplinkRequest = (deeplink: Deeplink): DeeplinkSnapshot => {
    if (deeplink == null || typeof deeplink !== 'object') {
      throw new Error('Login consent deeplink is invalid');
    }

    if (deeplink.id === LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid) {
      const loginRequest = new LoginConsentRequest(deeplink.data);
      assertSupportedLoginRequest(loginRequest);

      return Object.freeze({
        version: 'v1',
        fingerprint: requestFingerprint(deeplink.data),
        systemId: loginRequest.system_id,
        credentialScope:
          typeof deeplink.data?.signing_id === 'string' ? deeplink.data.signing_id : null,
        redirects: snapshotRequestRedirects(deeplink.data),
        signatureVerified: false,
      });
    }

    if (deeplink.id === GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid) {
      const request = parseGenericRequestHex(deeplink.data);
      assertSupportedRequest(request);

      return Object.freeze({
        version: 'v2',
        fingerprint: genericRequestFingerprint(request),
        systemId: requestSystemOf(request),
        // Same scope the consent client uses: the app on whose behalf, else the signer.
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
    }

    throw new Error('Unsupported login consent deeplink type');
  };

  const createProvisioningSession = (
    deeplink: Deeplink
  ): {session: ProvisioningSession | null; error: string | null} => {
    try {
      const target =
        deeplink.id === GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid
          ? genericProvisioningTarget(parseGenericRequestHex(deeplink.data))
          : loginProvisioningTarget(deeplink.data);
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
        submissionClaim = api.loginConsentUi.beginProvisioningSubmission(capability, request);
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

  // The name Desktop used for opening a v1 login before generic requests, kept for its callers.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.loginConsentUi.request = (request: any, originInfo: any) =>
    api.loginConsentUi.deeplink(toLoginConsentDeeplink(request), originInfo);

  api.setPost(
    '/native/verusid/provision/get_id_provisioning_status',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let statusClaim: any = null;
      try {
        requireLoginConsentCaller(req);
        const {capability, uri} = req.body || {};
        statusClaim = api.loginConsentUi.beginProvisioningStatusRequest(capability, uri);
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

  api.loginConsentUi.deeplink = async (
    deeplink: Deeplink,
    originInfo: OriginInfo
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> => {
    return new Promise((resolve, reject) => {
      try {
        // Validate and fingerprint before opening a window. Deferring this to
        // did-finish-load would turn malformed input into an uncaught timer
        // exception and leave the caller waiting forever.
        const snapshot = snapshotDeeplinkRequest(deeplink);
        let pendingWindowId: number | null = null;
        let pendingEntry: PendingEntry | null = null;

        const pluginStart = api.startPlugin(
          ReservedPluginTypes.VERUS_LOGIN_CONSENT_UI,
          true,
          async (data: DeeplinkResponse) => {
            try {
              // Closing the window completes the request without any data.
              if (data == null) {
                reject(fromRequestWindow('The request window was closed.'));
                return;
              }

              if ('error' in data) {
                reject(fromRequestWindow(data.error));
                return;
              }

              // Handle v2 multi-URI result
              if (data.type === 'v2') {
                if (snapshot.version !== 'v2') {
                  throw new Error('Login consent result does not match the original request');
                }
                // Only the response sign_generic_response signed, after its prompt, leaves Desktop.
                if (
                  pendingEntry?.signedResponse == null ||
                  pendingEntry.signedResponse !== data.response
                ) {
                  throw new Error('Desktop only delivers the response it signed for this request');
                }
                const uris = bindResponseUrisToRequest(data.uris, snapshot.responseUris);
                await assertMayRelease(snapshot.request, data.response);
                if (uris.length) assertSignInNotExpired(snapshot.request);
                await api.loginConsentUi.respond(data.response, uris);
              } else if (snapshot.version === 'v2') {
                // A v2 request with nothing to answer (a gift card claim, an invoice) ends without
                // a reply, like Verus Mobile. Anything else untyped does not belong to it.
                if (data.response != null || data.redirect != null) {
                  throw new Error('Login consent result does not match the original request');
                }
              } else {
                // A v1 result. The release consent client sends it without a type.
                // Handle v1 single-URI result
                if (data.redirect) {
                  const boundRedirect = bindRedirectToRequest(
                    // The release client names the redirect type vdxfkey, newer clients type.
                    {uri: data.redirect.uri, vdxfkey: data.redirect.type ?? data.redirect.vdxfkey},
                    snapshot.redirects
                  );
                  await api.loginConsentUi.handle_redirect(
                    data.response,
                    boundRedirect,
                    data.responseKey
                  );
                }
              }

              resolve(data.response);
            } catch (e) {
              reject(e);
            } finally {
              if (pendingWindowId != null) pendingRequests.delete(pendingWindowId);
            }
          },
          (pluginWindow: BrowserWindow) => {
            pendingWindowId = pluginWindow.id;
            const {session: provisioning, error: provisioningError} =
              createProvisioningSession(deeplink);

            // sign_response and sign_generic_response need a matching focused window.
            // A v2: fingerprint never matches a v1 response, and only a v2 entry has a
            // requestHash for a generic response to match.
            pendingEntry = {
              fingerprint: snapshot.fingerprint,
              systemId: snapshot.systemId,
              requestHash: snapshot.version === 'v2' ? snapshot.requestHash : undefined,
              credentialScope: snapshot.credentialScope,
              boundDetails: snapshot.version === 'v2' ? [...snapshot.boundDetails] : [],
              requiresEncryptedDetails:
                snapshot.version === 'v2' ? snapshot.requiresEncryptedDetails : undefined,
              signatureVerified: snapshot.signatureVerified,
              request: snapshot.version === 'v2' ? snapshot.request : undefined,
              answers: new Map(),
              credentials: new Map(),
              inFlight: false,
              window: pluginWindow,
              provisioning,
            };
            pendingRequests.set(pluginWindow.id, pendingEntry);
            if (typeof pluginWindow.once === 'function') {
              pluginWindow.once('closed', () => pendingRequests.delete(pluginWindow.id));
            }

            pushMessage(
              pluginWindow,
              {
                deeplink: deeplink,
                // The release consent client (scripts/buildBuiltinPlugins.sh) reads a v1 login from
                // `request`, as Desktop sent it before generic requests.
                ...(snapshot.version === 'v1' ? {request: deeplink.data} : {}),
                origin_app_info: originInfo,
                provisioning_capability:
                  provisioning == null ? null : provisioning.capability.toString('hex'),
                provisioning_error: provisioningError,
                request_system_id: snapshot.systemId,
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
          result: await api.loginConsentUi.deeplink(toLoginConsentDeeplink(request), {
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