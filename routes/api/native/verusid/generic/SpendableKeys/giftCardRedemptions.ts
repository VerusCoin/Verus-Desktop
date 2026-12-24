import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {IdentityResult, unwrapRpc} from '../daemonHelpers';
import {IdentityClaim} from './spendableKeyHelpers';

import {getIdentityFromResult} from './discoveredIdentities';

export interface AddressDelta {
  satoshis: number;
  txid: string;
  index: number;
  blockindex: number;
  height: number;
  spending?: boolean;
  blocktime?: number;
  currencyvalues?: Record<string, number>;
  sent?: {outputs: Array<{addresses: string | string[]}>};
}

export interface GiftCardClaimInfo {
  txid: string;
  height: number;
  claimedAt: number | null;
  claimedByAddresses: string[];
  identities: string[];
}

const getDeltaTime = (delta: AddressDelta): number | null =>
  delta.blocktime ? delta.blocktime * 1000 : null;

const isClaimDelta = (delta: AddressDelta): boolean =>
  delta.satoshis < 0 || Object.values(delta.currencyvalues ?? {}).some(value => Number(value) < 0);

const compareClaimDeltas = (a: AddressDelta, b: AddressDelta): number =>
  (getDeltaTime(a) ?? 0) - (getDeltaTime(b) ?? 0) ||
  a.height - b.height ||
  a.blockindex - b.blockindex ||
  a.index - b.index;

const getClaimedByAddresses = (delta: AddressDelta, claimAddress: string): string[] => [
  ...new Set(
    (delta.sent?.outputs ?? [])
      .flatMap(output => (Array.isArray(output.addresses) ? output.addresses : [output.addresses]))
      .filter(address => address && address !== claimAddress)
  ),
];

const getBlockClaimTime = async (
  rpc: VerusdRpcInterface,
  height?: number
): Promise<number | null> => {
  if (!height) return null;

  const blockRes = await rpc.getBlock(String(height));

  if (blockRes.error || typeof blockRes.result === 'string') return null;

  return blockRes.result.time ? blockRes.result.time * 1000 : null;
};

// Mobile's discoverGiftCardIdentityRedemptions: an ID that was on the card and now has other
// primary addresses was claimed. A VerusID moving leaves nothing at the card's address.
export const discoverGiftCardIdentityRedemptions = async (
  rpc: VerusdRpcInterface,
  claimAddress: string,
  expectedIdentities: string[],
  identities: IdentityClaim[]
): Promise<GiftCardClaimInfo[]> => {
  const redemptions: GiftCardClaimInfo[] = [];

  for (const identityAddress of expectedIdentities) {
    if (identities.some(identity => identity.identityAddress === identityAddress)) continue;

    try {
      const result = unwrapRpc(await rpc.getIdentity(identityAddress)) as IdentityResult;
      const claimedByAddresses = (getIdentityFromResult(result).primaryaddresses ?? []).filter(
        address => address !== claimAddress
      );

      if (claimedByAddresses.length === 0) continue;

      redemptions.push({
        txid: result.txid ?? '',
        height: Number(result.blockheight ?? 0),
        claimedAt: await getBlockClaimTime(rpc, result.blockheight),
        claimedByAddresses,
        identities: [identityAddress],
      });
    } catch (e) {
      console.warn(e instanceof Error ? e.message : e);
    }
  }

  return redemptions;
};

// Mobile's getGiftCardClaimInfo: the latest claim and everyone who claimed. A claim's outputs also
// list the moved IDs themselves, so those are left out.
export const getGiftCardClaimInfo = (
  deltas: AddressDelta[],
  claimAddress: string,
  identityClaims: GiftCardClaimInfo[] = []
): GiftCardClaimInfo | null => {
  const claimDelta = deltas.filter(isClaimDelta).sort(compareClaimDeltas).pop();
  const claims = [...identityClaims];

  if (claimDelta != null) {
    claims.push({
      txid: claimDelta.txid,
      height: claimDelta.height,
      claimedAt: getDeltaTime(claimDelta),
      claimedByAddresses: getClaimedByAddresses(claimDelta, claimAddress),
      identities: [],
    });
  }

  if (claims.length === 0) return null;

  const identities = claims.flatMap(claim => claim.identities);
  const latest = claims.reduce((a, b) =>
    (b.claimedAt ?? 0) > (a.claimedAt ?? 0) ||
    ((b.claimedAt ?? 0) === (a.claimedAt ?? 0) && b.height > a.height)
      ? b
      : a
  );

  return {
    ...latest,
    claimedByAddresses: [...new Set(claims.flatMap(claim => claim.claimedByAddresses))].filter(
      address => !identities.includes(address)
    ),
    identities,
  };
};
