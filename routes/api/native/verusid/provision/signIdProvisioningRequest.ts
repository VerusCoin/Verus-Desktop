import {
  IDENTITY_AUTH_SIG_VDXF_KEY,
  LoginConsentProvisioningRequest,
  LoginConsentProvisioningRequestInterface,
  VerusIDSignature,
} from 'verus-typescript-primitives';

import {route} from '../../../utils/consentRoute';
import {assertConsentCaller} from '../../../utils/genericRequest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.provision.sign_id_provisioning_request = async (
    coin: string,
    request: LoginConsentProvisioningRequestInterface,
    raddress: string
  ): Promise<LoginConsentProvisioningRequest> => {
    const provisioningRequest = new LoginConsentProvisioningRequest(request);

    const signdataResult = await api.native.sign_data(coin, {
      address: raddress,
      datahash: provisioningRequest.challenge.toSha256().toString('hex'),
    });

    provisioningRequest.signature = new VerusIDSignature(
      {signature: signdataResult.signature},
      IDENTITY_AUTH_SIG_VDXF_KEY
    );

    return provisioningRequest;
  };

  route(
    api,
    '/native/verusid/provision/sign_id_provisioning_request',
    async ({chainTicker, request, raddress, capability}, req) => {
      assertConsentCaller(req);
      const signing = api.loginConsentUi.beginProvisioningSigning(capability, request, raddress);

      try {
        const signedRequest = await api.native.verusid.provision.sign_id_provisioning_request(
          chainTicker,
          request,
          raddress
        );
        signing.register(signedRequest);

        return signedRequest;
      } finally {
        signing.release();
      }
    }
  );

  return api;
};
