import {
  IDENTITY_CREDENTIAL,
  IDENTITY_FLAG_ACTIVECURRENCY,
  IDENTITY_FLAG_REVOKED,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  IdentityUpdateRequestDetails,
} from 'verus-typescript-primitives';
import {MIN_IDENTITY_UPDATE_EXPIRY_DELTA} from 'verusid-ts-client';

import {encryptCredentialsInContentMultiMap} from '../../../utils/credentials/encryptCredentials';
import {ZGetEncryptionAddressArgs, ZGetEncryptionAddressResult} from '../../zgetencryptionaddress';

// identityUpdatePolicy.js uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {assertSingleSignatureIdentity} = require('../../identityUpdatePolicy');
// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../utils/constants/dev_options');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
module.exports = (api: any) => {
  api.native.verusid.identity.execute_identity_update_request = async (
    coin: string,
    detail: IdentityUpdateRequestDetails
  ) => {
    // Replace any values that need to be encrypted before updating the identity.
    if (!detail.identity) {
      throw new Error('IdentityUpdateRequest does not contain an identity.');
    }

    // Find the identity by its address like Verus Mobile, since a sub-ID can have the same name
    // as another identity. Generic requests only run on VRSC or VRSCTEST.
    const address = detail.getIdentityAddress(coin === 'VRSCTEST');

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

    // Same rule as update_id: Desktop only changes single-signature identities.
    assertSingleSignatureIdentity(identity.identity);

    const contentmultimap = detail.identity.contentMultiMap;

    if (contentmultimap && contentmultimap.kvContent.hasAddress(IDENTITY_CREDENTIAL.vdxfid)) {
      const zaddress = identity.identity.privateaddress;

      if (!zaddress) {
        throw new Error(`No z-address found for identity ${address}.`);
      }

      const args: ZGetEncryptionAddressArgs = {
        address: zaddress,
        fromid: address,
        toid: address,
      };

      // Generate the viewing key and encryption address to encrypt the credentials.
      const encryptionAddressInfo: ZGetEncryptionAddressResult =
        await api.native.z_get_encryption_address(coin, args);

      await encryptCredentialsInContentMultiMap(
        api,
        coin,
        address,
        contentmultimap,
        encryptionAddressInfo.ivk,
        encryptionAddressInfo.address
      );
    }

    const jsonidentity = detail.toCLIJson();
    const changedFields = Object.fromEntries(
      Object.entries(jsonidentity).filter(([, value]) => value !== undefined)
    );
    assertSingleSignatureIdentity({...identity.identity, ...changedFields});

    const txid = await api.native.update_identity(coin, jsonidentity);

    return {txid: txid};
  };

  api.setPost(
    '/native/verusid/identity/execute_identity_update_request',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {chainTicker, detailJSON} = req.body;
      let pendingDetail = null;

      try {
        // The consent window may only update an identity its focused request asks for, once.
        pendingDetail = api.loginConsentUi.beginCallerDetail(req, 'identity-update', detailJSON);
        const detail = IdentityUpdateRequestDetails.fromJson(detailJSON);
        const result = await api.native.verusid.identity.execute_identity_update_request(
          chainTicker,
          detail
        );

        pendingDetail?.consume();
        res.send(
          JSON.stringify({
            msg: 'success',
            result,
          })
        );
      } catch (e) {
        pendingDetail?.release();
        const message = e instanceof Error ? e.message : String(e);
        res.send(
          JSON.stringify({
            msg: 'error',
            result: message,
          })
        );
      }
    }
  );

  return api;
};
