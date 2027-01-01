import {GenericRequest} from 'verus-typescript-primitives';

import {consentRoute} from '../../../../utils/consentRoute';
import {assertIndex, parseGenericRequestHex} from '../../../../utils/genericRequest';

import {giftCardOf, spendableKeyDetailsOrdinalToMnemonic} from './spendableKeyHelpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.unlock_spendable_key = async (
    request: GenericRequest,
    detailIndex: number,
    password?: string
  ): Promise<{address: string}> => {
    assertIndex(detailIndex, 'request details');
    const mnemonic = await spendableKeyDetailsOrdinalToMnemonic(
      giftCardOf(request, detailIndex),
      password
    );
    const keys = api.seedToWif(mnemonic, 'vrsc', true);

    return {address: keys.pub};
  };

  consentRoute(
    api,
    '/native/verusid/generic/unlock_spendable_key',
    {subject: 'spendable key'},
    ({request, detailIndex, password}) =>
      api.native.verusid.generic.unlock_spendable_key(
        parseGenericRequestHex(request),
        detailIndex,
        password
      )
  );

  return api;
};
