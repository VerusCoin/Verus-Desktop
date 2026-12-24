import {ECPair, networks, Transaction} from '@bitgo/utxo-lib';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';
import {VerusIdInterface} from 'verusid-ts-client';

import {getFundedTxBuilder} from './claimPrimitives';
import {ClaimResult, ClaimTransaction, VerusIdUtxos} from './claimTypes';

const signSweepTransaction = (transaction: ClaimTransaction): string => {
  const txb = getFundedTxBuilder(
    transaction.txHex,
    networks.verus,
    transaction.inputs.map(input => Buffer.from(input.script, 'hex'))
  );

  for (let i = 0; i < transaction.inputs.length; i++) {
    const keyPair = ECPair.fromWIF(transaction.claimWif, networks.verus);

    txb.sign(i, keyPair, null, Transaction.SIGHASH_ALL, transaction.inputs[i].satoshis);
  }

  return txb.build().toHex();
};

const deriveRawTransactionId = (rawTx: string): string =>
  Transaction.fromHex(rawTx, networks.verus).getId();

// Mobile's prepareSpendableKeyClaimBroadcast and broadcastPendingTransactions, without the saved
// retry (durableBroadcast): sign everything first, then send in order and stop at the first error.
export const broadcastSpendableKeyClaim = async ({
  rpc,
  verusId,
  transactions,
}: {
  rpc: VerusdRpcInterface;
  verusId: VerusIdInterface;
  transactions: ClaimTransaction[];
}): Promise<ClaimResult[]> => {
  const signedTransactions = transactions.map(transaction => {
    let rawTx: string;

    if (transaction.type === 'identity') {
      rawTx = verusId.signUpdateIdentityTransaction(
        transaction.txHex,
        transaction.inputs as unknown as VerusIdUtxos,
        transaction.keys as string[][]
      );
    } else if (transaction.type === 'sweep') {
      rawTx = signSweepTransaction(transaction);
    } else {
      throw new Error(`Unsupported spendable-key transaction type: ${transaction.type}`);
    }

    return {transaction, rawTx, txid: deriveRawTransactionId(rawTx)};
  });
  const results: ClaimResult[] = [];

  for (const {transaction, rawTx, txid} of signedTransactions) {
    const response = await rpc.sendRawTransaction(rawTx);
    let broadcastError: string | null = null;

    if (response.error != null) {
      broadcastError = response.error.message;
    } else if (typeof response.result !== 'string' || response.result.length === 0) {
      broadcastError = 'Transaction broadcast returned no transaction ID.';
    } else if (response.result.toLowerCase() !== txid.toLowerCase()) {
      broadcastError = 'Transaction broadcast returned an unexpected transaction ID.';
    }

    if (broadcastError != null) {
      throw Object.assign(new Error(broadcastError), {results});
    }

    results.push({
      type: transaction.type,
      txid,
      includesSweep: transaction.includesSweep === true,
      identity: transaction.identity ?? null,
      outputs: transaction.outputs,
    });
  }

  return results;
};
