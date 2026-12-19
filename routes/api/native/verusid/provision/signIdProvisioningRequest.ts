import {
  IDENTITY_AUTH_SIG_VDXF_KEY,
  LoginConsentProvisioningRequest,
  LoginConsentProvisioningRequestInterface,
  VerusIDSignature,
} from 'verus-typescript-primitives';

import {route} from '../../../utils/consentRoute';
import {assertConsentCaller, assertSameChain, chainTickerOf} from '../../../utils/genericRequest';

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
      const {systemId} = api.consentWindows.provisioningSourceOf(capability);
      const requestChain = await chainTickerOf(api, systemId);
      assertSameChain(chainTicker, requestChain, 'provisioning request');
      const signing = api.consentWindows.beginProvisioningSigning(capability, request, raddress);

      try {
        const signedRequest = await api.native.verusid.provision.sign_id_provisioning_request(
          requestChain,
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
