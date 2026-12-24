import {VerusdRpcInterface} from 'verusd-rpc-ts-client';
import {VerusIdInterface} from 'verusid-ts-client';

import {
  AddressUtxo,
  getIdentityFeeUtxos,
  getNativeBalance,
  getSweepClaimFee,
  getUtxoNativeSatoshis,
  hasNonNativeBalance,
  isLeftoverTooSmallToSweep,
  isPureNativeUtxo,
  removeUtxos,
  selectUtxosForAmount,
  shouldCombineIdentityWithSweep,
  SPENDABLE_KEY_CLAIM_FEE_SATS,
  utxoKey,
} from './spendableKeyHelpers';

import {
  applyClaimedIdentityAddresses,
  createUpdateIdentityTxWithUtxos,
  getUpdatableIdentity,
} from './claimIdentityTransfer';
import {
  getIdentityBalanceOutputSummaries,
  SPENDABLE_KEY_CLAIM_FEE_COINS,
  uniqueUtxos,
  verifiedIdentityFees,
} from './claimOutputs';
import {
  buildCombinedIdentityAndSweepTransaction,
  buildIdentityTransactionWithIdentityFee,
  buildSweepTransaction,
} from './claimTransactions';
import {ClaimIdentityTarget, ClaimSystem, ClaimTransaction} from './claimTypes';

// Desktop only scans its root chain, so this is Mobile's per-system loop body for one system.
export const preflightSpendableKeyClaim = async ({
  rpc,
  verusId,
  requestIsTestnet,
  system,
  target,
}: {
  rpc: VerusdRpcInterface;
  verusId: VerusIdInterface;
  requestIsTestnet: boolean;
  system: ClaimSystem;
  target: ClaimIdentityTarget;
}): Promise<ClaimTransaction[]> => {
  const transactions: ClaimTransaction[] = [];
  const unsupportedIdentity = system.identities.find(identity => identity.unsupportedReason);

  if (unsupportedIdentity) {
    throw new Error(unsupportedIdentity.unsupportedReason as string);
  }

  if (!target.destinationAddress) {
    throw new Error(`No destination address found for ${system.name}.`);
  }

  let availableUtxos = [...system.utxos];

  for (let i = 0; i < system.identities.length; i++) {
    const identity = system.identities[i];
    const feeCandidates = availableUtxos.filter(isPureNativeUtxo(system.systemId));
    const feeUtxos = selectUtxosForAmount(
      feeCandidates,
      SPENDABLE_KEY_CLAIM_FEE_SATS,
      utxo => getUtxoNativeSatoshis(system.systemId, utxo)
    );
    const combineIdentityWithSweep = shouldCombineIdentityWithSweep(
      system.systemId,
      availableUtxos,
      identity,
      i === system.identities.length - 1
    );

    if (combineIdentityWithSweep) {
      const hasNonNative = hasNonNativeBalance(system.systemId, availableUtxos);
      const feeSats = getSweepClaimFee(hasNonNative, true);
      const nativeBalance = getNativeBalance(system.systemId, availableUtxos);
      let combinedUtxos = availableUtxos;

      if (nativeBalance < feeSats || (!hasNonNative && nativeBalance <= feeSats)) {
        const identityFeeUtxos = getIdentityFeeUtxos(
          system.systemId,
          identity,
          feeSats,
          nativeBalance
        );

        if (identityFeeUtxos != null) {
          combinedUtxos = uniqueUtxos([...availableUtxos, ...identityFeeUtxos]);
        }
      }

      transactions.push(
        await buildCombinedIdentityAndSweepTransaction({
          rpc,
          verusId,
          requestIsTestnet,
          system,
          identity,
          target,
          availableUtxos: combinedUtxos,
        })
      );
      availableUtxos = [];
      continue;
    }

    if (feeUtxos == null) {
      const identityFeeUtxos = getIdentityFeeUtxos(
        system.systemId,
        identity,
        SPENDABLE_KEY_CLAIM_FEE_SATS
      );

      if (identityFeeUtxos == null) {
        throw new Error(
          `Spendable key on ${system.name} does not contain enough native fee UTXOs to update ${identity.fullyQualifiedName || identity.identityAddress}.`
        );
      }

      transactions.push(
        await buildIdentityTransactionWithIdentityFee({
          rpc,
          verusId,
          requestIsTestnet,
          system,
          identity,
          target,
          feeUtxos: identityFeeUtxos,
        })
      );

      if (!hasNonNativeBalance(system.systemId, availableUtxos)) {
        availableUtxos = [];
      }

      continue;
    }

    const updatableIdentity = await getUpdatableIdentity(rpc, identity.result);

    applyClaimedIdentityAddresses({identity: updatableIdentity.identity, ...target});

    const updateTx = await createUpdateIdentityTxWithUtxos({
      verusId,
      identity: updatableIdentity.identity,
      changeAaddr: target.destinationAddress,
      rawIdTx: updatableIdentity.tx,
      idHeight: identity.result.blockheight as number,
      utxos: feeUtxos,
      maxFee: SPENDABLE_KEY_CLAIM_FEE_COINS,
      isTestnet: requestIsTestnet,
    });
    const inputs = updateTx.utxos as unknown as AddressUtxo[];
    const fundingInputs = inputs.filter(utxo =>
      availableUtxos.some(candidate => utxoKey(candidate) === utxoKey(utxo))
    );

    availableUtxos = removeUtxos(availableUtxos, fundingInputs);

    transactions.push({
      type: 'identity',
      systemId: system.systemId,
      txHex: updateTx.hex,
      inputs,
      keys: inputs.map(() => [system.claimWif]),
      identity: {
        identityAddress: identity.identityAddress,
        fullyQualifiedName: identity.fullyQualifiedName,
      },
      outputs: getIdentityBalanceOutputSummaries(system, identity),
      fees: verifiedIdentityFees(updateTx, system.systemId),
    });
  }

  // What is left after the identities can be too small to pay its own sweep fee, such as a spare
  // fee output. It stays on the card, so it cannot stop the claim of everything else.
  const leftoverTooSmallToSweep =
    transactions.length > 0 && isLeftoverTooSmallToSweep(system.systemId, availableUtxos);

  const sweepTransaction = leftoverTooSmallToSweep
    ? null
    : await buildSweepTransaction({
        rpc,
        system,
        destinationAddress: target.destinationAddress,
        availableUtxos,
      });

  if (sweepTransaction != null) {
    transactions.push(sweepTransaction);
  }

  if (transactions.length === 0) {
    throw new Error('No claimable transparent funds or VerusIDs were found on this spendable key.');
  }

  return transactions;
};
