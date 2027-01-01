import {Identity, IdentityScript} from 'verus-typescript-primitives';

import {getCurrencyValueSats, satsToCoins} from './daemonHelpers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../utils/constants/dev_options');

export const STANDARD_FEE_SATS = 10000n;
const CONTENT_BYTES_PER_FEE = 128;
const LARGE_OUTPUT_BYTES = 1666;
const FEE_SET_BY_DAEMON = 'Set by the daemon when sent';

export interface NetworkFee {
  currency: string;
  name: string;
  amount: string;
}

export interface NetworkFeeSummary {
  fees: NetworkFee[] | null;
  label: string;
}

export interface UpdatePayment {
  feeSats: Map<string, bigint>;
  send(): Promise<unknown>;
}

export const addFeeSats = (
  totals: Map<string, bigint>,
  fees: Record<string, string | number | bigint> | undefined
): void => {
  for (const [currency, value] of Object.entries(fees ?? {})) {
    const sats = BigInt(value);
    if (sats < 0n) throw new Error('A network fee cannot be negative.');
    totals.set(currency, (totals.get(currency) ?? 0n) + sats);
  }
};

export const summarizeNetworkFees = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  feeSats: Map<string, bigint> | null
): Promise<NetworkFeeSummary> => {
  if (feeSats == null) return {fees: null, label: FEE_SET_BY_DAEMON};

  const fees: NetworkFee[] = [];

  for (const [currency, sats] of Array.from(feeSats.entries())) {
    if (sats === 0n) continue;

    const name =
      currency === ROOT_SYSTEM_ID
        ? ROOT_SYSTEM_NAME
        : (await api.native.get_currency_definition(coin, currency)).fullyqualifiedname ?? currency;

    fees.push({currency, name, amount: satsToCoins(sats)});
  }

  const label =
    fees.length === 0 ? `0 ${ROOT_SYSTEM_NAME}` : fees.map(fee => `${fee.amount} ${fee.name}`).join(', ');

  return {fees, label};
};

export const sendCurrencyFeeSats = (template: {feeamount?: number | string}): Map<string, bigint> =>
  new Map([[ROOT_SYSTEM_ID, getCurrencyValueSats(template?.feeamount ?? 0)]]);

export const identityUpdateFeeSats = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  jsonidentity: object
): Promise<Map<string, bigint> | null> => {
  const unfundedTxHex = await api.native.update_identity(
    coin,
    jsonidentity,
    true,
    false,
    undefined,
    undefined,
    {redactLogs: true}
  );
  const transaction = await api.native.callDaemon(coin, 'decoderawtransaction', [unfundedTxHex], {
    redactLogs: true,
  });

  if (!Array.isArray(transaction?.vout) || transaction.vout.length !== 1) return null;

  const script = Buffer.from(transaction.vout[0].scriptPubKey.hex, 'hex');
  const identityScript = new IdentityScript();
  identityScript.fromBuffer(script, 0, script.length);
  const identity = identityScript.getIdentity();

  const withoutContent = new Identity();
  withoutContent.fromBuffer(identity.toBuffer());
  withoutContent.clearContentMultiMap();

  const contentBytes = Math.max(0, identity.toBuffer().length - withoutContent.toBuffer().length);
  const feeFactor =
    Math.ceil(contentBytes / CONTENT_BYTES_PER_FEE) +
    identity.contentMap.size +
    Math.max(0, (identity.primaryAddresses ?? []).length - 1) +
    Math.max(0, (identity.privateAddresses ?? []).length - 1);

  if (feeFactor === 0 && script.length > LARGE_OUTPUT_BYTES) return null;

  return new Map([[ROOT_SYSTEM_ID, BigInt(Math.max(feeFactor, 1)) * STANDARD_FEE_SATS]]);
};

export const identityUpdatesFees = async <Payment extends UpdatePayment = UpdatePayment>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  updates: object[],
  paymentOf?: (updateFees: Map<string, bigint> | null) => Promise<Payment | null>
): Promise<{
  summary: NetworkFeeSummary;
  offers: Array<number | undefined>;
  payment: Payment | null;
}> => {
  const totals = new Map<string, bigint>();
  const offers: Array<number | undefined> = [];
  let known = true;

  for (const jsonidentity of updates) {
    const feeSats = await identityUpdateFeeSats(api, coin, jsonidentity);
    const offer =
      feeSats == null
        ? undefined
        : (await summarizeNetworkFees(api, coin, feeSats)).fees?.[0]?.amount;

    known = known && feeSats != null;
    if (feeSats != null) addFeeSats(totals, Object.fromEntries(feeSats));
    offers.push(offer == null ? undefined : Number(offer));
  }

  const payment = paymentOf == null ? null : await paymentOf(known ? totals : null);
  if (payment != null) addFeeSats(totals, Object.fromEntries(payment.feeSats));

  return {summary: await summarizeNetworkFees(api, coin, known ? totals : null), offers, payment};
};

export const walletCanPay = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  {fees}: NetworkFeeSummary,
  paymentSats = 0n
): Promise<boolean> => {
  const info = await api.native.callDaemon(coin, 'getwalletinfo', []);
  const balance = getCurrencyValueSats(info?.balance ?? 0);
  if (fees == null) return balance > paymentSats;

  const native = fees
    .filter(fee => fee.currency === ROOT_SYSTEM_ID)
    .reduce((sum, fee) => sum + getCurrencyValueSats(fee.amount), 0n);

  return balance >= native + paymentSats;
};

export const assertApprovedFee = (approved: unknown, current: unknown, action: string): void => {
  if (approved !== current) throw new Error(`The network fee changed. Review the ${action} again.`);
};
