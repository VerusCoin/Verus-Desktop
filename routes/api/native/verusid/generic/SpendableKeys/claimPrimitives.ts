import {smarttxs} from '@bitgo/utxo-lib';
import {primitives} from 'verusid-ts-client';

// Ported from Verus Mobile's src/utils/spendableKey/spendableKey.js (claim part) and
// src/utils/api/channels/verusid/requests/updateIdentity.js, keeping their function names.

// verusid-ts-client checks `instanceof Identity`, so objects handed to it are built from the
// primitives it exports rather than Desktop's own copy.
export const {
  DEST_ID,
  DEST_PKH,
  Identity,
  OPS,
  OptCCParams,
  TransferDestination,
  decompile,
  fromBase58Check,
} = primitives;

export const {getFundedTxBuilder, validateFundedCurrencyTransfer} = smarttxs;
