import {IdentityUpdateRequestDetails} from 'verus-typescript-primitives';

import {waitForWalletTransaction} from '../generic/daemonHelpers';
import {assertApprovedFee, identityUpdatesFees, UpdatePayment} from '../generic/networkFees';

export const updateDetailOf = (
  identity: {name: string; parent: string},
  changes: object
): IdentityUpdateRequestDetails =>
  IdentityUpdateRequestDetails.fromCLIJson({
    name: identity.name,
    parent: identity.parent,
    ...changes,
  } as Parameters<typeof IdentityUpdateRequestDetails.fromCLIJson>[0]);

export const updateOf = (identity: {name: string; parent: string}, changes: object): object => {
  const detail = updateDetailOf(identity, changes);
  detail.identity.name = detail.identity.name + '@';

  return detail.toCLIJson();
};

export const sendUpdatesWithPayment = async <Payment extends UpdatePayment = UpdatePayment>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  updates: object[],
  approvedNetworkFee: unknown,
  action: string,
  paymentOf?: (updateFees: Map<string, bigint> | null) => Promise<Payment | null>
): Promise<{txid: string | null; payment: Payment | null}> => {
  const {summary, offers, payment} = await identityUpdatesFees(api, coin, updates, paymentOf);
  assertApprovedFee(approvedNetworkFee, summary.label, action);

  let txid: string | null = null;
  for (const [index, jsonidentity] of updates.entries()) {
    txid = await api.native.update_identity(
      coin,
      jsonidentity,
      false,
      false,
      offers[index],
      undefined,
      {redactLogs: true}
    );
    if (index < updates.length - 1 || payment != null) {
      await waitForWalletTransaction(api, coin, txid);
    }
  }

  return {txid, payment};
};

export const sendIdentityUpdates = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  updates: object[],
  approvedNetworkFee: unknown,
  action: string
): Promise<string | null> =>
  (await sendUpdatesWithPayment(api, coin, updates, approvedNetworkFee, action)).txid;
