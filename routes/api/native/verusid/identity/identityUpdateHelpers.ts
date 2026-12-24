import {IdentityUpdateRequestDetails} from 'verus-typescript-primitives';

import {assertApprovedFee, identityUpdatesFees} from '../generic/networkFees';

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

export const sendIdentityUpdates = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  updates: object[],
  approvedNetworkFee: unknown,
  action: string
): Promise<string | null> => {
  const {summary, offers} = await identityUpdatesFees(api, coin, updates);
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
  }

  return txid;
};
