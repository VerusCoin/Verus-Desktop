import {
  LoginConsentProvisioningResponse,
  LoginConsentProvisioningResponseInterface,
} from 'verus-typescript-primitives';

import {route} from '../../../utils/consentRoute';
import {assertConsentCaller} from '../../../utils/genericRequest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('../../../utils/constants/dev_options');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.provision.verify_id_provisioning_response = async (
    response: LoginConsentProvisioningResponseInterface
  ): Promise<{verified: boolean; message?: string}> => {
    const provisioningResponse = new LoginConsentProvisioningResponse(response);

    const currencyObject = await api.native.get_currency(ROOT_SYSTEM_NAME, response.system_id);
    const chainTicker = currencyObject.name.toUpperCase();

    const verified = await api.native.verify_hash(
      chainTicker,
      provisioningResponse.signing_id,
      provisioningResponse.decision.toSha256().toString('hex'),
      provisioningResponse.signature!.signature
    );

    return verified ? {verified} : {verified, message: 'Failed to verify signature'};
  };

  route(api, '/native/verusid/provision/verify_id_provisioning_response', ({response}, req) => {
    assertConsentCaller(req);

    return api.native.verusid.provision.verify_id_provisioning_response(response);
  });

  return api;
};
