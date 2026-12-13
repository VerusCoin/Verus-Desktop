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

// An index from a window must be a whole number before it picks a detail or an item, so a string
// or a property name can't stand in for one.
export const assertIndex = (index: unknown, subject: string): void => {
  if (!Number.isInteger(index) || (index as number) < 0) {
    throw new Error(`Invalid index for ${subject}`);
  }
};

// Desktop only acts on requests for the chain it is running, e.g. 'spendable key' or 'invoice'.
export const assertRootSystem = (chainTicker: string, subject: string): void => {
  if (chainTicker !== ROOT_SYSTEM_NAME) {
    throw new Error(
      `This ${subject} is for ${chainTicker}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}.`
    );
  }
};
