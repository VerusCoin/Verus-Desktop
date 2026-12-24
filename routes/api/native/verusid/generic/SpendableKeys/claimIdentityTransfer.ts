import {networks, Transaction} from '@bitgo/utxo-lib';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';
import {VerusIdInterface} from 'verusid-ts-client';

import {IdentityResult, unwrapRpc} from '../daemonHelpers';
import {
  AddressUtxo,
  assertGiftIdentitySupported,
  IdentityClaim,
  utxoKey,
} from './spendableKeyHelpers';

import {toCurrencyTransferOutputs} from './claimOutputs';
import {decompile, Identity, OPS, OptCCParams} from './claimPrimitives';
import {ClaimIdentity, ClaimIdentityTarget, VerusIdUtxos} from './claimTypes';

export const getIdentityUtxosUsed = (identity: IdentityClaim, usedUtxos: AddressUtxo[]): AddressUtxo[] => {
  const identityUtxoKeys = new Set(identity.utxos.map(utxoKey));

  return usedUtxos.filter(utxo => identityUtxoKeys.has(utxoKey(utxo)));
};

const extractIdOutputFromTx = (rawIdTx: string, vout: number | null = null): ClaimIdentity => {
  const identityTransaction = Transaction.fromHex(rawIdTx, networks.verus);

  for (let i = vout != null ? vout : 0; i < identityTransaction.outs.length; i++) {
    if (vout != null && i > vout) break;

    const output = identityTransaction.outs[i];
    const decomp = decompile(Buffer.from(output.script));

    if (decomp.length !== 4) continue;
    if (decomp[1] !== OPS.OP_CHECKCRYPTOCONDITION) continue;
    if (decomp[3] !== OPS.OP_DROP) continue;

    try {
      const outParams = OptCCParams.fromChunk(Buffer.from(decomp[2] as Buffer));
      const identity = new Identity();

      identity.fromBuffer(outParams.getParamObject());

      return identity;
    } catch {
      continue;
    }
  }

  throw new Error('Could not find identity output in tx');
};

// Reads the identity from the transaction that holds it instead of trusting the RPC's JSON.
export const getUpdatableIdentity = async (
  rpc: VerusdRpcInterface,
  identityResult: IdentityResult
): Promise<{tx: string; identity: ClaimIdentity}> => {
  const rawIdTxRes = await rpc.getRawTransaction(identityResult.txid as string, 0);
  const rawIdTx = unwrapRpc(rawIdTxRes) as string;
  const identity = extractIdOutputFromTx(rawIdTx, identityResult.vout);

  if (identityResult.identity?.identityaddress !== identity.getIdentityAddress()) {
    throw new Error('Identity from rawtx does not match intended identity');
  }

  return {tx: rawIdTx, identity};
};

export const createUpdateIdentityTxWithUtxos = ({
  verusId,
  identity,
  changeAaddr,
  rawIdTx,
  idHeight,
  utxos,
  maxFee,
  isTestnet,
}: {
  verusId: VerusIdInterface;
  identity: ClaimIdentity;
  changeAaddr: string;
  rawIdTx: string;
  idHeight: number;
  utxos: AddressUtxo[];
  maxFee: number;
  isTestnet: boolean;
}) =>
  verusId.createUpdateIdentityTransaction(
    identity,
    changeAaddr,
    rawIdTx,
    idHeight,
    utxos as unknown as VerusIdUtxos,
    undefined,
    maxFee,
    undefined,
    undefined,
    undefined,
    true,
    isTestnet
  );

export const createUpdateIdentityWithCurrencyTransferTx = ({
  verusId,
  systemId,
  identity,
  changeAaddr,
  rawIdTx,
  idHeight,
  currencyTransferOutputs,
  utxos,
  maxFee,
  expectedIdentityPrimaryAddress,
  isTestnet,
}: {
  verusId: VerusIdInterface;
  systemId: string;
  identity: ClaimIdentity;
  changeAaddr: string;
  rawIdTx: string;
  idHeight: number;
  currencyTransferOutputs: ReturnType<typeof toCurrencyTransferOutputs>;
  utxos: AddressUtxo[];
  maxFee: number;
  expectedIdentityPrimaryAddress: string;
  isTestnet: boolean;
}) =>
  verusId.createUpdateIdentityWithCurrencyTransferTransaction(
    identity,
    changeAaddr,
    rawIdTx,
    idHeight,
    currencyTransferOutputs,
    utxos as unknown as VerusIdUtxos,
    {
      chainIAddr: systemId,
      maxFee,
      parseVdxfObjects: true,
      isTestnet,
      expectedIdentityPrimaryAddress,
    }
  );

export const applyClaimedIdentityAddresses = ({
  identity,
  destinationAddress,
  privateAddress,
  removePrivateAddress,
}: ClaimIdentityTarget & {identity: ClaimIdentity}): void => {
  assertGiftIdentitySupported(identity);
  identity.setPrimaryAddresses([destinationAddress]);

  if (privateAddress) {
    identity.setPrivateAddress(privateAddress);
  } else if (removePrivateAddress) {
    identity.privateAddresses = [];
  }
};

// Replacing the primary key gives the wallet exclusive control only if the identity is its own
// recovery and revocation authority. Otherwise someone else can still take the identity back.
export const controlsClaimedIdentity = (identity: ClaimIdentity, address: string): boolean =>
  identity.recoveryAuthority.toAddress() === address &&
  identity.revocationAuthority.toAddress() === address;
