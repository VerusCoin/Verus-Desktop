import {
  GenericRequest,
  IDENTITY_CREDENTIAL,
  IDENTITY_FLAG_ACTIVECURRENCY,
  IDENTITY_FLAG_REVOKED,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  IdentityUpdateRequestDetails,
} from 'verus-typescript-primitives';
import {MIN_IDENTITY_UPDATE_EXPIRY_DELTA} from 'verusid-ts-client';

import {appAuthorizationChecks} from '../../../utils/appAuthorization';
import {consentRoute, withClaim} from '../../../utils/consentRoute';
import {credentialBucketOf} from '../../../utils/credentials/credentialBucket';
import {
  assertNoAppAuthorizationCredentials,
  assertNoDirectBucketUpdates,
} from '../../../utils/credentials/credentialBucketPolicy';
import {encryptCredentialsInContentMultiMap} from '../../../utils/credentials/encryptCredentials';
import {assertRootSystem, assertWalletCanSign} from '../../../utils/genericRequest';
import {identityUpdateNamespaces} from '../../../utils/identityUpdateNamespaces';
import {identityUpdateFeeSats, summarizeNetworkFees} from '../generic/networkFees';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {assertValidSignatureRule} = require('../../identityUpdatePolicy');
// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../utils/constants/dev_options');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
module.exports = (api: any) => {
  const prepareIdentityUpdate = async (
    coin: string,
    detail: IdentityUpdateRequestDetails,
    approvalRecords = false,
    request?: GenericRequest
  ): Promise<object> => {
    assertRootSystem(coin, 'identity update');

    // Replace any values that need to be encrypted before updating the identity.
    if (!detail.identity) {
      throw new Error('IdentityUpdateRequest does not contain an identity.');
    }

    // Find the identity by its address like Verus Mobile, since a sub-ID can have the same name
    // as another identity. Generic requests only run on VRSC or VRSCTEST.
    const address = detail.getIdentityAddress(request?.isTestnet());

    // Change the identity name in the detail to include `@` at the end so that it is valid
    // for the updateidentity daemon call.
    detail.identity.name = detail.identity.name + '@';
    const identity = await api.native.get_identity(coin, address);

    if (!identity) {
      throw new Error(`No identity found for ${address}.`);
    }

    if (detail.containsSystem() && detail.systemID.toAddress() !== ROOT_SYSTEM_ID) {
      throw new Error('The identity update request is for a different network.');
    }

    if (detail.expires()) {
      const info = await api.native.callDaemon(coin, 'getinfo', []);
      const height = info?.blocks;
      const expiry = detail.expiryHeight.toNumber();

      if (!Number.isSafeInteger(height) || height < 0) {
        throw new Error('Unable to verify the current network height.');
      }
      if (!Number.isSafeInteger(expiry) || expiry < height + MIN_IDENTITY_UPDATE_EXPIRY_DELTA) {
        throw new Error(
          'This identity update request has expired or leaves fewer than four blocks for inclusion. Request a new update.'
        );
      }
    }

    if (detail.containsTxid() && detail.getTxidString() !== identity.txid) {
      throw new Error('The identity changed after this update request was made. Request a new update.');
    }

    const currentFlags = Number(identity.identity.flags ?? 0);
    const requestedFlags = detail.identity.containsFlags()
      ? detail.identity.flags.toNumber()
      : currentFlags;
    const currencyOrControlBits =
      IDENTITY_FLAG_ACTIVECURRENCY.toNumber() | IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber();
    const revokedUnderControlToken =
      (currentFlags & IDENTITY_FLAG_REVOKED.toNumber()) !== 0 &&
      (currentFlags & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()) !== 0;

    if (revokedUnderControlToken || ((currentFlags ^ requestedFlags) & currencyOrControlBits) !== 0) {
      throw new Error(
        'This identity operation requires currency or control-token authorization that this wallet cannot complete.'
      );
    }

    // Like Verus Mobile, saved logins are only encrypted from the identity's content, never as an upload.
    if (detail.containsSignData() && detail.signDataMap?.hasAddress(IDENTITY_CREDENTIAL.vdxfid)) {
      throw new Error('Encrypted credentials in signDataMap are not supported.');
    }

    if (!approvalRecords) assertNoAppAuthorizationCredentials(detail);

    const namedKeys =
      request == null
        ? new Set<string>()
        : await identityUpdateNamespaces(api).assertNamespaceKeys(coin, request, detail, address);

    await assertNoDirectBucketUpdates(api, coin, detail, identity.identity, namedKeys);

    assertWalletCanSign(identity);

    const contentmultimap = detail.identity.contentMultiMap;

    if (contentmultimap && contentmultimap.kvContent.hasAddress(IDENTITY_CREDENTIAL.vdxfid)) {
      const zaddress = identity.identity.privateaddress;

      if (!zaddress) {
        throw new Error(`No z-address found for identity ${address}.`);
      }

      await encryptCredentialsInContentMultiMap(
        api,
        coin,
        address,
        contentmultimap,
        await credentialBucketOf(api, coin, address, zaddress)
      );
    }

    const jsonidentity = detail.toCLIJson();
    const changedFields = Object.fromEntries(
      Object.entries(jsonidentity).filter(([, value]) => value !== undefined)
    );
    assertValidSignatureRule({...identity.identity, ...changedFields});

    return jsonidentity;
  };

  const identityUpdateNetworkFee = async (coin: string, jsonidentity: object) => {
    const feeSats = await identityUpdateFeeSats(api, coin, jsonidentity);
    const summary = await summarizeNetworkFees(api, coin, feeSats);
    const feeOffer = feeSats == null ? undefined : summary.fees?.[0]?.amount;

    return {summary, feeOffer: feeOffer == null ? undefined : Number(feeOffer)};
  };

  api.native.verusid.identity.preview_identity_update_request = async (
    coin: string,
    detail: IdentityUpdateRequestDetails,
    approvalRecords = false,
    request?: GenericRequest
  ) => {
    const jsonidentity = await prepareIdentityUpdate(coin, detail, approvalRecords, request);

    return (await identityUpdateNetworkFee(coin, jsonidentity)).summary;
  };

  api.native.verusid.identity.execute_identity_update_request = async (
    coin: string,
    detail: IdentityUpdateRequestDetails,
    approvedNetworkFee: unknown,
    approvalRecords = false,
    request?: GenericRequest
  ) => {
    const jsonidentity = await prepareIdentityUpdate(coin, detail, approvalRecords, request);
    const {summary, feeOffer} = await identityUpdateNetworkFee(coin, jsonidentity);

    if (approvedNetworkFee !== summary.label) {
      throw new Error('The network fee changed. Review the update again.');
    }

    const txid = await api.native.update_identity(
      coin,
      jsonidentity,
      false,
      false,
      feeOffer,
      undefined,
      {redactLogs: true}
    );

    return {txid: txid};
  };

  consentRoute(
    api,
    '/native/verusid/identity/preview_identity_update_request',
    {subject: 'identity update'},
    ({chainTicker, detailJSON}) => {
      const request = api.genericRequestUi.pendingRequestOf('identity-update', detailJSON);
      if (request == null) {
        throw new Error('This request detail is not part of the focused login-consent request');
      }

      return api.native.verusid.identity.preview_identity_update_request(
        chainTicker,
        IdentityUpdateRequestDetails.fromJson(detailJSON),
        false,
        request
      );
    }
  );

  consentRoute(
    api,
    '/native/verusid/identity/execute_identity_update_request',
    {subject: 'identity update'},
    ({chainTicker, detailJSON, networkFee}, req) => {
      const detail = IdentityUpdateRequestDetails.fromJson(detailJSON);
      const identity = detail.getIdentityAddress(
        api.genericRequestUi.pendingRequestOf('identity-update', detailJSON)?.isTestnet()
      );

      return withClaim(
        () => api.genericRequestUi.beginCallerDetail(req, 'identity-update', detailJSON, identity),
        async (claim: {request: GenericRequest}) => {
          await appAuthorizationChecks(api).assertMayAnswer(chainTicker, claim.request, identity);
          return api.native.verusid.identity.execute_identity_update_request(
            chainTicker,
            detail,
            networkFee,
            false,
            claim.request
          );
        },
        (result: {txid: string}) => result.txid
      );
    }
  );

  return api;
};
