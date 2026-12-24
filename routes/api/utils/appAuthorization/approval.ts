import {
  AuthenticationRequestOrdinalVDXFObject,
  AuthorizationCredential,
  GenericRequest,
} from 'verus-typescript-primitives';
import {
  assertAppDelegatorProfileSupportedV1,
  hasAppAuthorizationRequest,
  inspectAuthorizationSigners,
  requestsStorageIdentities,
  resolveAppAuthorizationIdentities,
  SourcedAppAuthorizationRecord,
  validateAuthenticationExpiry,
  verifyAppDelegatorState,
  verifyDelegatedAppAuthorization,
} from 'verusid-ts-client';

import {requiresSharedStorage} from '../requestRules';

import {ControlChecks} from './control';
import {IdentityChecks} from './identities';
import {NO_CURRENT_APP_APPROVAL} from './messages';
import {RecordChecks} from './records';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../constants/dev_options');

const withStorageFirst = (records: SourcedAppAuthorizationRecord[]) => {
  const hasStorage = ({record}: SourcedAppAuthorizationRecord) =>
    record instanceof AuthorizationCredential && record.data.storageManifestHash != null;

  return [...records.filter(hasStorage), ...records.filter(entry => !hasStorage(entry))];
};

const signInOf = (request: GenericRequest) =>
  request.details.find(
    (detail): detail is AuthenticationRequestOrdinalVDXFObject =>
      detail instanceof AuthenticationRequestOrdinalVDXFObject
  );

export const approvalChecks = (
  {chainOf, delegateOf}: IdentityChecks,
  {storageControlled, signerIsSelfControlled, assertUserMayAct}: ControlChecks,
  {approvalRecordsOf}: RecordChecks
) => {
  const needsApproval = async (coin: string, request: GenericRequest): Promise<boolean> =>
    requestsStorageIdentities(request) || !(await signerIsSelfControlled(coin, request));

  const currentApproval = async (coin: string, request: GenericRequest, identityID: string) => {
    const {source, delegate, signed, current} = await delegateOf(request);
    const appID = request.appOrDelegatorID!.toIAddress();
    const app = {identityID: appID, systemID: ROOT_SYSTEM_ID};

    const [delegator, records] = await Promise.all([
      assertAppDelegatorProfileSupportedV1(source, app),
      approvalRecordsOf(coin, identityID),
    ]);

    const grant = await verifyDelegatedAppAuthorization({
      user: {identityID, systemID: ROOT_SYSTEM_ID},
      delegate,
      appID,
      delegatorSystemID: app.systemID,
      rootSystemID: ROOT_SYSTEM_ID,
      records: withStorageFirst(records),
      verifyDelegatorProfile: async binding => {
        await assertAppDelegatorProfileSupportedV1(source, binding);
      },
      verifyUserControl: async () => {
        try {
          await assertUserMayAct(coin, request, identityID);
          return true;
        } catch {
          return false;
        }
      },
      verifyStorageControl: async (binding, appKeyIDs) => {
        try {
          return await storageControlled(coin, binding, appKeyIDs);
        } catch {
          return false;
        }
      },
      verifyAuthority: async credential => {
        const original = await resolveAppAuthorizationIdentities(source, credential);
        if (original.appID !== appID || original.delegateID !== delegate.identityID) {
          return undefined;
        }

        return verifyAppDelegatorState(original.delegator, delegator) &&
          inspectAuthorizationSigners(request, signed, current, original.delegate).valid
          ? original
          : undefined;
      },
    });

    return grant != null && requiresSharedStorage(request) && grant.storageIdentities.length === 0
      ? undefined
      : grant;
  };

  const assertSignedExpiry = (request: GenericRequest): void => {
    const signIn = signInOf(request);
    if (signIn == null) throw new Error('A delegated request requires a current signed expiry.');

    validateAuthenticationExpiry(signIn.data);
  };

  const delegatedUntil = async (coin: string, request: GenericRequest): Promise<number | null> => {
    if (!request.hasAppOrDelegatorID() || hasAppAuthorizationRequest(request)) return null;
    if (await signerIsSelfControlled(coin, request)) return null;

    const signIn = signInOf(request);
    return signIn?.data.hasExpiryTime() ? signIn.data.expiryTime.toNumber() : null;
  };

  const assertHandshakeAdmitted = async (request: GenericRequest): Promise<void> => {
    if (!(await chainOf().verusId.verifyGenericRequest(request, undefined, ROOT_SYSTEM_ID))) {
      throw new Error('The app authorization request could not be verified.');
    }
  };

  const assertDelegatorGrant = async (
    coin: string,
    request: GenericRequest,
    identityID: string
  ): Promise<void> => {
    if ((await currentApproval(coin, request, identityID)) == null) {
      throw new Error(NO_CURRENT_APP_APPROVAL);
    }
  };

  return {
    needsApproval,
    currentApproval,
    assertSignedExpiry,
    delegatedUntil,
    assertHandshakeAdmitted,
    assertDelegatorGrant,
  };
};

export type ApprovalChecks = ReturnType<typeof approvalChecks>;
