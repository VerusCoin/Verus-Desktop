import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {getCurrencyValueSats, IdentityResult, satsToCoins, walletIdentities} from '../daemonHelpers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

// The checks are ported from Verus Mobile's src/utils/deeplink/validator/
// verusPayInvoiceDetailsValidator.js. Like Mobile's direct fund source, the invoice is paid in its
// own currency on the Verus chain. Conversions, other systems, preconverts and burns are not
// supported yet.

// Like Mobile's fund sources (main wallet and VerusID wallets), plus Desktop's sendcurrency default.
const R_ADDRESSES_SOURCE = 'R*';

const ANY_ADDRESS_SOURCE = '*';

// A sendcurrency source (R*, *, or a VerusID's i-address) and its balance in the invoice currency.
export interface VerusPayInvoiceSource {
  source: string;
  name: string;
  balance: string;
  nativeBalance: string;
}

/* getVerusPayInvoiceSources lists sources that can pay the amount, or checks only onlySource. */
export const getVerusPayInvoiceSources = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  rpc: VerusdRpcInterface,
  currencyId: string,
  amountSats: bigint,
  onlySource: string | null = null
): Promise<VerusPayInvoiceSource[]> => {
  const identities = await walletIdentities(api, ROOT_SYSTEM_NAME);
  const candidates = [{source: R_ADDRESSES_SOURCE, name: 'R-addresses in this wallet'}];

  for (const {identity, canspendfor} of identities) {
    if (!canspendfor || !identity?.identityaddress) continue;
    if (onlySource != null && identity.identityaddress !== onlySource) continue;

    const identityRes = await rpc.getIdentity(identity.identityaddress);
    const name = (identityRes.result as IdentityResult)?.fullyqualifiedname;

    candidates.push({source: identity.identityaddress, name: name || identity.identityaddress});
  }

  candidates.push({source: ANY_ADDRESS_SOURCE, name: 'Any transparent address in this wallet'});

  const sources: VerusPayInvoiceSource[] = [];

  for (const candidate of candidates) {
    if (onlySource != null && candidate.source !== onlySource) continue;

    const balances = await api.native.callDaemon(ROOT_SYSTEM_NAME, 'getcurrencybalance', [
      candidate.source,
      0,
      false,
    ]);
    const balanceSats = getCurrencyValueSats(balances?.[currencyId] ?? 0);

    // The fee is paid in the root currency, so only a root-currency payment needs more than the
    // amount. The dry run still checks there is enough for the fee.
    const canPay =
      currencyId === ROOT_SYSTEM_ID ? balanceSats > amountSats : balanceSats >= amountSats;

    if (canPay) {
      sources.push({
        ...candidate,
        balance: satsToCoins(balanceSats),
        nativeBalance: satsToCoins(getCurrencyValueSats(balances?.[ROOT_SYSTEM_ID] ?? 0)),
      });
    }
  }

  return sources;
};

export const assertSourceCoversFee = (
  source: VerusPayInvoiceSource,
  currencyId: string,
  amountSats: bigint,
  feeSats: bigint
): void => {
  const nativeSats = getCurrencyValueSats(source.nativeBalance);
  const paysInNative = currencyId === ROOT_SYSTEM_ID;
  const neededSats = paysInNative ? amountSats + feeSats : feeSats;

  if (nativeSats >= neededSats) return;

  const held = `${source.name} holds ${satsToCoins(nativeSats)} ${ROOT_SYSTEM_NAME}`;
  const fee = `the ${satsToCoins(feeSats)} ${ROOT_SYSTEM_NAME} network fee`;

  throw new Error(
    paysInNative
      ? `${held}, less than the ${satsToCoins(amountSats)} ${ROOT_SYSTEM_NAME} to pay plus ${fee}.`
      : `${held}, less than ${fee}.`
  );
};
