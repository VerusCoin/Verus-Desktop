import {
  AuthorizationCredential,
  AuthorizationStorageBindingCredential,
  DATA_TYPE_OBJECT_CREDENTIAL,
  deriveAppAuthorizationGrantID,
  deriveAppAuthorizationStorageManifest,
  GenericRequest,
  IDENTITY_CREDENTIAL,
  IdentityUpdateRequestDetails,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {consentRoute, withClaim} from '../../../../utils/consentRoute';
import {requiresSharedStorage} from '../../../../utils/requestRules';
import {identityUpdatesFees, sendIdentityUpdates} from '../networkFees';

import {storageApproval} from './storageApproval';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../../utils/constants/dev_options');

const storageIDsOf = (given: unknown): string[] => {
  if (given == null) return [];
  if (!Array.isArray(given) || given.some(id => typeof id !== 'string')) {
    throw new Error('Storage identities must be a list of identity addresses.');
  }

  return given;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  const {
    revisionOf,
    delegateOf,
    assertHandshakeAdmitted,
    assertUserMayAct,
    currentApproval,
    answerers,
    pendingChangesOf,
    storageIdentitiesOf,
  } = appAuthorizationChecks(api);
  const {candidatesOf, planOf} = storageApproval(api);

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
    selected: string[]
  ) => {
    const identityID = user.identity.identityaddress;
    const {storageIDs, updates} = await planOf(coin, request, user, selected);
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

    const detail = IdentityUpdateRequestDetails.fromCLIJson({
      name: user.identity.name,
      parent: user.identity.parent,
      contentmultimap: {
        [IDENTITY_CREDENTIAL.vdxfid]: [record, ...bindings].map(item => ({
          [DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: item.toCredential().toJson(),
        })),
      },
    } as Parameters<typeof IdentityUpdateRequestDetails.fromCLIJson>[0]);

    return {
      grantID,
      storageIDs,
      updates: [
        ...updates,
        await api.native.verusid.identity.prepare_identity_update_request(coin, detail, true),
      ],
    };
  };

  const approvedAnswer = ({existing}: ApprovalState) => ({
    grantID: existing!.record.data.grantID,
    txid: null,
    storageIDs: existing!.storageIdentities.map(storage => storage.identityID),
  });

  api.native.verusid.generic.preview_app_authorization = async (
    coin: string,
    request: GenericRequest,
    identityID: string,
    selected: string[] = []
  ) => {
    const state = await approvalStateOf(coin, request, identityID);
    if (state.existing != null) return {approved: true};
    if (selected.length === 0 && requiresSharedStorage(request)) return {approved: false};

    const {updates} = await approvalUpdatesOf(coin, request, state, selected);

    return {
      approved: false,
      storageUpdates: updates.length - 1,
      ...(await identityUpdatesFees(api, coin, updates)).summary,
    };
  };

  api.native.verusid.generic.approve_app_authorization = async (
    coin: string,
    request: GenericRequest,
    identityID: string,
    approvedNetworkFee: unknown,
    selected: string[] = []
  ) => {
    const state = await approvalStateOf(coin, request, identityID);
    if (state.existing != null) return approvedAnswer(state);

    const {grantID, storageIDs, updates} = await approvalUpdatesOf(coin, request, state, selected);
    const txid = await sendIdentityUpdates(
      api,
      coin,
      updates,
      approvedNetworkFee,
      'The network fee changed. Review the update again.'
    );

    return {grantID, txid, storageIDs};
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
    async ({chainTicker, requestHash, identities}) => {
      if (!Array.isArray(identities) || identities.some(id => typeof id !== 'string')) {
        throw new Error('Identities must be a list of identity addresses.');
      }

      const {answerers: allowed, notice} = await answerers(
        chainTicker,
        api.genericRequestUi.pendingRequestByHash(requestHash),
        identities
      );

      return {identities: allowed === 'any' ? null : allowed, notice};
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
    ({chainTicker, requestHash, identity, storageIDs}) =>
      api.native.verusid.generic.preview_app_authorization(
        chainTicker,
        pendingApprovalRequest(requestHash),
        identity,
        storageIDsOf(storageIDs)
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
    ({chainTicker, requestHash, identity, networkFee, storageIDs}, req) =>
      withClaim(
        () =>
          api.genericRequestUi.beginCallerDetail(req, 'app-authorization', requestHash, identity),
        (claim: {request: GenericRequest}) =>
          api.native.verusid.generic.approve_app_authorization(
            chainTicker,
            claim.request,
            identity,
            networkFee,
            storageIDsOf(storageIDs)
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
