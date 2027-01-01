import {createCipheriv, createDecipheriv, pbkdf2, randomBytes} from 'crypto';
import {promisify} from 'util';

import {smarttxs} from '@bitgo/utxo-lib';
import {entropyToMnemonic} from 'bip39';
import {
  AppAuthorizationRequestOrdinalVDXFObject,
  GenericRequest,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  SpendableKeyDetailsOrdinalVDXFObject,
  toIAddress,
} from 'verus-typescript-primitives';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {VRPC_ENDPOINTS} from '../../../../utils/constants/urls';
import {assertSpendableKeyFormat} from '../../../../utils/requestRules';

import {getCurrencyValueSats, IdentityResult, unwrapRpc} from '../daemonHelpers';
import {STANDARD_FEE_SATS} from '../networkFees';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

// Ported from Verus Mobile's src/utils/spendableKey/spendableKey.js, keeping its function names.
// Shared by the gift card routes: create, unlock, discover, claim and fund.

export const giftIdentityControlError = (identity: {flags?: unknown}): string | null =>
  Number(identity.flags) & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()
    ? 'An identity with a control token cannot be given or claimed as a gift.'
    : null;

export const assertGiftIdentitySupported = (identity: {flags?: unknown}): void => {
  const reason = giftIdentityControlError(identity);
  if (reason) throw new Error(reason);
};

export const SPENDABLE_KEY_CLAIM_FEE_SATS = STANDARD_FEE_SATS;
export const SPENDABLE_KEY_CLAIM_NON_NATIVE_FEE_SATS = 2n * STANDARD_FEE_SATS;
export const SPENDABLE_KEY_CLAIM_IDENTITY_SWEEP_FEE_SATS = 2n * STANDARD_FEE_SATS;

const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
export const ENTROPY_LEN = 32;

const pbkdf2Async = promisify(pbkdf2);
export const randomBytesAsync = promisify(randomBytes);

export interface AddressUtxo {
  txid: string;
  outputIndex: number;
  script: string;
  satoshis: number;
  height?: number;
  isspendable?: boolean | number;
  currencyvalues?: Record<string, number | string>;
  fullyqualifiedname?: string;
  friendlyname?: string;
}

export interface IdentityClaim {
  identityAddress: string;
  fullyQualifiedName?: string;
  result: IdentityResult;
  unsupportedReason: string | null;
  utxos: AddressUtxo[];
}

type GetUtxoSats = (utxo: AddressUtxo) => bigint;

// Same format as Verus Mobile's saltedEncrypt: salt | iv | ciphertext | tag.
export const saltedEncrypt = async (
  password: string,
  data: Buffer,
  iters: number
): Promise<Buffer> => {
  const salt = await randomBytesAsync(SALT_LEN);
  const iv = await randomBytesAsync(IV_LEN);
  const key = await pbkdf2Async(Buffer.from(password, 'utf8'), salt, iters, KEY_LEN, 'sha256');
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  return Buffer.concat([salt, iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
};

const saltedDecrypt = async (password: string, blob: Buffer, iters: number): Promise<Buffer> => {
  const salt = blob.subarray(0, SALT_LEN);
  const iv = blob.subarray(SALT_LEN, SALT_LEN + IV_LEN);
  const tag = blob.subarray(blob.length - TAG_LEN);
  const ciphertext = blob.subarray(SALT_LEN + IV_LEN, blob.length - TAG_LEN);

  const key = await pbkdf2Async(Buffer.from(password, 'utf8'), salt, iters, KEY_LEN, 'sha256');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
};

export const isAuthorizationGift = (request: GenericRequest, detailIndex: number): boolean =>
  request.details[detailIndex] instanceof AppAuthorizationRequestOrdinalVDXFObject;

export const giftCardOf = (request: GenericRequest, detailIndex: number): unknown => {
  const detail = request.details[detailIndex];

  return detail instanceof AppAuthorizationRequestOrdinalVDXFObject && detail.data.gift != null
    ? new SpendableKeyDetailsOrdinalVDXFObject({data: detail.data.gift})
    : detail;
};

// The key's 24 words, decrypted with the claim password when the key is encrypted.
export const spendableKeyDetailsOrdinalToMnemonic = async (
  detail: unknown,
  password?: string
): Promise<string> => {
  if (!(detail instanceof SpendableKeyDetailsOrdinalVDXFObject)) {
    throw new Error('Request does not contain valid spendable key details.');
  }

  const details = detail.data;
  assertSpendableKeyFormat(details);
  let entropy = details.data;

  if (details.isEncrypted() || details.usesSaltedTaggedAes256Gcm()) {
    if (!password) {
      throw new Error('This spendable key is encrypted. Enter the claim password.');
    }

    try {
      entropy = await saltedDecrypt(password, details.data, details.KDFIters.toNumber());
    } catch {
      throw new Error('Unable to decrypt spendable key. Check the password and try again.');
    }
  }

  if (entropy.length !== ENTROPY_LEN) {
    throw new Error('Seed details must contain 32 bytes of BIP39 entropy.');
  }

  return entropyToMnemonic(entropy);
};

export const utxoKey = (utxo: AddressUtxo): string => `${utxo.txid}:${utxo.outputIndex}`;

// Only i-address lookups are made here: the API must answer for the address that was asked, and
// the name it returns must hash to that address (Mobile's validateLookupBinding).
export const validateLookupBinding = (
  systemName: string,
  lookup: string,
  responseAddress?: string,
  fullyQualifiedName?: string
): void => {
  const candidates = fullyQualifiedName
    ? [toIAddress(fullyQualifiedName), toIAddress(fullyQualifiedName, systemName)]
    : [];

  if (responseAddress !== lookup || !candidates.includes(responseAddress)) {
    throw new Error('RPC response does not match the requested identifier.');
  }
};

export const unpackUtxoOutput = (
  systemId: string,
  utxo: AddressUtxo,
  allowNonTransferEvals = false
) =>
  smarttxs.unpackOutput(
    {value: Number(utxo.satoshis || 0), script: Buffer.from(utxo.script, 'hex')},
    systemId,
    true,
    allowNonTransferEvals
  );

export const isTransferUtxo = (systemId: string, utxo: AddressUtxo): boolean => {
  try {
    unpackUtxoOutput(systemId, utxo);
    return true;
  } catch {
    return false;
  }
};

export const isSpendableUtxo = (systemId: string, utxo: AddressUtxo): boolean =>
  (utxo.isspendable === true || utxo.isspendable === 1) && isTransferUtxo(systemId, utxo);

export const getUtxoNativeSatoshis = (systemId: string, utxo: AddressUtxo): bigint => {
  const nativeSats = BigInt(utxo.satoshis || 0);

  if (nativeSats > 0n) return nativeSats;

  const nativeCurrencyValue = utxo.currencyvalues?.[systemId];

  return nativeCurrencyValue == null ? 0n : getCurrencyValueSats(nativeCurrencyValue);
};

const hasPositiveNonNativeCurrencyValue = (
  systemId: string,
  currencyValues: Record<string, number | string> = {}
): boolean =>
  Object.keys(currencyValues).some(
    currencyId => currencyId !== systemId && getCurrencyValueSats(currencyValues[currencyId]) > 0n
  );

const isNativeUtxo = (systemId: string) => (utxo: AddressUtxo) =>
  isTransferUtxo(systemId, utxo) && getUtxoNativeSatoshis(systemId, utxo) > 0n;

export const isPureNativeUtxo = (systemId: string) => (utxo: AddressUtxo) =>
  isNativeUtxo(systemId)(utxo) && !hasPositiveNonNativeCurrencyValue(systemId, utxo.currencyvalues);

export const sumUtxoBalances = (systemId: string, utxos: AddressUtxo[]): Map<string, bigint> => {
  const balances = new Map<string, bigint>();

  for (const utxo of utxos) {
    if (!isTransferUtxo(systemId, utxo)) continue;

    const nativeSats = getUtxoNativeSatoshis(systemId, utxo);
    if (nativeSats > 0n) balances.set(systemId, (balances.get(systemId) ?? 0n) + nativeSats);

    const currencyValues = utxo.currencyvalues ?? {};
    for (const currencyId of Object.keys(currencyValues)) {
      if (currencyId === systemId) continue;

      const sats = getCurrencyValueSats(currencyValues[currencyId]);
      balances.set(currencyId, (balances.get(currencyId) ?? 0n) + sats);
    }
  }

  return balances;
};

export const selectUtxosForAmount = (
  utxos: AddressUtxo[],
  amountSats: bigint,
  getUtxoSats: GetUtxoSats = utxo => BigInt(utxo.satoshis || 0)
): AddressUtxo[] | null => {
  if (amountSats <= 0n) return [];

  const selected: AddressUtxo[] = [];
  let total = 0n;
  const candidates = [...utxos].sort((a, b) => {
    const difference = getUtxoSats(a) - getUtxoSats(b);
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  });

  for (const utxo of candidates) {
    selected.push(utxo);
    total += getUtxoSats(utxo);

    if (total >= amountSats) return selected;
  }

  return null;
};

export const removeUtxos = (utxos: AddressUtxo[], used: AddressUtxo[]): AddressUtxo[] => {
  const usedKeys = new Set(used.map(utxoKey));
  return utxos.filter(utxo => !usedKeys.has(utxoKey(utxo)));
};

export const addBalanceMap = (target: Map<string, bigint>, source: Map<string, bigint>): void => {
  for (const [currencyId, sats] of source.entries()) {
    target.set(currencyId, (target.get(currencyId) ?? 0n) + sats);
  }
};

export const subtractBalanceMap = (
  target: Map<string, bigint>,
  currencyId: string,
  sats: bigint
): void => {
  const nextSats = (target.get(currencyId) ?? 0n) - sats;
  target.set(currencyId, nextSats > 0n ? nextSats : 0n);
};

export const getNativeBalance = (systemId: string, utxos: AddressUtxo[]): bigint =>
  sumUtxoBalances(systemId, utxos).get(systemId) ?? 0n;

export const hasNonNativeBalance = (systemId: string, utxos: AddressUtxo[]): boolean =>
  Array.from(sumUtxoBalances(systemId, utxos).entries()).some(
    ([currencyId, sats]) => currencyId !== systemId && sats > 0n
  );

const hasPositiveBalance = (systemId: string, utxos: AddressUtxo[]): boolean =>
  Array.from(sumUtxoBalances(systemId, utxos).values()).some(sats => sats > 0n);

export const getSweepClaimFee = (hasNonNative: boolean, includesIdentityUpdate = false): bigint => {
  if (includesIdentityUpdate) return SPENDABLE_KEY_CLAIM_IDENTITY_SWEEP_FEE_SATS;

  return hasNonNative ? SPENDABLE_KEY_CLAIM_NON_NATIVE_FEE_SATS : SPENDABLE_KEY_CLAIM_FEE_SATS;
};

export const isLeftoverTooSmallToSweep = (systemId: string, utxos: AddressUtxo[]): boolean =>
  !hasNonNativeBalance(systemId, utxos) &&
  getNativeBalance(systemId, utxos) <= getSweepClaimFee(false, false);

export const getIdentityFeeUtxos = (
  systemId: string,
  identity: IdentityClaim,
  feeSats: bigint,
  nativeSatsAvailable = 0n
): AddressUtxo[] | null =>
  selectUtxosForAmount(
    identity.utxos.filter(isNativeUtxo(systemId)),
    feeSats - nativeSatsAvailable,
    utxo => getUtxoNativeSatoshis(systemId, utxo)
  );

export const shouldCombineIdentityWithSweep = (
  systemId: string,
  availableUtxos: AddressUtxo[],
  identity: IdentityClaim,
  isLastIdentity: boolean
): boolean => {
  if (!isLastIdentity) return false;

  const hasNonNative = hasNonNativeBalance(systemId, availableUtxos);
  const nativeBalance = getNativeBalance(systemId, availableUtxos);
  const combinedFeeSats = SPENDABLE_KEY_CLAIM_IDENTITY_SWEEP_FEE_SATS;

  if (hasNonNative && nativeBalance >= combinedFeeSats) return true;
  if (!hasNonNative && nativeBalance > combinedFeeSats) return true;
  if (!hasPositiveBalance(systemId, availableUtxos)) return false;

  const identityFeeUtxos = getIdentityFeeUtxos(systemId, identity, combinedFeeSats, nativeBalance);

  if (identityFeeUtxos == null) return false;

  const totalNative = nativeBalance + getNativeBalance(systemId, identityFeeUtxos);

  return hasNonNative || totalNative > combinedFeeSats;
};

export const getCurrencyDisplay = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  currencyId: string
): Promise<string> => {
  try {
    const {currencyid, fullyqualifiedname} = unwrapRpc(await rpc.getCurrency(currencyId));

    validateLookupBinding(systemName, currencyId, currencyid, fullyqualifiedname);

    return fullyqualifiedname || currencyId;
  } catch {
    return currencyId;
  }
};

// The public API, only for the lookup the daemon can't answer (getIdentitiesWithPrimaryAddress).
export const getIdentityLookupRpc = (): VerusdRpcInterface =>
  new VerusdRpcInterface(ROOT_SYSTEM_ID, VRPC_ENDPOINTS[ROOT_SYSTEM_NAME]);
