import {randomBytes} from 'crypto';

import axios from 'axios';
import {BrowserWindow, shell} from 'electron';
import {GenericRequest} from 'verus-typescript-primitives';

import {pushMessage} from '../../../ipc/ipc';
import {StorageIdentity} from '../../utils/appAuthorization';
import {ReservedPluginTypes} from '../../utils/plugin/builtin';

import {provisioningSessionsOf} from './provisioningsessions';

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

  const pendingRequests = new Map<number, PendingEntry>();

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

  const {
    beginRequestVerification,
    beginProvisioningSigning,
    beginProvisioningSubmission,
    provisioningSourceOf,
    beginProvisioningStatusRequest,
    createProvisioningSession,
  } = provisioningSessionsOf(api, {
    httpClient,
    lookup,
    now,
    requireLoginConsentCaller,
    pendingRequests,
    pendingEntryIsLive,
    pendingEntryIsLiveAndVisible,
    pendingEntryIsInteractive,
  });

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
