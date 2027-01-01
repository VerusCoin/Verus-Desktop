import {RpcRequestResult, VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {SATOSHIS} from '../../../utils/constants/math';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../utils/constants/dev_options');

// Shared by the gift card and VerusPay invoice routes, which all use Desktop's own daemon.

export const SATS = BigInt(SATOSHIS);
const OPERATION_POLL_MS = 500;
const OPERATION_POLL_LIMIT = 240;
const WALLET_POLL_MS = 250;
const WALLET_POLL_LIMIT = 40;

export interface IdentityDefinition {
  identityaddress?: string;
  primaryaddresses?: string[];
  minimumsignatures?: number;
  recoveryauthority?: string;
  revocationauthority?: string;
  flags?: number;
  name?: string;
  parent?: string;
  fullyqualifiedname?: string;
  friendlyname?: string;
}

export interface IdentityResult extends IdentityDefinition {
  identity?: IdentityDefinition;
  status?: string;
  blockheight?: number;
  txid?: string;
  vout?: number;
  txout?: {txid: string; voutnum: number};
}

export const getCurrencyValueSats = (value: number | string): bigint =>
  BigInt(Number(value).toFixed(8).replace('.', ''));

export const satsToCoins = (sats: bigint): string =>
  `${sats / SATS}.${(sats % SATS).toString().padStart(8, '0')}`.replace(/\.?0+$/, '');

// The root chain's daemon through callDaemon, like Desktop's other native routes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const getRootRpc = (api: any): VerusdRpcInterface =>
  api.native.getRpcInterface(ROOT_SYSTEM_NAME, ROOT_SYSTEM_ID);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const walletIdentities = async <T = any>(api: any, coin: string): Promise<T[]> =>
  (await api.native.callDaemon(coin, 'listidentities', [true, false, false])) ?? [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const identityWithPending = async (api: any, coin: string, identityID: string) => {
  const found = await api.native.callDaemon(coin, 'getidentity', [identityID, -1]);
  if (!found?.identity) throw new Error(`No identity found for ${identityID}.`);

  return found;
};

// getRpcInterface returns callDaemon's errors as results, so they are thrown again here.
export const unwrapRpc = <D>(res: RpcRequestResult<D>): D => {
  if (res.error) throw new Error(res.error.message);

  return res.result;
};

// returntxtemplate checks the outputs the way the daemon will send them, without sending them.
export const dryRunSendCurrency = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  source: string,
  outputs: object[]
): Promise<unknown> =>
  api.native.callDaemon(ROOT_SYSTEM_NAME, 'sendcurrency', [source, outputs, 0, 0, true]);

export const waitForWalletTransaction = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  txid: unknown
): Promise<void> => {
  if (typeof txid !== 'string') return;

  for (let i = 0; i < WALLET_POLL_LIMIT; i++) {
    const listed = await api.native.callDaemon(coin, 'gettransaction', [txid]).then(
      () => true,
      () => false
    );
    if (listed) return;

    await new Promise(resolve => setTimeout(resolve, WALLET_POLL_MS));
  }
};

export const isConfirmedDaemonError = (error: unknown): boolean =>
  error != null &&
  typeof error === 'object' &&
  (error as {confirmedDaemonResponse?: unknown}).confirmedDaemonResponse === true;

// The daemon reported the operation failed or was cancelled, so nothing was sent.
export class OperationFailedError extends Error {}

// sendcurrency queues an operation, so its txid is only known once the operation finishes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const waitForOperationTxid = async (api: any, opid: string): Promise<string> => {
  for (let i = 0; i < OPERATION_POLL_LIMIT; i++) {
    const [operation] = await api.native.callDaemon(ROOT_SYSTEM_NAME, 'z_getoperationstatus', [
      [opid],
    ]);

    if (operation?.status === 'success') return operation.result.txid;
    if (operation?.status === 'failed' || operation?.status === 'cancelled') {
      throw new OperationFailedError(operation.error?.message ?? `Operation ${opid} failed.`);
    }

    await new Promise(resolve => setTimeout(resolve, OPERATION_POLL_MS));
  }

  throw new Error(`Operation ${opid} is still running. Check its status before trying again.`);
};
