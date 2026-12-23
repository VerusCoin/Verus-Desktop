import {fromBase58Check, I_ADDR_VERSION, R_ADDR_VERSION} from 'verus-typescript-primitives';

export const isRAddress = (address: string): boolean => {
  try {
    return fromBase58Check(address).version === R_ADDR_VERSION;
  } catch {
    return false;
  }
};

export const isIAddress = (address: unknown): boolean => {
  try {
    const decoded = fromBase58Check(address as string);
    return decoded.version === I_ADDR_VERSION && decoded.hash.length === 20;
  } catch {
    return false;
  }
};
