import {EVALS} from 'verus-typescript-primitives';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {assertRootSystem} from '../../../utils/genericRequest';

import {
  getRootRpc,
  IdentityDefinition,
  IdentityResult,
  satsToCoins,
  unwrapRpc,
} from './daemonHelpers';
import {
  addBalanceMap,
  AddressUtxo,
  getCurrencyDisplay,
  getIdentityFeeUtxos,
  getIdentityLookupRpc,
  getNativeBalance,
  getSweepClaimFee,
  getUtxoNativeSatoshis,
  giftIdentityControlError,
  hasNonNativeBalance,
  IdentityClaim,
  isPureNativeUtxo,
  isSpendableUtxo,
  isTransferUtxo,
  removeUtxos,
  selectUtxosForAmount,
  shouldCombineIdentityWithSweep,
  SPENDABLE_KEY_CLAIM_FEE_SATS,
  subtractBalanceMap,
  sumUtxoBalances,
  unpackUtxoOutput,
  utxoKey,
  validateLookupBinding,
} from './spendableKeyHelpers';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../utils/constants/dev_options');

// Ported from Verus Mobile's src/utils/spendableKey/spendableKey.js, keeping its function names.

export interface CurrencyClaim {
  currencyId: string;
  name: string;
  satoshis: bigint;
}

interface AddressDelta {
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

// Dry run of the claim's fee choices, so the shown balances are what the claim will deliver.
const getDisplayFeeSats = (
  systemId: string,
  spendableUtxos: AddressUtxo[],
  identities: IdentityClaim[]
): bigint => {
  let availableUtxos = [...spendableUtxos];
  let displayFeeSats = 0n;
  const claimableIdentities = identities.filter(identity => !identity.unsupportedReason);

  for (let i = 0; i < claimableIdentities.length; i++) {
    const identity = claimableIdentities[i];
    const feeUtxos = selectUtxosForAmount(
      availableUtxos.filter(isPureNativeUtxo(systemId)),
      SPENDABLE_KEY_CLAIM_FEE_SATS,
      utxo => getUtxoNativeSatoshis(systemId, utxo)
    );
    const isLastIdentity = i === claimableIdentities.length - 1;

    if (shouldCombineIdentityWithSweep(systemId, availableUtxos, identity, isLastIdentity)) {
      displayFeeSats += getSweepClaimFee(hasNonNativeBalance(systemId, availableUtxos), true);
      availableUtxos = [];
      continue;
    }

    if (feeUtxos == null) {
      if (getIdentityFeeUtxos(systemId, identity, SPENDABLE_KEY_CLAIM_FEE_SATS) != null) {
        displayFeeSats += SPENDABLE_KEY_CLAIM_FEE_SATS;

        if (!hasNonNativeBalance(systemId, availableUtxos)) availableUtxos = [];
      }

      continue;
    }

    displayFeeSats += SPENDABLE_KEY_CLAIM_FEE_SATS;
    availableUtxos = removeUtxos(availableUtxos, feeUtxos);
  }

  if (availableUtxos.length > 0 && getNativeBalance(systemId, availableUtxos) > 0n) {
    displayFeeSats += getSweepClaimFee(hasNonNativeBalance(systemId, availableUtxos));
  }

  return displayFeeSats;
};

const getIdentityFromResult = (result: IdentityResult): IdentityDefinition =>
  result.identity ?? result;

const getIdentityDisplayName = (
  result: IdentityResult,
  identity: IdentityDefinition,
  systemId: string
): string | undefined => {
  if (result.fullyqualifiedname || result.friendlyname) {
    return result.fullyqualifiedname || result.friendlyname;
  }

  if (identity.fullyqualifiedname || identity.friendlyname) {
    return identity.fullyqualifiedname || identity.friendlyname;
  }

  if (identity.name && (identity.parent == null || identity.parent === systemId)) {
    return `${identity.name}@`;
  }

  return undefined;
};

const normalizeIdentityResults = (result?: IdentityResult | IdentityResult[] | null) => {
  if (result == null) return [];

  return (Array.isArray(result) ? result : [result])
    .filter(identityResult => identityResult != null)
    .map(identityResult => ({
      ...identityResult,
      txid: identityResult.txout?.txid || identityResult.txid,
      vout:
        identityResult.txout?.voutnum == null ? identityResult.vout : identityResult.txout.voutnum,
    }));
};

const enrichIdentityResult = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  identityResult: IdentityResult
): Promise<IdentityResult> => {
  const identity = getIdentityFromResult(identityResult);
  const identityAddress = identity?.identityaddress;

  if (!identity || !identityAddress) return identityResult;

  try {
    const identityRes = await rpc.getIdentity(identityAddress);
    const directResult = (unwrapRpc(identityRes) ?? {}) as IdentityResult;

    validateLookupBinding(
      systemName,
      identityAddress,
      directResult.identity?.identityaddress,
      directResult.fullyqualifiedname
    );

    return {
      ...directResult,
      ...identityResult,
      blockheight: identityResult.blockheight || directResult.blockheight,
      friendlyname: identityResult.friendlyname || directResult.friendlyname,
      fullyqualifiedname: identityResult.fullyqualifiedname || directResult.fullyqualifiedname,
      status: identityResult.status || directResult.status,
      identity: {...getIdentityFromResult(directResult), ...identity},
      txid: identityResult.txid || directResult.txid,
      vout: identityResult.vout == null ? directResult.vout : identityResult.vout,
    };
  } catch (e) {
    console.warn(e instanceof Error ? e.message : e);
    return identityResult;
  }
};

export interface IdentityAuthorityIssue {
  label: 'Recovery ID' | 'Revocation ID';
  authority: string;
  authorityDisplay: string;
}

const getAuthorityDisplayName = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  authority: string
): Promise<string> => {
  try {
    const result = (unwrapRpc(await rpc.getIdentity(authority)) ?? {}) as IdentityResult;

    validateLookupBinding(
      systemName,
      authority,
      result.identity?.identityaddress,
      result.fullyqualifiedname
    );

    return result.fullyqualifiedname || authority;
  } catch (e) {
    console.warn(e instanceof Error ? e.message : e);
    return authority;
  }
};

// Mobile's getIdentityAuthorityIssues: another identity that can still recover or revoke this
// one after it is claimed. The claim screen names each one in a warning.
export const getIdentityAuthorityIssues = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  claim: IdentityClaim
): Promise<IdentityAuthorityIssue[]> => {
  const identity = getIdentityFromResult(claim.result);
  const authorities: [IdentityAuthorityIssue['label'], string | undefined][] = [
    ['Recovery ID', identity.recoveryauthority],
    ['Revocation ID', identity.revocationauthority],
  ];
  const issues: IdentityAuthorityIssue[] = [];

  for (const [label, authority] of authorities) {
    if (!authority || authority === claim.identityAddress) continue;

    issues.push({
      label,
      authority,
      authorityDisplay: await getAuthorityDisplayName(rpc, systemName, authority),
    });
  }

  return issues;
};

const enrichIdentityResults = (
  rpc: VerusdRpcInterface,
  systemName: string,
  identityResults: IdentityResult[]
): Promise<IdentityResult[]> =>
  Promise.all(identityResults.map(result => enrichIdentityResult(rpc, systemName, result)));

const getClaimableIdentities = (
  identityResults: IdentityResult[],
  claimAddress: string,
  systemId: string
): IdentityClaim[] =>
  identityResults
    .filter(result => (getIdentityFromResult(result).primaryaddresses ?? []).includes(claimAddress))
    .map(result => {
      const identity = getIdentityFromResult(result);
      const primaryAddresses = identity.primaryaddresses ?? [];
      const active = result.status == null || result.status === 'active';
      let unsupportedReason = giftIdentityControlError(identity);

      if (!active) {
        unsupportedReason = 'Identity is not active.';
      } else if (Number(identity.minimumsignatures || 0) !== 1) {
        unsupportedReason = 'Identity requires multiple signatures.';
      } else if (primaryAddresses.length === 0) {
        unsupportedReason = 'Identity has no primary addresses.';
      }

      return {
        identityAddress: identity.identityaddress as string,
        fullyQualifiedName: getIdentityDisplayName(result, identity, systemId),
        result,
        unsupportedReason,
        utxos: [],
      };
    });

const getClaimableIdentitiesFromUtxos = async (
  rpc: VerusdRpcInterface,
  systemId: string,
  systemName: string,
  utxos: AddressUtxo[],
  claimAddress: string
): Promise<IdentityClaim[]> => {
  const identityResults: IdentityResult[] = [];

  for (const utxo of utxos) {
    try {
      const output = unpackUtxoOutput(systemId, utxo, true);

      for (const entry of [output.master, ...(output.params || [])]) {
        if (
          entry?.eval === EVALS.EVAL_IDENTITY_PRIMARY &&
          typeof entry.data?.toJson === 'function'
        ) {
          identityResults.push({
            status: 'active',
            txid: utxo.txid,
            vout: utxo.outputIndex,
            blockheight: utxo.height,
            fullyqualifiedname: utxo.fullyqualifiedname || utxo.friendlyname,
            identity: entry.data.toJson(),
          });
        }
      }
    } catch (e) {
      console.warn(e instanceof Error ? e.message : e);
    }
  }

  return getClaimableIdentities(
    await enrichIdentityResults(rpc, systemName, identityResults),
    claimAddress,
    systemId
  );
};

const mergeIdentityClaims = (...identityLists: IdentityClaim[][]): IdentityClaim[] => {
  const byAddress = new Map<string, IdentityClaim>();

  for (const identityList of identityLists) {
    for (const identity of identityList) {
      if (!identity.identityAddress) continue;

      const previous = byAddress.get(identity.identityAddress);

      byAddress.set(identity.identityAddress, {
        ...previous,
        ...identity,
        result: {...previous?.result, ...identity.result},
      });
    }
  }

  return Array.from(byAddress.values());
};

// getidentitieswithaddress needs -idindex=1, which Desktop doesn't start the daemon with, so only
// this lookup falls back to the public API. It only learns the card's address.
const getIdentitiesWithPrimaryAddress = async (
  rpc: VerusdRpcInterface,
  identityLookupRpc: VerusdRpcInterface,
  address: string
): Promise<IdentityResult[]> => {
  const query = {address, unspent: true};
  let res = await rpc.getIdentitiesWithAddress(query);

  if (res.error?.message.includes('-idindex')) {
    res = await identityLookupRpc.getIdentitiesWithAddress(query);
  }

  return normalizeIdentityResults(unwrapRpc(res));
};

const getIdentityTransferUtxos = async (
  rpc: VerusdRpcInterface,
  systemId: string,
  identityAddress: string,
  knownUtxos: AddressUtxo[]
): Promise<AddressUtxo[]> => {
  const res = await rpc.getAddressUtxos({addresses: [identityAddress], friendlynames: true});
  const knownUtxoKeys = new Set(knownUtxos.map(utxoKey));

  return ((unwrapRpc(res) ?? []) as AddressUtxo[]).filter(
    utxo => !knownUtxoKeys.has(utxoKey(utxo)) && isTransferUtxo(systemId, utxo)
  );
};

export const discoverSpendableKeyClaims = async (
  rpc: VerusdRpcInterface,
  systemId: string,
  systemName: string,
  claimAddress: string,
  identityLookupRpc: VerusdRpcInterface = rpc,
  subtractDisplayFees = true,
  expectedIdentities: string[] = []
): Promise<{
  utxos: AddressUtxo[];
  currencies: CurrencyClaim[];
  identities: IdentityClaim[];
  identityLookupError: string | null;
}> => {
  const utxosRes = await rpc.getAddressUtxos({addresses: [claimAddress], friendlynames: true});
  const observedUtxos = (unwrapRpc(utxosRes) ?? []) as AddressUtxo[];
  const spendableUtxos = observedUtxos.filter(utxo => isSpendableUtxo(systemId, utxo));
  const identitiesFromUtxos = await getClaimableIdentitiesFromUtxos(
    rpc,
    systemId,
    systemName,
    observedUtxos,
    claimAddress
  );
  let identitiesFromRpc: IdentityClaim[] = [];
  let identityLookupError: string | null = null;

  try {
    identitiesFromRpc = getClaimableIdentities(
      await enrichIdentityResults(
        rpc,
        systemName,
        await getIdentitiesWithPrimaryAddress(rpc, identityLookupRpc, claimAddress)
      ),
      claimAddress,
      systemId
    );
  } catch (e) {
    identityLookupError = e instanceof Error ? e.message : String(e);
    console.warn(identityLookupError);
  }

  const identitiesFromExpected: IdentityClaim[] = [];

  for (const identityAddress of expectedIdentities) {
    try {
      const result = unwrapRpc(await rpc.getIdentity(identityAddress)) as IdentityResult;

      identitiesFromExpected.push(...getClaimableIdentities([result], claimAddress, systemId));
    } catch (e) {
      console.warn(e instanceof Error ? e.message : e);
    }
  }

  const identities = await Promise.all(
    mergeIdentityClaims(identitiesFromUtxos, identitiesFromRpc, identitiesFromExpected).map(
      async identity => ({
        ...identity,
        utxos: await getIdentityTransferUtxos(
          rpc,
          systemId,
          identity.identityAddress,
          spendableUtxos
        ),
      })
    )
  );
  const balanceMap = sumUtxoBalances(systemId, spendableUtxos);

  for (const identity of identities) {
    addBalanceMap(balanceMap, sumUtxoBalances(systemId, identity.utxos));
  }

  if (subtractDisplayFees) {
    subtractBalanceMap(
      balanceMap,
      systemId,
      getDisplayFeeSats(systemId, spendableUtxos, identities)
    );
  }

  const currencies: CurrencyClaim[] = [];

  for (const [currencyId, satoshis] of balanceMap.entries()) {
    if (satoshis <= 0n) continue;

    currencies.push({
      currencyId,
      satoshis,
      name: await getCurrencyDisplay(rpc, systemName, currencyId),
    });
  }

  return {utxos: spendableUtxos, currencies, identities, identityLookupError};
};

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
const discoverGiftCardIdentityRedemptions = async (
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.discover_spendable_key_claims = async (
    chainTicker: string,
    address: string,
    subtractDisplayFees = true,
    expectedIdentities: string[] = []
  ) => {
    assertRootSystem(chainTicker, 'spendable key');

    const rpc = getRootRpc(api);
    const {currencies, identities, identityLookupError} = await discoverSpendableKeyClaims(
      rpc,
      ROOT_SYSTEM_ID,
      ROOT_SYSTEM_NAME,
      address,
      getIdentityLookupRpc(),
      subtractDisplayFees,
      expectedIdentities
    );
    const deltasRes = await rpc.getAddressDeltas({
      addresses: [address],
      friendlynames: true,
      verbosity: 1,
    });
    const deltas = (unwrapRpc(deltasRes) ?? []) as AddressDelta[];
    const mempool = unwrapRpc(await rpc.getAddressMempool({addresses: [address]})) ?? [];
    const identityClaims = await discoverGiftCardIdentityRedemptions(
      rpc,
      address,
      expectedIdentities,
      identities
    );
    // Mobile: a card that once received something and now holds nothing has been redeemed.
    const redeemed =
      currencies.length === 0 &&
      identities.length === 0 &&
      (deltas.length > 0 || identityClaims.length > 0);

    return {
      currencies: currencies.map(({currencyId, name, satoshis}) => ({
        currencyId,
        name,
        amount: satsToCoins(satoshis),
      })),
      identities: await Promise.all(
        identities.map(async identity => ({
          identityAddress: identity.identityAddress,
          fullyQualifiedName: identity.fullyQualifiedName,
          unsupportedReason: identity.unsupportedReason,
          authorityIssues: await getIdentityAuthorityIssues(rpc, ROOT_SYSTEM_NAME, identity),
        }))
      ),
      redeemed,
      claimInfo: redeemed ? getGiftCardClaimInfo(deltas, address, identityClaims) : null,
      identityLookupError,
      hasMempoolTransactions: mempool.length > 0,
    };
  };

  api.setPost(
    '/native/verusid/generic/discover_spendable_key_claims',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {chainTicker, address, subtractDisplayFees, expectedIdentities} = req.body;

      try {
        const result = await api.native.verusid.generic.discover_spendable_key_claims(
          chainTicker,
          address,
          subtractDisplayFees,
          Array.isArray(expectedIdentities) ? expectedIdentities : []
        );

        res.send(
          JSON.stringify({
            msg: 'success',
            result,
          })
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        res.send(
          JSON.stringify({
            msg: 'error',
            result: message,
          })
        );
      }
    }
  );

  return api;
};
