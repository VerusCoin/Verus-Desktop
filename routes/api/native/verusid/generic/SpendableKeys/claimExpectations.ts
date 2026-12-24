import {satsToCoins} from '../daemonHelpers';
import {CurrencyClaim} from './discoverSpendableKeyClaims';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

// Mobile always claims to the profile's own addresses, so the chosen ones must be in this wallet.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const assertWalletAddress = async (api: any, address: string): Promise<void> => {
  const result = await api.native.validate_address(ROOT_SYSTEM_NAME, address);

  if (!result?.isvalid || !result?.ismine) {
    throw new Error(`${address} is not an address in this wallet.`);
  }
};

// What the consent window showed for the card, and the approval prompt displayed.
export interface ExpectedCurrency {
  currencyId: string;
  name: string;
  amount: string;
}

// The approval prompt shows expectedCurrencies, so the claim only goes ahead if the card holds
// exactly that now, same currencies, names and amounts, worked out the same way as discovery.
export const assertExpectedCurrencies = (
  currencies: CurrencyClaim[],
  expectedCurrencies: ExpectedCurrency[]
): void => {
  const describe = (list: ExpectedCurrency[]) =>
    JSON.stringify(
      list
        .map(({currencyId, name, amount}) => [currencyId, name, amount])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    );
  const found = currencies.map(({currencyId, name, satoshis}) => ({
    currencyId,
    name,
    amount: satsToCoins(satoshis),
  }));

  if (
    !Array.isArray(expectedCurrencies) ||
    expectedCurrencies.some(
      currency =>
        currency == null ||
        typeof currency.currencyId !== 'string' ||
        typeof currency.name !== 'string' ||
        typeof currency.amount !== 'string'
    )
  ) {
    throw new Error('The amounts to claim are missing.');
  }

  if (describe(found) !== describe(expectedCurrencies)) {
    throw new Error(
      'The gift card balance changed after it was shown. Open the request again to see it.'
    );
  }
};

export const assertExpectedIdentities = (
  identities: {identityAddress: string}[],
  expectedIdentities: unknown
): void => {
  if (
    !Array.isArray(expectedIdentities) ||
    expectedIdentities.some(identity => typeof identity !== 'string')
  ) {
    throw new Error('The VerusIDs to claim are missing.');
  }

  const describe = (list: string[]) => JSON.stringify([...new Set(list)].sort());

  if (describe(identities.map(identity => identity.identityAddress)) !== describe(expectedIdentities)) {
    throw new Error(
      'The VerusIDs on the gift card changed after they were shown. Open the request again to see them.'
    );
  }
};
