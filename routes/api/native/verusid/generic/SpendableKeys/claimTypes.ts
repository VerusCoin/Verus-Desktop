import {VerusIdInterface} from 'verusid-ts-client';

import {AddressUtxo, IdentityClaim} from './spendableKeyHelpers';

import {Identity, TransferDestination} from './claimPrimitives';

export type ClaimIdentity = InstanceType<typeof Identity>;

export type ClaimDestination = InstanceType<typeof TransferDestination>;

export type VerusIdUtxos = Parameters<VerusIdInterface['createUpdateIdentityTransaction']>[4];

export interface ClaimSystem {
  systemId: string;
  name: string;
  claimWif: string;
  utxos: AddressUtxo[];
  identities: IdentityClaim[];
}

export interface SweepOutput {
  currency: string;
  satoshis: string;
  address: ClaimDestination;
}

export interface OutputSummary {
  currencyId: string;
  satoshis: string;
  amount: string;
}

export interface ClaimTransaction {
  type: 'identity' | 'sweep';
  systemId: string;
  txHex: string;
  inputs: AddressUtxo[];
  keys?: string[][];
  claimWif?: string;
  identity?: {identityAddress: string; fullyQualifiedName?: string};
  outputs: OutputSummary[];
  includesSweep?: boolean;
  fees: Record<string, string | number>;
}

export interface ClaimResult {
  type: 'identity' | 'sweep';
  txid: string;
  includesSweep: boolean;
  identity: {identityAddress: string; fullyQualifiedName?: string} | null;
  outputs: OutputSummary[];
}

export interface ClaimIdentityTarget {
  destinationAddress: string;
  privateAddress?: string;
  removePrivateAddress: boolean;
  sweepToWallet?: boolean;
}
