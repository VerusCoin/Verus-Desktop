import {
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GenericRequest,
  ProvisionIdentityDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../utils/appAuthorization';
import {delegatedOperationsOf, Reservation} from '../../utils/delegatedOperations';
import {
  assertSupportedRequest,
  parseGenericRequestHex,
  requestHashOf,
  requestSystemOf,
} from '../../utils/genericRequest';
import {parsePublicHttpsUrl} from '../../utils/loginConsentSecurity';
import {canBeUnsigned} from '../../utils/requestRules';

import {
  consentWindowsOf,
  Deeplink,
  LoginConsentUiDependencies,
  MultiURIResult,
  OriginInfo,
  PendingEntry,
  ProvisioningSession,
  ProvisioningTarget,
  ResponseURIJson,
  SingleURIResult,
} from './consentwindows';
import {requestCredentials} from './genericrequest/credentials';
import {requestDetails} from './genericrequest/details';
import {boundDetailsOf, genericRequestFingerprint} from './genericrequest/keys';
import {requestResponses} from './genericrequest/responses';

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
  const windows = consentWindowsOf(api, dependencies);
  const {
    beginRequestVerification,
    interactiveEntries,
    markSignatureVerified,
    openConsentWindow,
    assertSignedIn,
  } = windows;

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

  requestDetails(api, windows, reserveOperation);
  requestCredentials(api, windows);
  const {deliver} = requestResponses(api, windows, reserveOperation);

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
