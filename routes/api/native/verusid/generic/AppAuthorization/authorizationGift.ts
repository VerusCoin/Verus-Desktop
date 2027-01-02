import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {getIdentityFromResult} from '../SpendableKeys/discoveredIdentities';
import {AddressUtxo, IdentityClaim, utxoKey} from '../SpendableKeys/spendableKeyHelpers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../../utils/constants/dev_options');

const GIFT_INCOMPLETE =
  'The complete gift could not be checked. Retry when all supported identity networks are available.';
const GIFT_UNSAFE =
  'One or more gifted identities cannot be transferred safely. No claim has been submitted.';
const GIFT_NATIVE_ONLY =
  'App authorization supports gifts on one network with native funds only. Request a compatible gift.';
const GIFT_FUNDING =
  'App authorization requires native gift funding outputs and no separate identity balances. Request a compatible gift.';
const GIFT_UNAVAILABLE =
  'App authorization cannot leave unavailable gift funds behind. Wait until every gift funding output is spendable.';
const GIFT_PRIVATE =
  'Set up this profile’s private wallet before claiming identities. The donor’s seed cannot become your permanent wallet.';
const GIFT_OWNERSHIP = 'Gift ownership must move to a wallet key unknown to the donor.';
const GIFT_AUTHORITY =
  'A gifted identity can be revoked or recovered by an identity that is neither in the gift nor in this wallet. No claim has been submitted.';

export interface GiftContents {
  utxos: AddressUtxo[];
  observedUtxos: AddressUtxo[];
  identities: IdentityClaim[];
  identityLookupError: string | null;
}

const holdsOtherCurrency = (utxo: AddressUtxo): boolean =>
  Object.entries(utxo.currencyvalues ?? {}).some(
    ([currency, amount]) => currency !== ROOT_SYSTEM_ID && Number(amount) !== 0
  );

const holdsValue = (utxo: AddressUtxo): boolean =>
  Number(utxo.satoshis || 0) !== 0 ||
  Object.values(utxo.currencyvalues ?? {}).some(amount => Number(amount) !== 0);

const assertGiftContents = ({
  utxos,
  observedUtxos,
  identities,
  identityLookupError,
}: GiftContents): void => {
  if (identityLookupError != null) throw new Error(GIFT_INCOMPLETE);
  if (identities.some(identity => identity.unsupportedReason != null)) {
    throw new Error(GIFT_UNSAFE);
  }
  if (
    utxos.some(holdsOtherCurrency) ||
    identities.some(identity => identity.utxos.some(holdsOtherCurrency))
  ) {
    throw new Error(GIFT_NATIVE_ONLY);
  }
  if (
    utxos.length === 0 ||
    utxos.some(utxo => !Number.isSafeInteger(utxo.satoshis) || utxo.satoshis <= 0) ||
    identities.some(identity => identity.utxos.length > 0)
  ) {
    throw new Error(GIFT_FUNDING);
  }

  const funding = new Set(utxos.map(utxoKey));
  if (observedUtxos.some(utxo => holdsValue(utxo) && !funding.has(utxoKey(utxo)))) {
    throw new Error(GIFT_UNAVAILABLE);
  }
};

export const claimOrderOf = (identities: IdentityClaim[]): IdentityClaim[] => {
  const gifted = new Map(identities.map(identity => [identity.identityAddress, identity]));
  const ordered: IdentityClaim[] = [];
  const visited = new Set<string>();

  const place = (identity: IdentityClaim): void => {
    if (visited.has(identity.identityAddress)) return;
    visited.add(identity.identityAddress);

    const {revocationauthority, recoveryauthority} = getIdentityFromResult(identity.result);
    for (const authorityID of [revocationauthority, recoveryauthority]) {
      const authority = authorityID == null ? undefined : gifted.get(authorityID);
      if (authority != null) place(authority);
    }
    ordered.push(identity);
  };

  identities.forEach(place);

  return ordered;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const authorizationGift = (api: any) => {
  const {authorityControlled} = appAuthorizationChecks(api);

  const walletControls = async (coin: string, identityID: string): Promise<boolean> => {
    try {
      return await authorityControlled(coin, identityID);
    } catch {
      return false;
    }
  };

  const assertAuthorityClosure = async (
    coin: string,
    identities: IdentityClaim[]
  ): Promise<void> => {
    const donated = new Set(identities.map(identity => identity.identityAddress));
    const checked = new Set<string>();

    for (const identity of identities) {
      const {revocationauthority, recoveryauthority} = getIdentityFromResult(identity.result);

      for (const authorityID of [revocationauthority, recoveryauthority]) {
        if (authorityID == null || donated.has(authorityID) || checked.has(authorityID)) continue;
        if (!(await walletControls(coin, authorityID))) throw new Error(GIFT_AUTHORITY);
        checked.add(authorityID);
      }
    }
  };

  const assertUsable = async (
    coin: string,
    claimAddress: string,
    contents: GiftContents,
    privateAddress: string | null | undefined
  ): Promise<void> => {
    assertGiftContents(contents);
    if (contents.identities.length > 0 && !privateAddress) throw new Error(GIFT_PRIVATE);

    const owned = await api.native.validate_address(coin, claimAddress);
    if (owned?.ismine) throw new Error(GIFT_OWNERSHIP);

    await assertAuthorityClosure(coin, contents.identities);
  };

  return {assertUsable};
};
