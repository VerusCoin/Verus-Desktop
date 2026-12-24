import base64url from 'base64url';
import {
  GENERIC_RESPONSE_DEEPLINK_VDXF_KEY,
  GenericRequest,
  GenericResponse,
  ResponseURI,
} from 'verus-typescript-primitives';
import {requestsStorageIdentities} from 'verusid-ts-client';

import {appAuthorizationChecks, StorageIdentity} from '../../../utils/appAuthorization';
import {
  assertResponseAnswersRequest,
  storageIdentitiesIn,
} from '../../../utils/genericResponseAnswers';
import {
  createWebhookRequestConfig,
  parseBrowserRedirectUrl,
  postWebhookWithDeadline,
} from '../../../utils/loginConsentSecurity';
import {assertSignInNotExpired} from '../../../utils/requestRules';
import {consentWindowsOf, PendingEntry, ResponseURIJson} from '../consentwindows';

import {ReserveOperation} from './details';
import {detailKey} from './keys';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('../../../utils/constants/dev_options');

export const requestResponses = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  windows: ReturnType<typeof consentWindowsOf>,
  reserveOperation: ReserveOperation
) => {
  const {httpClient, externalShell, lookup, matchingEntries, beginVerifiedClaim, minimizeAfterPost} =
    windows;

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

  return {deliver};
};
