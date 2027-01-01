import {GenericRequest} from 'verus-typescript-primitives';
import {VerusIdInterface} from 'verusid-ts-client';

import {isRAddress} from '../../../../utils/addresses';
import {consentRoute, withPartialResults} from '../../../../utils/consentRoute';
import {assertIndex} from '../../../../utils/genericRequest';

import {authorizationGift, claimOrderOf} from '../AppAuthorization/authorizationGift';
import {rememberClaimedGift} from '../AppAuthorization/giftSettlement';
import {getRootRpc} from '../daemonHelpers';
import {discoverSpendableKeyClaims} from './discoverSpendableKeyClaims';
import {addFeeSats, assertApprovedFee, summarizeNetworkFees} from '../networkFees';
import {
  getIdentityLookupRpc,
  giftCardOf,
  isAuthorizationGift,
  spendableKeyDetailsOrdinalToMnemonic,
} from './spendableKeyHelpers';

import {broadcastSpendableKeyClaim} from './claimBroadcast';
import {
  assertExpectedCurrencies,
  assertExpectedIdentities,
  assertWalletAddress,
  ExpectedCurrency,
} from './claimExpectations';
import {preflightSpendableKeyClaim} from './claimPreflight';
import {ClaimResult} from './claimTypes';

export {broadcastSpendableKeyClaim} from './claimBroadcast';
export {controlsClaimedIdentity} from './claimIdentityTransfer';
export {preflightSpendableKeyClaim} from './claimPreflight';
export type {ClaimResult} from './claimTypes';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  const {assertUsable} = authorizationGift(api);

  // privateAddress: a z-address sets it on claimed IDs, null removes theirs, undefined keeps it.
  const planSpendableKeyClaim = async (
    request: GenericRequest,
    detailIndex: number,
    password: string | undefined,
    destinationAddress: string,
    privateAddress: string | null | undefined,
    expectedCurrencies: ExpectedCurrency[],
    expectedIdentities: string[]
  ) => {
    if (!isRAddress(destinationAddress)) {
      throw new Error('The destination must be a transparent R-address.');
    }

    await assertWalletAddress(api, destinationAddress);
    if (privateAddress) await assertWalletAddress(api, privateAddress);
    assertIndex(detailIndex, 'request details');

    const forAuthorization = isAuthorizationGift(request, detailIndex);
    const mnemonic = await spendableKeyDetailsOrdinalToMnemonic(
      giftCardOf(request, detailIndex),
      password
    );
    // VRSC and VRSCTEST use the same address versions.
    const keys = api.seedToWif(mnemonic, 'vrsc', true);
    //  scan through the daemon
    const rpc = getRootRpc(api);
    const verusId = new VerusIdInterface(ROOT_SYSTEM_ID, '', undefined, rpc.rpcRequestOverride);
    const contents = await discoverSpendableKeyClaims(
      rpc,
      ROOT_SYSTEM_ID,
      ROOT_SYSTEM_NAME,
      keys.pub,
      forAuthorization ? getIdentityLookupRpc() : rpc,
      true,
      Array.isArray(expectedIdentities) ? expectedIdentities : [],
      forAuthorization
    );
    const {utxos, currencies, identities} = contents;
    if (forAuthorization) await assertUsable(ROOT_SYSTEM_NAME, keys.pub, contents, privateAddress);
    assertExpectedCurrencies(currencies, expectedCurrencies);
    assertExpectedIdentities(identities, expectedIdentities);
    const transactions = await preflightSpendableKeyClaim({
      rpc,
      verusId,
      requestIsTestnet: request.isTestnet(),
      system: {
        systemId: ROOT_SYSTEM_ID,
        name: ROOT_SYSTEM_NAME,
        claimWif: keys.priv,
        utxos,
        identities: forAuthorization ? claimOrderOf(identities) : identities,
      },
      target: {
        destinationAddress,
        privateAddress: privateAddress ?? undefined,
        removePrivateAddress: privateAddress === null,
        sweepToWallet: forAuthorization,
      },
    });
    const feeSats = new Map<string, bigint>();

    for (const transaction of transactions) addFeeSats(feeSats, transaction.fees);

    return {
      rpc,
      verusId,
      transactions,
      networkFee: await summarizeNetworkFees(api, ROOT_SYSTEM_NAME, feeSats),
      gift: forAuthorization
        ? {
            identities: identities.map(identity => identity.identityAddress),
            sats:
              (currencies.find(({currencyId}) => currencyId === ROOT_SYSTEM_ID)?.satoshis ?? 0n) -
              (feeSats.get(ROOT_SYSTEM_ID) ?? 0n),
          }
        : null,
    };
  };

  api.native.verusid.generic.preview_spendable_key_claim = async (
    request: GenericRequest,
    detailIndex: number,
    password: string | undefined,
    destinationAddress: string,
    privateAddress: string | null | undefined,
    expectedCurrencies: ExpectedCurrency[],
    expectedIdentities: string[]
  ) =>
    (
      await planSpendableKeyClaim(
        request,
        detailIndex,
        password,
        destinationAddress,
        privateAddress,
        expectedCurrencies,
        expectedIdentities
      )
    ).networkFee;

  api.native.verusid.generic.claim_spendable_key = async (
    request: GenericRequest,
    detailIndex: number,
    password: string | undefined,
    destinationAddress: string,
    privateAddress: string | null | undefined,
    expectedCurrencies: ExpectedCurrency[],
    expectedIdentities: string[],
    approvedNetworkFee: unknown
  ): Promise<{results: ClaimResult[]}> => {
    const {rpc, verusId, transactions, networkFee, gift} = await planSpendableKeyClaim(
      request,
      detailIndex,
      password,
      destinationAddress,
      privateAddress,
      expectedCurrencies,
      expectedIdentities
    );

    assertApprovedFee(approvedNetworkFee, networkFee.label, 'claim');

    const results = await broadcastSpendableKeyClaim({rpc, verusId, transactions});
    if (gift != null) rememberClaimedGift(api, request, gift);

    return {results};
  };

  consentRoute(
    api,
    '/native/verusid/generic/preview_spendable_key_claim',
    {subject: 'spendable key'},
    ({
      request,
      detailIndex,
      password,
      destinationAddress,
      privateAddress,
      expectedCurrencies,
      expectedIdentities,
    }) =>
      api.native.verusid.generic.preview_spendable_key_claim(
        api.genericRequestUi.keptRequestOf(request),
        detailIndex,
        password,
        destinationAddress,
        privateAddress,
        expectedCurrencies,
        expectedIdentities
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/claim_spendable_key',
    {subject: 'spendable key'},
    ({
      request,
      detailIndex,
      password,
      destinationAddress,
      privateAddress,
      expectedCurrencies,
      expectedIdentities,
      networkFee,
    }) =>
      withPartialResults(() =>
        api.native.verusid.generic.claim_spendable_key(
          api.genericRequestUi.keptRequestOf(request),
          detailIndex,
          password,
          destinationAddress,
          privateAddress,
          expectedCurrencies,
          expectedIdentities,
          networkFee
        )
      )
  );

  return api;
};
