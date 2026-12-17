import {LoginConsentRequest, LoginConsentRequestInterface} from 'verus-typescript-primitives';

import {route} from '../../../utils/consentRoute';
import {assertConsentCaller} from '../../../utils/genericRequest';

interface Verification {
  verified: boolean;
  message?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.login.verify_request = async (
    coin: string,
    request: LoginConsentRequestInterface
  ): Promise<Verification> => {
    const loginConsentRequest = new LoginConsentRequest(request);

    const verified = await api.native.verify_hash(
      coin,
      loginConsentRequest.signing_id,
      loginConsentRequest.challenge.toSha256().toString('hex'),
      loginConsentRequest.signature!.signature
    );

    return verified ? {verified} : {verified, message: 'Failed to verify signature'};
  };

  route(
    api,
    '/native/verusid/login/verify_request',
    async ({chainTicker, request, capability}, req) => {
      assertConsentCaller(req);
      const provisioning =
        capability == null
          ? null
          : api.loginConsentUi.beginProvisioningRequestVerification(capability, request);

      try {
        const verification: Verification = await api.native.verusid.login.verify_request(
          chainTicker,
          request
        );

        if (verification.verified === true) {
          provisioning?.confirm();
          api.loginConsentUi.confirmLoginRequestSignature(request);
        }

        return verification;
      } finally {
        provisioning?.release();
      }
    }
  );

  return api;
};
