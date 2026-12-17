import {GenericRequest, VerifiableSignatureData} from 'verus-typescript-primitives';

import {consentRoute} from '../../../utils/consentRoute';
import {parseGenericRequestHex} from '../../../utils/genericRequest';

interface Verification {
  verified: boolean;
  message?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.verify_generic_request = async (
    coin: string,
    request: GenericRequest
  ): Promise<Verification> => {
    if (!request.signature.version.eq(VerifiableSignatureData.DEFAULT_VERSION)) {
      return {verified: false, message: 'Unsupported signature version'};
    }

    const verified = await api.native.verify_hash(
      coin,
      request.signature.identityID.toIAddress(),
      request.getRawDataSha256().toString('hex'),
      request.signature.signatureAsVch.toString('base64')
    );

    return verified ? {verified} : {verified, message: 'Failed to verify signature'};
  };

  consentRoute(
    api,
    '/native/verusid/generic/verify_generic_request',
    {subject: 'request'},
    async ({chainTicker, request, capability}) => {
      const provisioning =
        capability == null
          ? null
          : api.loginConsentUi.beginGenericProvisioningRequestVerification(capability, request);

      try {
        const genericRequest = parseGenericRequestHex(request);
        const verification: Verification = await api.native.verusid.generic.verify_generic_request(
          chainTicker,
          genericRequest
        );

        if (verification.verified === true) {
          provisioning?.confirm();
          api.loginConsentUi.confirmGenericRequestSignature(chainTicker, genericRequest);
        }

        return verification;
      } finally {
        provisioning?.release();
      }
    }
  );

  return api;
};
