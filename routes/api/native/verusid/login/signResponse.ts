import {
  LOGIN_CONSENT_RESPONSE_SIG_VDXF_KEY,
  LoginConsentResponse,
  LoginConsentResponseInterface,
  VerusIDSignature,
} from 'verus-typescript-primitives';

import {route, withClaim} from '../../../utils/consentRoute';
import {
  assertConsentCaller,
  assertSameChain,
  assertWalletCanSign,
} from '../../../utils/genericRequest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.login.sign_response = async (
    coin: string,
    response: LoginConsentResponseInterface
  ): Promise<{response: LoginConsentResponse}> => {
    const loginResponse = new LoginConsentResponse(response);

    const verificationCheck = await api.native.verusid.login.verify_request(
      coin,
      loginResponse.decision.request
    );

    if (!verificationCheck.verified) {
      throw new Error(verificationCheck.message);
    }

    assertWalletCanSign(await api.native.get_identity(coin, loginResponse.signing_id));

    const signdataResult = await api.native.sign_data(coin, {
      address: loginResponse.signing_id,
      datahash: loginResponse.decision.toSha256().toString('hex'),
    });

    loginResponse.signature = new VerusIDSignature(
      {signature: signdataResult.signature},
      LOGIN_CONSENT_RESPONSE_SIG_VDXF_KEY
    );

    return {response: loginResponse};
  };

  route(api, '/native/verusid/login/sign_response', async ({chainTicker, response}, req) => {
    assertConsentCaller(req);
    const requestChain = await api.loginConsentUi.loginRequestChain(
      new LoginConsentResponse(response).decision.request
    );
    assertSameChain(chainTicker, requestChain, 'sign-in');

    return withClaim(
      () => api.loginConsentUi.beginPendingResponse(response),
      () => api.native.verusid.login.sign_response(requestChain, response),
      () => undefined
    );
  });

  return api;
};
