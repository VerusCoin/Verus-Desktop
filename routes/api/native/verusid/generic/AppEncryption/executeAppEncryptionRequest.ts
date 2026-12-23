import {
  AppEncryptionRequestDetails,
  AppEncryptionResponseDetails,
  GenericRequest,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {consentRoute, withClaim} from '../../../../utils/consentRoute';
import {assertAnswerer} from '../../../../utils/genericRequest';
import {encryptionIndexOf} from '../../../../utils/requestRules';
import {ZGetEncryptionAddressResult} from '../../../zgetencryptionaddress';
import {sealToAddress} from '../encryptGenericResponseDetails';

interface Identity {
  identity: {privateaddress?: string};
}

interface AppEncryptionResult {
  incomingViewingKey: string;
  extendedViewingKey: string;
  address: string;
  extendedSpendingKey?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  /**
   * Derives an app's encryption keys like Verus Mobile (appEncryptionRequestHandler.js): from the
   * user's own z spending key (the identity's private address, which stays in the wallet),
   * fromid = the user, toid = the app's scope, encryptionindex = derivationNumber.
   * With a secondaryDerivationID the app's key is only a step: a second derivation starts from it,
   * toid = the secondaryDerivationID, encryptionindex = secondaryDerivationNumber, and only that
   * second result is returned.
   */
  api.native.verusid.generic.execute_app_encryption_request = async (
    coin: string,
    detail: AppEncryptionRequestDetails,
    fromID: string,
    toID: string
  ): Promise<AppEncryptionResult> => {
    const nested = detail.hasSecondaryDerivationID();
    const encryptionIndex = encryptionIndexOf(detail.derivationNumber, 'derivation number');
    const secondaryIndex = nested
      ? encryptionIndexOf(detail.secondaryDerivationNumber, 'secondary derivation number')
      : null;
    const returnSecret = detail.returnESK(detail.flags);

    const identity: Identity = await api.native.get_identity(coin, fromID);
    const zaddress = identity?.identity?.privateaddress;

    if (!zaddress) {
      throw new Error(`Identity ${fromID} has no private address to derive app keys from.`);
    }

    // The app's key is always derived first. A second derivation needs its spending key.
    let keys: ZGetEncryptionAddressResult = await api.native.z_get_encryption_address(coin, {
      address: zaddress,
      fromid: fromID,
      toid: toID,
      encryptionindex: encryptionIndex,
      returnsecret: nested || returnSecret,
    });

    if (nested) {
      if (!keys || !keys.extendedspendingkey) {
        throw new Error('Unable to derive encryption channel keys.');
      }

      // The first result stays here; only the second one is checked and returned.
      keys = await api.native.z_get_encryption_address(coin, {
        rootkey: keys.extendedspendingkey,
        fromid: fromID,
        toid: detail.secondaryDerivationID.toIAddress(),
        encryptionindex: secondaryIndex,
        returnsecret: returnSecret,
      });
    }

    if (!keys || !/^[0-9a-f]{64}$/i.test(keys.ivk) || !keys.extendedviewingkey || !keys.address) {
      throw new Error('Incomplete key derivation result.');
    }

    if (returnSecret && !keys.extendedspendingkey) {
      throw new Error('Spending key requested but not returned.');
    }

    return {
      extendedViewingKey: keys.extendedviewingkey,
      incomingViewingKey: keys.ivk,
      address: keys.address,
      extendedSpendingKey: returnSecret ? keys.extendedspendingkey : undefined,
    };
  };

  consentRoute(
    api,
    '/native/verusid/generic/execute_app_encryption_request',
    {subject: 'app keys request'},
    ({chainTicker, detailJSON, fromID, toID}, req) =>
      withClaim(
        () =>
          api.genericRequestUi.beginCallerDetail(req, 'app-encryption', detailJSON, fromID, toID),
        async (claim: {request: GenericRequest}) => {
          const detail = AppEncryptionRequestDetails.fromJson(detailJSON);
          await appAuthorizationChecks(api).assertAppKeysUser(chainTicker, claim.request, fromID);
          assertAnswerer(
            claim.request,
            (await api.native.get_identity(chainTicker, fromID))?.identity ?? {}
          );

          if (!detail.hasEncryptResponseToAddress()) {
            throw new Error('App encryption requests must specify encryptResponseToAddress.');
          }

          const keys = await api.native.verusid.generic.execute_app_encryption_request(
            chainTicker,
            detail,
            fromID,
            toID
          );

          const responseDetail = AppEncryptionResponseDetails.fromJson({
            version: 1,
            incomingviewingkey: keys.incomingViewingKey,
            extendedviewingkey: keys.extendedViewingKey,
            address: keys.address,
            extendedspendingkey: keys.extendedSpendingKey,
          });

          if (detail.requestID) {
            responseDetail.requestID = detail.requestID;
            responseDetail.toggleContainsRequestID();
          }

          return sealToAddress(
            api,
            chainTicker,
            fromID,
            responseDetail.toBuffer().toString('hex'),
            detail.encryptResponseToAddress.toAddressString()
          );
        }
      )
  );

  return api;
};
