import {GenericRequest} from 'verus-typescript-primitives';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('./constants/dev_options');

// The deeplink handler and the consent window pass generic requests as hex, so IPC doesn't turn
// the buffer into a larger JSON object.
export const parseGenericRequestHex = (hex: unknown): GenericRequest => {
  if (typeof hex !== 'string') {
    throw new Error('Generic request must be a hex string');
  }

  const request = new GenericRequest();
  request.fromBuffer(Buffer.from(hex, 'hex'));

  return request;
};

// Desktop only acts on requests for the chain it is running, e.g. 'spendable key' or 'invoice'.
export const assertRootSystem = (chainTicker: string, subject: string): void => {
  if (chainTicker !== ROOT_SYSTEM_NAME) {
    throw new Error(
      `This ${subject} is for ${chainTicker}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}.`
    );
  }
};
