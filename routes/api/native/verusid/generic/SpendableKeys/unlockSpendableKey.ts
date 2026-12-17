import {GenericRequest} from 'verus-typescript-primitives';

import {assertIndex, parseGenericRequestHex} from '../../../../utils/genericRequest';

import {spendableKeyDetailsOrdinalToMnemonic} from './spendableKeyHelpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.unlock_spendable_key = async (
    request: GenericRequest,
    detailIndex: number,
    password?: string
  ): Promise<{address: string}> => {
    assertIndex(detailIndex, 'request details');
    const mnemonic = await spendableKeyDetailsOrdinalToMnemonic(
      request.details[detailIndex],
      password
    );
    const keys = api.seedToWif(mnemonic, 'vrsc', true);

    return {address: keys.pub};
  };

  api.setPost(
    '/native/verusid/generic/unlock_spendable_key',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {request, detailIndex, password} = req.body;

      try {
        const result = await api.native.verusid.generic.unlock_spendable_key(
          parseGenericRequestHex(request),
          detailIndex,
          password
        );

        res.send(
          JSON.stringify({
            msg: 'success',
            result,
          })
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        res.send(
          JSON.stringify({
            msg: 'error',
            result: message,
          })
        );
      }
    },
    true
  );

  return api;
};
