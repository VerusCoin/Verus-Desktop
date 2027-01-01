import {networks} from '@bitgo/utxo-lib';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';
import {VerusIdInterface} from 'verusid-ts-client';

import {satsToCoins, unwrapRpc} from '../daemonHelpers';
import {
  AddressUtxo,
  IdentityClaim,
  SPENDABLE_KEY_CLAIM_FEE_SATS,
  subtractBalanceMap,
  sumUtxoBalances,
} from './spendableKeyHelpers';

import {
  applyClaimedIdentityAddresses,
  controlsClaimedIdentity,
  createUpdateIdentityTxWithUtxos,
  createUpdateIdentityWithCurrencyTransferTx,
  getIdentityUtxosUsed,
  getUpdatableIdentity,
} from './claimIdentityTransfer';
import {
  getIdentityBalanceOutputSummaries,
  getNativeFeeSatsFromDeltas,
  getSweepOutputPlan,
  getUsedUtxos,
  SPENDABLE_KEY_CLAIM_FEE_COINS,
  toCurrencyTransferOutputs,
  toOutputSummaries,
  uniqueUtxos,
  verifiedIdentityFees,
} from './claimOutputs';
import {validateFundedCurrencyTransfer} from './claimPrimitives';
import {ClaimIdentityTarget, ClaimSystem, ClaimTransaction} from './claimTypes';

export const buildSweepTransaction = async ({
  rpc,
  system,
  destinationAddress,
  availableUtxos,
}: {
  rpc: VerusdRpcInterface;
  system: ClaimSystem;
  destinationAddress: string;
  availableUtxos: AddressUtxo[];
}): Promise<ClaimTransaction | null> => {
  const {feeCoins, feeSats, outputs} = getSweepOutputPlan({
    system,
    destinationAddress,
    availableUtxos,
  });

  if (outputs.length === 0) return null;

  const info = unwrapRpc(await rpc.getInfo());

  const unfundedTxHex = VerusIdInterface.createUnfundedCurrencyTransferTransaction(
    system.systemId,
    toCurrencyTransferOutputs(outputs),
    Number(info.longestchain) + 100
  );

  const fundRes = await rpc.fundRawTransaction(
    unfundedTxHex,
    availableUtxos.map(utxo => ({voutnum: utxo.outputIndex, txid: utxo.txid})),
    destinationAddress,
    feeCoins
  );
  const fundedTxHex = unwrapRpc(fundRes).hex;

  const validation = validateFundedCurrencyTransfer(
    system.systemId,
    fundedTxHex,
    unfundedTxHex,
    destinationAddress,
    networks.verus,
    availableUtxos
  );

  if (!validation.valid) {
    throw new Error(validation.message);
  }

  const actualNativeFee = BigInt(validation.fees?.[system.systemId] ?? 0);

  if (actualNativeFee > feeSats) {
    throw new Error('Fee exceeds maximum spendable key claim fee.');
  }

  return {
    type: 'sweep',
    systemId: system.systemId,
    txHex: fundedTxHex,
    inputs: getUsedUtxos(fundedTxHex, availableUtxos),
    claimWif: system.claimWif,
    outputs: toOutputSummaries(outputs),
    fees: {...validation.fees},
  };
};

export const buildCombinedIdentityAndSweepTransaction = async ({
  rpc,
  verusId,
  requestIsTestnet,
  system,
  identity,
  target,
  availableUtxos,
}: {
  rpc: VerusdRpcInterface;
  verusId: VerusIdInterface;
  requestIsTestnet: boolean;
  system: ClaimSystem;
  identity: IdentityClaim;
  target: ClaimIdentityTarget;
  availableUtxos: AddressUtxo[];
}): Promise<ClaimTransaction> => {
  const updatableIdentity = await getUpdatableIdentity(rpc, identity.result);

  // The card's funds only go to the identity when no one else can revoke or recover it.
  // Otherwise they go to the wallet's own address, like Verus Mobile.
  const selfControlled =
    target.sweepToWallet !== true &&
    controlsClaimedIdentity(updatableIdentity.identity, identity.identityAddress);

  const fundingUtxos = uniqueUtxos(availableUtxos);
  const {feeCoins, outputs} = getSweepOutputPlan({
    system,
    destinationAddress: selfControlled ? identity.identityAddress : target.destinationAddress,
    availableUtxos: fundingUtxos,
    includesIdentityUpdate: true,
  });

  applyClaimedIdentityAddresses({identity: updatableIdentity.identity, ...target});

  const spentIdentityUtxos = getIdentityUtxosUsed(identity, fundingUtxos);
  const changeAddress =
    selfControlled && spentIdentityUtxos.length > 0
      ? identity.identityAddress
      : target.destinationAddress;
  const updateTx = await createUpdateIdentityWithCurrencyTransferTx({
    verusId,
    systemId: system.systemId,
    identity: updatableIdentity.identity,
    changeAaddr: changeAddress,
    rawIdTx: updatableIdentity.tx,
    idHeight: identity.result.blockheight as number,
    currencyTransferOutputs: toCurrencyTransferOutputs(outputs),
    utxos: fundingUtxos,
    maxFee: feeCoins,
    expectedIdentityPrimaryAddress: target.destinationAddress,
    isTestnet: requestIsTestnet,
  });
  const inputs = updateTx.utxos as unknown as AddressUtxo[];

  return {
    type: 'identity',
    systemId: system.systemId,
    txHex: updateTx.hex,
    inputs,
    keys: inputs.map(() => [system.claimWif]),
    identity: {
      identityAddress: identity.identityAddress,
      fullyQualifiedName: identity.fullyQualifiedName,
    },
    outputs: [
      ...toOutputSummaries(outputs),
      ...getIdentityBalanceOutputSummaries(system, identity, spentIdentityUtxos),
    ],
    includesSweep: true,
    fees: verifiedIdentityFees(updateTx, system.systemId),
  };
};

export const buildIdentityTransactionWithIdentityFee = async ({
  rpc,
  verusId,
  requestIsTestnet,
  system,
  identity,
  target,
  feeUtxos,
}: {
  rpc: VerusdRpcInterface;
  verusId: VerusIdInterface;
  requestIsTestnet: boolean;
  system: ClaimSystem;
  identity: IdentityClaim;
  target: ClaimIdentityTarget;
  feeUtxos: AddressUtxo[];
}): Promise<ClaimTransaction> => {
  const updatableIdentity = await getUpdatableIdentity(rpc, identity.result);

  applyClaimedIdentityAddresses({identity: updatableIdentity.identity, ...target});

  const updateTx = await createUpdateIdentityTxWithUtxos({
    verusId,
    identity: updatableIdentity.identity,
    changeAaddr: identity.identityAddress,
    rawIdTx: updatableIdentity.tx,
    idHeight: identity.result.blockheight as number,
    utxos: feeUtxos,
    maxFee: SPENDABLE_KEY_CLAIM_FEE_COINS,
    isTestnet: requestIsTestnet,
  });
  const actualFeeSats = getNativeFeeSatsFromDeltas(
    updateTx.deltas,
    system.systemId,
    SPENDABLE_KEY_CLAIM_FEE_SATS
  );
  const changeBalances = sumUtxoBalances(system.systemId, feeUtxos);

  subtractBalanceMap(changeBalances, system.systemId, actualFeeSats);

  const changeOutputs = Array.from(changeBalances.entries())
    .filter(([, sats]) => sats > 0n)
    .map(([currencyId, sats]) => ({
      currencyId,
      satoshis: sats.toString(),
      amount: satsToCoins(sats),
    }));
  const inputs = updateTx.utxos as unknown as AddressUtxo[];

  return {
    type: 'identity',
    systemId: system.systemId,
    txHex: updateTx.hex,
    inputs,
    keys: inputs.map(() => [system.claimWif]),
    identity: {
      identityAddress: identity.identityAddress,
      fullyQualifiedName: identity.fullyQualifiedName,
    },
    outputs: [...changeOutputs, ...getIdentityBalanceOutputSummaries(system, identity, feeUtxos)],
    fees: verifiedIdentityFees(updateTx, system.systemId),
  };
};
