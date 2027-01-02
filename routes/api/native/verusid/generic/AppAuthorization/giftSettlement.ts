import {GenericRequest} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {messageOf} from '../../../../utils/consentRoute';
import {updateOf} from '../../identity/identityUpdateHelpers';
import {
  dryRunSendCurrency,
  identityWithPending,
  OperationFailedError,
  satsToCoins,
  waitForOperationTxid,
} from '../daemonHelpers';
import {sendCurrencyFeeSats, UpdatePayment} from '../networkFees';

import {AuthorityChange, storageAuthorities} from './storageAuthorities';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

const REMOVAL_MARGIN_PERCENT = 125n;
const WALLET_FUNDS = 'R*';
const MAX_REMEMBERED_GIFTS = 32;
const FUNDING_CHANGED = 'The app storage funding changed. Review the approval again.';
const FUNDING_FAILED = 'App storage was not funded.';
const FUNDING_UNCONFIRMED =
  'The app storage funds were handed to the wallet but are not confirmed as sent. Check your transactions.';

export interface ClaimedGift {
  identities: string[];
  sats: bigint;
}

export interface StorageFunding extends UpdatePayment {
  rows: Array<{storageID: string; name: string; amount: string}>;
  totalSats: bigint;
}

const claimedGifts = new Map<string, ClaimedGift>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const keyOf = (api: any, request: GenericRequest): string =>
  `${api.currentUser}:${request.getRawDataSha256().toString('hex')}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const rememberClaimedGift = (api: any, request: GenericRequest, gift: ClaimedGift): void => {
  const key = keyOf(api, request);

  claimedGifts.delete(key);
  claimedGifts.set(key, gift);
  for (const oldest of claimedGifts.keys()) {
    if (claimedGifts.size <= MAX_REMEMBERED_GIFTS) break;
    claimedGifts.delete(oldest);
  }
};

export const assertApprovedFunding = (
  approved: unknown,
  funding: StorageFunding | null
): StorageFunding | null => {
  const amountsOf = (rows: Array<{storageID?: unknown; amount?: unknown}>): string =>
    JSON.stringify(rows.map(({storageID, amount}) => [storageID, amount]));

  if (amountsOf(Array.isArray(approved) ? approved : []) !== amountsOf(funding?.rows ?? [])) {
    throw new Error(FUNDING_CHANGED);
  }

  return funding;
};

const splitOf = (totalSats: bigint, storageIDs: string[]): bigint[] => {
  const share = totalSats / BigInt(storageIDs.length);

  return storageIDs.map((_, index) =>
    index === storageIDs.length - 1 ? totalSats - share * BigInt(index) : share
  );
};

const outputsOf = (storageIDs: string[], amounts: bigint[]) =>
  storageIDs.map((address, index) => ({
    currency: ROOT_SYSTEM_ID,
    amount: satsToCoins(amounts[index]),
    address,
  }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const giftSettlement = (api: any) => {
  const {revisionOf, nameOf, authorityControlled} = appAuthorizationChecks(api);
  const {changesOf} = storageAuthorities(api);

  const claimedOf = (request: GenericRequest): ClaimedGift | undefined =>
    claimedGifts.get(keyOf(api, request));

  const spend = (request: GenericRequest): void => {
    const gift = claimedOf(request);
    if (gift != null) claimedGifts.set(keyOf(api, request), {...gift, sats: 0n});
  };

  const settled = async (request: GenericRequest): Promise<boolean> => {
    for (const identityID of claimedOf(request)?.identities ?? []) {
      if ((await revisionOf(identityID)).blockheight < 1) return false;
    }

    return true;
  };

  const ownAuthoritiesOf = async (
    coin: string,
    request: GenericRequest,
    userID: string,
    storageIDs: string[]
  ) => {
    const updates: object[] = [];
    const changes: AuthorityChange[] = [];
    let user: {revocationauthority: string; recoveryauthority: string} | null = null;

    for (const identityID of claimedOf(request)?.identities ?? []) {
      if (storageIDs.includes(identityID)) continue;

      const pending = await identityWithPending(api, coin, identityID);
      const replaced = await changesOf(pending, {revocationID: identityID, recoveryID: identityID});
      if (replaced.length === 0 || !(await authorityControlled(coin, identityID))) continue;

      const own = {revocationauthority: identityID, recoveryauthority: identityID};
      changes.push(...replaced);
      if (identityID === userID) user = own;
      else updates.push(updateOf(pending.identity, own));
    }

    return {updates, changes, user};
  };

  const fundingOf = async (
    request: GenericRequest,
    storageIDs: string[],
    updateFees: Map<string, bigint> | null
  ): Promise<StorageFunding | null> => {
    const giftSats = claimedOf(request)?.sats ?? 0n;
    if (giftSats <= 0n || storageIDs.length === 0 || updateFees == null) return null;

    const updateSats = updateFees.get(ROOT_SYSTEM_ID) ?? 0n;
    const reserveSats = (updateSats * REMOVAL_MARGIN_PERCENT + 99n) / 100n;
    const budgetSats = giftSats - updateSats - reserveSats;
    const least = BigInt(storageIDs.length);
    if (budgetSats < least) return null;

    let feeSats: Map<string, bigint>;
    try {
      feeSats = sendCurrencyFeeSats(
        (await dryRunSendCurrency(
          api,
          WALLET_FUNDS,
          outputsOf(storageIDs, splitOf(budgetSats, storageIDs))
        )) as {feeamount?: number}
      );
    } catch (e) {
      api.log(`app storage is not funded from the gift: ${messageOf(e)}`, 'appAuthorization');
      return null;
    }

    const totalSats = budgetSats - (feeSats.get(ROOT_SYSTEM_ID) ?? 0n);
    if (totalSats < least) return null;

    const amounts = splitOf(totalSats, storageIDs);
    const outputs = outputsOf(storageIDs, amounts);
    const rows = [];
    for (const [index, storageID] of storageIDs.entries()) {
      rows.push({
        storageID,
        name: await nameOf(storageID),
        amount: `${satsToCoins(amounts[index])} ${ROOT_SYSTEM_NAME}`,
      });
    }

    return {
      feeSats,
      rows,
      totalSats,
      send: async () => {
        let handed = false;

        try {
          const opid = await api.native.sendcurrency(ROOT_SYSTEM_NAME, WALLET_FUNDS, outputs);
          handed = true;
          await waitForOperationTxid(api, opid);
        } catch (e) {
          const nothingSent = !handed || e instanceof OperationFailedError;
          if (!nothingSent) spend(request);
          throw new Error(nothingSent ? `${FUNDING_FAILED} ${messageOf(e)}` : FUNDING_UNCONFIRMED);
        }
        spend(request);
      },
    };
  };

  return {settled, ownAuthoritiesOf, fundingOf};
};
