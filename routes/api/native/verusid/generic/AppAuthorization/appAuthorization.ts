import {
  AuthorizationCredential,
  DATA_TYPE_OBJECT_CREDENTIAL,
  deriveAppAuthorizationGrantID,
  GenericRequest,
  IDENTITY_CREDENTIAL,
  IdentityUpdateRequestDetails,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {consentRoute, withClaim} from '../../../../utils/consentRoute';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../../utils/constants/dev_options');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  const {
    revisionOf,
    delegateOf,
    assertHandshakeAdmitted,
    assertUserMayAct,
    currentApproval,
    answerers,
  } = appAuthorizationChecks(api);

  const approvalUpdate = async (coin: string, request: GenericRequest, identityID: string) => {
    await assertHandshakeAdmitted(request);
    const user = await assertUserMayAct(coin, request, identityID);

    const existing = await currentApproval(coin, request, identityID);
    if (existing != null) return {grantID: existing.record.data.grantID, detail: null};

    const {delegate, current} = await delegateOf(request);
    const appID = request.appOrDelegatorID!.toIAddress();
    const app = await revisionOf(appID);

    const record = new AuthorizationCredential({
      version: AuthorizationCredential.VERSION_CURRENT,
      flags: AuthorizationCredential.FLAGS_NONE,
      grantID: deriveAppAuthorizationGrantID(
        {systemID: ROOT_SYSTEM_ID, identityID},
        delegate,
        appID,
        request.getRawDataSha256().toString('hex'),
        request.getDelegatorSystemID()
      ),
      delegateRevision: {txid: current.txid, vout: current.vout},
      delegatorRevision: {txid: app.txid, vout: app.vout},
    });

    return {
      grantID: record.data.grantID,
      detail: IdentityUpdateRequestDetails.fromCLIJson({
        name: user.identity.name,
        parent: user.identity.parent,
        contentmultimap: {
          [IDENTITY_CREDENTIAL.vdxfid]: [
            {[DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: record.toCredential().toJson()},
          ],
        },
      } as Parameters<typeof IdentityUpdateRequestDetails.fromCLIJson>[0]),
    };
  };

  api.native.verusid.generic.preview_app_authorization = async (
    coin: string,
    request: GenericRequest,
    identityID: string
  ) => {
    const {detail} = await approvalUpdate(coin, request, identityID);
    if (detail == null) return {approved: true};

    return {
      approved: false,
      ...(await api.native.verusid.identity.preview_identity_update_request(coin, detail, true)),
    };
  };

  api.native.verusid.generic.approve_app_authorization = async (
    coin: string,
    request: GenericRequest,
    identityID: string,
    approvedNetworkFee: unknown
  ) => {
    const {detail, grantID} = await approvalUpdate(coin, request, identityID);
    if (detail == null) return {grantID, txid: null};

    const {txid} = await api.native.verusid.identity.execute_identity_update_request(
      coin,
      detail,
      approvedNetworkFee,
      true
    );

    return {grantID, txid};
  };

  const pendingApprovalRequest = (requestHash: unknown): GenericRequest => {
    const request = api.loginConsentUi.pendingRequestOf('app-authorization', requestHash);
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
        api.loginConsentUi.pendingRequestByHash(requestHash),
        identities
      );

      return {identities: allowed === 'any' ? null : allowed, notice};
    }
  );

  consentRoute(
    api,
    '/native/verusid/generic/preview_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity}) =>
      api.native.verusid.generic.preview_app_authorization(
        chainTicker,
        pendingApprovalRequest(requestHash),
        identity
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/approve_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity, networkFee}, req) =>
      withClaim(
        () => api.loginConsentUi.beginCallerDetail(req, 'app-authorization', requestHash, identity),
        (claim: {request: GenericRequest}) =>
          api.native.verusid.generic.approve_app_authorization(
            chainTicker,
            claim.request,
            identity,
            networkFee
          )
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/use_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity}, req) =>
      withClaim(
        () => api.loginConsentUi.beginCallerDetail(req, 'app-authorization', requestHash, identity),
        async (claim: {request: GenericRequest}) => {
          const {detail, grantID} = await approvalUpdate(chainTicker, claim.request, identity);
          if (detail != null) throw new Error('This identity has not approved this delegate yet.');

          return {grantID, txid: null};
        }
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/use_app_authorization',
    {subject: 'app authorization'},
    ({chainTicker, requestHash, identity}, req) =>
      withClaim(
        () => api.loginConsentUi.beginCallerDetail(req, 'app-authorization', requestHash, identity),
        async (claim: {request: GenericRequest}) => {
          const {detail, grantID} = await approvalUpdate(chainTicker, claim.request, identity);
          if (detail != null) throw new Error('This identity has not approved this delegate yet.');

          return {grantID, txid: null};
        }
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/app_authorization_status',
    {subject: 'app authorization'},
    async ({chainTicker, requestHash}) => {
      const {request, identity} = api.loginConsentUi.approvalOf(requestHash);

      return {confirmed: (await currentApproval(chainTicker, request, identity)) != null};
    }
  );

  return api;
};
