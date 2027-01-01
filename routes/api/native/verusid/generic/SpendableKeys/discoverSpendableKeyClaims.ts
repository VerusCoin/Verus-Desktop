import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {route} from '../../../../utils/consentRoute';
import {assertRootSystem} from '../../../../utils/genericRequest';

import {getRootRpc, IdentityResult, satsToCoins, unwrapRpc} from '../daemonHelpers';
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
  utxoKey,
} from './spendableKeyHelpers';

import {
  enrichIdentityResults,
  getIdentityAuthorityIssues,
  getIdentityDisplayName,
  getIdentityFromResult,
  normalizeIdentityResults,
} from './discoveredIdentities';
import {
  AddressDelta,
  discoverGiftCardIdentityRedemptions,
  getGiftCardClaimInfo,
} from './giftCardRedemptions';

export {getIdentityAuthorityIssues} from './discoveredIdentities';
export type {IdentityAuthorityIssue} from './discoveredIdentities';
export {getGiftCardClaimInfo} from './giftCardRedemptions';
export type {GiftCardClaimInfo} from './giftCardRedemptions';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

// Ported from Verus Mobile's src/utils/spendableKey/spendableKey.js, keeping its function names.

export interface CurrencyClaim {
  currencyId: string;
  name: string;
  satoshis: bigint;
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
let localIdentityIndexMissing = false;

const getIdentitiesWithPrimaryAddress = async (
  rpc: VerusdRpcInterface,
  identityLookupRpc: VerusdRpcInterface,
  address: string
): Promise<IdentityResult[]> => {
  const query = {address, unspent: true};

  if (!localIdentityIndexMissing) {
    const res = await rpc.getIdentitiesWithAddress(query);
    if (!res.error?.message.includes('-idindex')) return normalizeIdentityResults(unwrapRpc(res));
    localIdentityIndexMissing = true;
  }

  return normalizeIdentityResults(
    unwrapRpc(await identityLookupRpc.getIdentitiesWithAddress(query))
  );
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
  expectedIdentities: string[] = [],
  lookupIdentities = true
): Promise<{
  utxos: AddressUtxo[];
  observedUtxos: AddressUtxo[];
  currencies: CurrencyClaim[];
  identities: IdentityClaim[];
  identityLookupError: string | null;
}> => {
  const utxosRes = await rpc.getAddressUtxos({addresses: [claimAddress], friendlynames: true});
  const observedUtxos = (unwrapRpc(utxosRes) ?? []) as AddressUtxo[];
  const spendableUtxos = observedUtxos.filter(utxo => isSpendableUtxo(systemId, utxo));
  let identitiesFromRpc: IdentityClaim[] = [];
  let identityLookupError: string | null = null;

  if (lookupIdentities) {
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
    mergeIdentityClaims(identitiesFromRpc, identitiesFromExpected).map(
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

  return {utxos: spendableUtxos, observedUtxos, currencies, identities, identityLookupError};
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
    const holdsNothing = currencies.length === 0 && identities.length === 0;
    const deltas = holdsNothing
      ? ((unwrapRpc(
          await rpc.getAddressDeltas({addresses: [address], friendlynames: true, verbosity: 1})
        ) ?? []) as AddressDelta[])
      : [];
    const mempool = unwrapRpc(await rpc.getAddressMempool({addresses: [address]})) ?? [];
    const identityClaims = await discoverGiftCardIdentityRedemptions(
      rpc,
      address,
      expectedIdentities,
      identities
    );
    // Mobile: a card that once received something and now holds nothing has been redeemed.
    const redeemed = holdsNothing && (deltas.length > 0 || identityClaims.length > 0);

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

  route(
    api,
    '/native/verusid/generic/discover_spendable_key_claims',
    ({chainTicker, address, subtractDisplayFees, expectedIdentities}) =>
      api.native.verusid.generic.discover_spendable_key_claims(
        chainTicker,
        address,
        subtractDisplayFees,
        Array.isArray(expectedIdentities) ? expectedIdentities : []
      ),
    true
  );

  return api;
};
