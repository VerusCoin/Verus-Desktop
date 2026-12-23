import {networks, Transaction} from '@bitgo/utxo-lib';
import {I_ADDR_VERSION, R_ADDR_VERSION} from 'verus-typescript-primitives/dist/constants/vdxf';

import {satsToCoins} from '../daemonHelpers';
import {
  AddressUtxo,
  getSweepClaimFee,
  IdentityClaim,
  SPENDABLE_KEY_CLAIM_FEE_SATS,
  sumUtxoBalances,
  utxoKey,
} from './spendableKeyHelpers';

import {DEST_ID, DEST_PKH, fromBase58Check, TransferDestination} from './claimPrimitives';
import {ClaimDestination, ClaimSystem, OutputSummary, SweepOutput} from './claimTypes';

export const SPENDABLE_KEY_CLAIM_FEE_COINS = Number(satsToCoins(SPENDABLE_KEY_CLAIM_FEE_SATS));

const toTransferDestination = (address: string): ClaimDestination => {
  const {hash, version} = fromBase58Check(address);
  let type;

  if (version === R_ADDR_VERSION) {
    type = DEST_PKH;
  } else if (version === I_ADDR_VERSION) {
    type = DEST_ID;
  } else {
    throw new Error('Incompatible address type.');
  }

  return new TransferDestination({destinationBytes: hash, type});
};

export const getUsedUtxos = (txHex: string, candidates: AddressUtxo[]): AddressUtxo[] => {
  const tx = Transaction.fromHex(txHex, networks.verus);

  return tx.ins.map((input: {hash: Buffer; index: number}) => {
    const txid = Buffer.from(input.hash).reverse().toString('hex');
    const found = candidates.find(utxo => utxo.txid === txid && utxo.outputIndex === input.index);

    if (!found) {
      throw new Error(`Cannot find transaction input ${txid}:${input.index}`);
    }

    return found;
  });
};

export const uniqueUtxos = (utxos: AddressUtxo[]): AddressUtxo[] => {
  const seen = new Set<string>();
  const unique: AddressUtxo[] = [];

  for (const utxo of utxos) {
    const key = utxoKey(utxo);

    if (!seen.has(key)) {
      seen.add(key);
      unique.push(utxo);
    }
  }

  return unique;
};

export const getSweepOutputPlan = ({
  system,
  destinationAddress,
  availableUtxos,
  includesIdentityUpdate = false,
}: {
  system: ClaimSystem;
  destinationAddress: string;
  availableUtxos: AddressUtxo[];
  includesIdentityUpdate?: boolean;
}): {feeCoins: number; feeSats: bigint; outputs: SweepOutput[]} => {
  const balanceMap = sumUtxoBalances(system.systemId, availableUtxos);
  const nativeBalance = balanceMap.get(system.systemId) ?? 0n;
  const hasNonNative = Array.from(balanceMap.entries()).some(
    ([currencyId, sats]) => currencyId !== system.systemId && sats > 0n
  );
  const feeSats = getSweepClaimFee(hasNonNative, includesIdentityUpdate);
  const feeCoins = Number(satsToCoins(feeSats));

  if (nativeBalance <= 0n) {
    if (hasNonNative) {
      throw new Error(`Spendable key on ${system.name} has assets but no native funds for fees.`);
    }

    return {feeCoins, feeSats, outputs: []};
  }

  if (nativeBalance < feeSats || (!hasNonNative && nativeBalance <= feeSats)) {
    throw new Error(
      `Spendable key on ${system.name} does not contain enough native funds to pay the sweep fee.`
    );
  }

  const destination = toTransferDestination(destinationAddress);
  const outputs: SweepOutput[] = [];

  for (const [currencyId, sats] of balanceMap.entries()) {
    if (sats <= 0n) continue;

    if (currencyId === system.systemId) {
      const nativeOut = sats - feeSats;

      if (nativeOut > 0n) {
        outputs.push({currency: currencyId, satoshis: nativeOut.toString(), address: destination});
      }
    } else {
      outputs.push({currency: currencyId, satoshis: sats.toString(), address: destination});
    }
  }

  return {feeCoins, feeSats, outputs};
};

export const toCurrencyTransferOutputs = (outputs: SweepOutput[]) => {
  const outputIndexes = new Map<string, number>();
  const currencyTransferOutputs: {currencies: Record<string, string>; address: ClaimDestination}[] =
    [];

  for (const {currency, satoshis, address} of outputs) {
    const outputKey = address.getAddressString();
    let outputIndex = outputIndexes.get(outputKey);

    if (outputIndex == null) {
      outputIndex = currencyTransferOutputs.length;
      outputIndexes.set(outputKey, outputIndex);
      currencyTransferOutputs.push({currencies: {}, address});
    }

    const currencyOutput = currencyTransferOutputs[outputIndex];
    const previousSatoshis = currencyOutput.currencies[currency];

    currencyOutput.currencies[currency] =
      previousSatoshis == null
        ? satoshis
        : (BigInt(previousSatoshis) + BigInt(satoshis)).toString();
  }

  return currencyTransferOutputs;
};

export const toOutputSummaries = (outputs: SweepOutput[]): OutputSummary[] =>
  outputs.map(output => ({
    currencyId: output.currency,
    satoshis: output.satoshis,
    amount: satsToCoins(BigInt(output.satoshis)),
  }));

export const getIdentityBalanceOutputSummaries = (
  system: ClaimSystem,
  identity: IdentityClaim,
  excludedUtxos: AddressUtxo[] = []
): OutputSummary[] => {
  const excludedKeys = new Set(excludedUtxos.map(utxoKey));
  const retainedUtxos = identity.utxos.filter(utxo => !excludedKeys.has(utxoKey(utxo)));

  return Array.from(sumUtxoBalances(system.systemId, retainedUtxos).entries())
    .filter(([, sats]) => sats > 0n)
    .map(([currencyId, sats]) => ({
      currencyId,
      satoshis: sats.toString(),
      amount: satsToCoins(sats),
    }));
};

export const getNativeFeeSatsFromDeltas = (
  deltas: Map<string, {toString(): string}> | undefined,
  systemId: string,
  fallbackFeeSats: bigint
): bigint => {
  const nativeDelta = deltas?.get(systemId);

  if (nativeDelta == null) return fallbackFeeSats;

  const sats = BigInt(nativeDelta.toString());

  return sats < 0n ? -sats : sats;
};

export const verifiedIdentityFees = (
  updateTx: {fundingApproval?: {fees: Record<string, string>; nativeFee: string}},
  systemId: string
): Record<string, string> => {
  if (updateTx.fundingApproval == null) throw new Error('The claim fee has not been verified.');

  return {...updateTx.fundingApproval.fees, [systemId]: updateTx.fundingApproval.nativeFee};
};
