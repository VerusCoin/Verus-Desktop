import {
  AuthorizationCredential,
  AuthorizationStorageBindingCredential,
  DATA_TYPE_OBJECT_CREDENTIAL,
  deriveAppAuthorizationGrantID,
  deriveAppAuthorizationStorageManifest,
  GenericRequest,
  IDENTITY_CREDENTIAL,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {consentRoute, messageOf, withClaim} from '../../../../utils/consentRoute';
import {
  allowsSharedStorage,
  hasAuthorizationGift,
  identityOffersOf,
  requiresSharedStorage,
} from '../../../../utils/requestRules';
import {sendUpdatesWithPayment, updateDetailOf} from '../../identity/identityUpdateHelpers';
import {identityUpdatesFees, walletCanPay} from '../networkFees';

import {assertApprovedFunding, giftSettlement} from './giftSettlement';
import {storageApproval} from './storageApproval';
import {StorageChoice} from './storageAuthorities';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../../utils/constants/dev_options');

// What a caller is told when its storage choice is not in a shape Desktop reads.
const BAD_STORAGE =
  'Storage must be a list of identity addresses, each with the identities that revoke and recover it.';

// Reads a caller's storage choice: an address alone, or one with its revocation and recovery picks.
const storageChoicesOf = (given: unknown): StorageChoice[] => {
  if (given == null) return [];
  if (!Array.isArray(given)) throw new Error(BAD_STORAGE);

  return given.map(entry => {
    const choice = typeof entry === 'string' ? {storageID: entry} : entry;
    const {storageID, revocationID, recoveryID} = (choice ?? {}) as Partial<StorageChoice>;
    // A pick can be left out. One that is given has to be text.
    const optionalID = (id: unknown): boolean => id == null || typeof id === 'string';

    if (typeof storageID !== 'string' || !optionalID(revocationID) || !optionalID(recoveryID)) {
      throw new Error(BAD_STORAGE);
    }

    return {
      storageID,
      ...(revocationID != null ? {revocationID} : {}),
      ...(recoveryID != null ? {recoveryID} : {}),
    };
  });
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  const {
    revisionOf,
    nameOf,
    delegateOf,
    assertHandshakeAdmitted,
    assertUserMayAct,
    currentApproval,
    answerers,
    pendingChangesOf,
    storageIdentitiesOf,
  } = appAuthorizationChecks(api);
  const {candidatesOf, planOf, sharedOf} = storageApproval(api);
  const {settled, ownAuthoritiesOf, fundingOf} = giftSettlement(api);

  const approvalStateOf = async (coin: string, request: GenericRequest, identityID: string) => {
    await assertHandshakeAdmitted(request);
    const user = await assertUserMayAct(coin, request, identityID);
    const {delegate, current} = await delegateOf(request);
    const appID = request.appOrDelegatorID!.toIAddress();

    const [existing, pending] = await Promise.all([
      currentApproval(coin, request, identityID),
      pendingChangesOf(coin, identityID, appID, delegate.identityID),
    ]);
    if (pending.removed) {
      throw new Error(
        'Removing this app is waiting for confirmation. Try again after the next block.'
      );
    }
    if (existing == null && pending.added) {
      throw new Error('This approval is waiting for confirmation. Try again after the next block.');
    }

    return {user, delegate, current, appID, existing};
  };

  type ApprovalState = Awaited<ReturnType<typeof approvalStateOf>>;

  const approvalUpdatesOf = async (
    coin: string,
    request: GenericRequest,
    {user, delegate, current, appID}: ApprovalState,
    selected: StorageChoice[]
  ) => {
    const identityID = user.identity.identityaddress;
    const {storageIDs, updates, changes} = await planOf(coin, request, user, selected);
    const gift = await ownAuthoritiesOf(coin, request, identityID, storageIDs);
    const app = await revisionOf(appID);
    const grantID = deriveAppAuthorizationGrantID(
      {systemID: ROOT_SYSTEM_ID, identityID},
      delegate,
      appID,
      request.getRawDataSha256().toString('hex'),
      request.getDelegatorSystemID()
    );

    const bindings = storageIDs.map(
      (storageID, relationshipIndex) =>
        new AuthorizationStorageBindingCredential({
          version: AuthorizationStorageBindingCredential.VERSION_CURRENT,
          grantID,
          relationshipIndex,
          storageID,
        })
    );
    const record = new AuthorizationCredential({
      version: AuthorizationCredential.VERSION_CURRENT,
      flags:
        bindings.length > 0
          ? AuthorizationCredential.FLAG_CONTAINS_STORAGE_BINDINGS
          : AuthorizationCredential.FLAGS_NONE,
      grantID,
      delegateRevision: {txid: current.txid, vout: current.vout},
      delegatorRevision: {txid: app.txid, vout: app.vout},
      ...(bindings.length > 0
        ? {storageManifestHash: deriveAppAuthorizationStorageManifest(bindings, ROOT_SYSTEM_ID)}
        : {}),
    });

    const detail = updateDetailOf(user.identity, {
      ...gift.user,
      contentmultimap: {
        [IDENTITY_CREDENTIAL.vdxfid]: [record, ...bindings].map(item => ({
          [DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: item.toCredential().toJson(),
        })),
      },
    });

    return {
      grantID,
      storageIDs,
      // The authorities the storage updates replace, shown for review before anything is sent.
      changes,
      giftChanges: gift.changes,
      storageUpdates: updates.length,
      updates: [
        ...updates,
        ...gift.updates,
        await api.native.verusid.identity.prepare_identity_update_request(coin, detail, true),
      ],
      fundingOf: (updateFees: Map<string, bigint> | null) =>
        fundingOf(request, storageIDs, updateFees),
    };
  };

  const approvedAnswer = ({existing}: ApprovalState) => ({
    grantID: existing!.record.data.grantID,
    txid: null,
    storageIDs: existing!.storageIdentities.map(storage => storage.identityID),
  });

  // Names the identities the request offers, so the review can list them like Verus Mobile.
  const offersOf = async (request: GenericRequest) => {
    const offers = [];
    for (const offer of identityOffersOf(request)) {
      offers.push({...offer, name: await nameOf(offer.identityID)});
    }

    return offers.length > 0 ? {offers} : {};
  };

  // Storage is picked first when it is required, or when a new instance has shared storage to keep.
  const storageComesFirst = async (coin: string, request: GenericRequest, identityID: string) =>
    requiresSharedStorage(request) ||
    (allowsSharedStorage(request) && (await sharedOf(coin, request, identityID)).length > 0);

  api.native.verusid.generic.preview_app_authorization = async (
    coin: string,
    request: GenericRequest,
    identityID: string,
    storage: unknown = []
  ) => {
    const selected = storageChoicesOf(storage);
    const state = await approvalStateOf(coin, request, identityID);
    if (state.existing != null) return {approved: true};

    const offers = await offersOf(request);
    if (selected.length === 0 && (await storageComesFirst(coin, request, identityID))) {
      return {approved: false, ...offers};
    }

    const plan = await approvalUpdatesOf(coin, request, state, selected);
    const {summary, payment} = await identityUpdatesFees(api, coin, plan.updates, plan.fundingOf);

    return {
      approved: false,
      storageUpdates: plan.storageUpdates,
      // The authorities this approval replaces on storage, which the user has to acknowledge.
      ...(plan.changes.length > 0 ? {authorityChanges: plan.changes} : {}),
      ...(plan.giftChanges.length > 0 ? {giftChanges: plan.giftChanges} : {}),
      ...(payment != null ? {storageFunding: payment.rows} : {}),
      ...offers,
      ...(hasAuthorizationGift(request)
        ? {
            funded:
              (await settled(request)) &&
              (await walletCanPay(api, coin, summary, payment?.totalSats)),
          }
        : {}),
      ...summary,
    };
  };

  api.native.verusid.generic.approve_app_authorization = async (
    coin: string,
    request: GenericRequest,
    identityID: string,
    approvedNetworkFee: unknown,
    storage: unknown = [],
    approvedFunding: unknown = []
  ) => {
    const selected = storageChoicesOf(storage);
    const state = await approvalStateOf(coin, request, identityID);
    if (state.existing != null) return approvedAnswer(state);

    const plan = await approvalUpdatesOf(coin, request, state, selected);
    const {grantID, storageIDs} = plan;
    const {txid, payment} = await sendUpdatesWithPayment(
      api,
      coin,
      plan.updates,
      approvedNetworkFee,
      'update',
      async updateFees => assertApprovedFunding(approvedFunding, await plan.fundingOf(updateFees))
    );
    const fundingProblem = await payment?.send().then(() => null, messageOf);

    return {grantID, txid, storageIDs, ...(fundingProblem != null ? {fundingProblem} : {})};
  };

  const pendingApprovalRequest = (requestHash: unknown): GenericRequest => {
    const request = api.genericRequestUi.pendingRequestOf('app-authorization', requestHash);
    if (request == null) {
      throw new Error('This request detail is not part of the focused login-consent request');
    }

    return request;
  };

  consentRoute(
    api,
    '/native/verusid/generic/app_answerers',
    {subject: 'app authorization'},
    async ({chainTicker, requestHash, identities, gifted}) => {
      if (!Array.isArray(identities) || identities.some(id => typeof id !== 'string')) {
        throw new Error('Identities must be a list of identity addresses.');
      }

      const {
        answerers: allowed,
        notice,
        preferred,
        connected,
      } = await answerers(
        chainTicker,
        api.genericRequestUi.pendingRequestByHash(requestHash),
        identities,
        Array.isArray(gifted) ? gifted.filter(id => typeof id === 'string') : []
      );

      // preferred is the identity the picker starts on, when Desktop proposes one.
      return {
        identities: allowed === 'any' ? null : allowed,
        notice,
        preferred: preferred ?? null,
        ...(connected != null ? {connected} : {}),
      };
    }
  );

  consentRoute(
    api,
    '/native/verusid/generic/storage_identities',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identityID}) => {
      if (typeof identityID !== 'string') throw new Error('Choose the identity to sign in with.');

      return storageIdentitiesOf(
        chainTicker,
        api.genericRequestUi.pendingRequestByHash(requestHash),
        identityID
      );
    }
  );

  consentRoute(
    api,
    '/native/verusid/generic/preview_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity, storage}) =>
      api.native.verusid.generic.preview_app_authorization(
        chainTicker,
        pendingApprovalRequest(requestHash),
        identity,
        storage
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/storage_candidates',
    {subject: 'app authorization'},
    async ({chainTicker, requestHash, identity}) => {
      const request = pendingApprovalRequest(requestHash);
      await assertUserMayAct(chainTicker, request, identity);

      return candidatesOf(chainTicker, request, identity);
    }
  );

  consentRoute(
    api,
    '/native/verusid/generic/approve_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity, networkFee, storage, storageFunding}, req) =>
      withClaim(
        () =>
          api.genericRequestUi.beginCallerDetail(req, 'app-authorization', requestHash, identity),
        (claim: {request: GenericRequest}) =>
          api.native.verusid.generic.approve_app_authorization(
            chainTicker,
            claim.request,
            identity,
            networkFee,
            storage,
            storageFunding
          )
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/use_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity}, req) =>
      withClaim(
        () =>
          api.genericRequestUi.beginCallerDetail(req, 'app-authorization', requestHash, identity),
        async (claim: {request: GenericRequest}) => {
          const state = await approvalStateOf(chainTicker, claim.request, identity);
          if (state.existing == null) {
            throw new Error('This identity has not approved this delegate yet.');
          }

          return approvedAnswer(state);
        }
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/app_authorization_status',
    {subject: 'app authorization'},
    async ({chainTicker, requestHash}) => {
      const {request, identity} = api.genericRequestUi.approvalOf(requestHash);

      return {confirmed: (await currentApproval(chainTicker, request, identity)) != null};
    }
  );

  return api;
};
