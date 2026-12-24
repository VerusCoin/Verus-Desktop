import {GenericRequest} from 'verus-typescript-primitives';

import {assertRootSystem} from '../../../../utils/genericRequest';

import {dryRunSendCurrency, getRootRpc, satsToCoins, unwrapRpc} from '../daemonHelpers';
import {sendCurrencyFeeSats, summarizeNetworkFees} from '../networkFees';

import {
  getVerusPayInvoiceAmountSats,
  getVerusPayInvoiceDestination,
  getVerusPayInvoiceDetails,
  getVerusPayInvoiceOutput,
  validateVerusPayInvoiceDetails,
  VerusPayInvoicePayment,
} from './invoiceDetails';
import {
  assertSourceCoversFee,
  getVerusPayInvoiceSources,
  VerusPayInvoiceSource,
} from './invoiceSources';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

export const PAYMENT_FIELDS = [
  'currency',
  'currencyId',
  'amount',
  'destination',
  'address',
  'tag',
  'source',
  'sourceName',
  'networkFee',
] as const;

export interface VerusPayInvoiceChoices {
  amount?: string | null;
  destination?: string | null;
  source?: string | null;
}

export interface VerusPayInvoicePreflight {
  payment: VerusPayInvoicePayment;
  sources: VerusPayInvoiceSource[];
  expiryHeight: number | null;
  blockHeight: number;
}

/* preflightVerusPayInvoice checks the invoice and dry runs its payment once it is complete.
   With onlyChosenSource, only the picked source is looked up instead of every wallet source. */
export const preflightVerusPayInvoice = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  chainTicker: string,
  request: GenericRequest,
  detailIndex: number,
  choices: VerusPayInvoiceChoices = {},
  onlyChosenSource = false
): Promise<VerusPayInvoicePreflight> => {
  assertRootSystem(chainTicker, 'invoice');

  const details = getVerusPayInvoiceDetails(request, detailIndex);
  const rpc = getRootRpc(api);
  const blockHeight = Number(unwrapRpc(await rpc.getInfo()).longestchain);

  validateVerusPayInvoiceDetails(details, blockHeight);

  const currencyDefinition = await api.native.get_currency_definition(
    ROOT_SYSTEM_NAME,
    details.requestedcurrencyid
  );

  const amountSats = getVerusPayInvoiceAmountSats(details, choices.amount);

  if (amountSats != null && amountSats <= 0n) {
    throw new Error('The amount to pay must be more than 0.');
  }

  const {destination, address} = await getVerusPayInvoiceDestination(
    rpc,
    details,
    choices.destination
  );
  const sources = await getVerusPayInvoiceSources(
    api,
    rpc,
    details.requestedcurrencyid,
    amountSats ?? 0n,
    onlyChosenSource ? choices.source ?? '' : null
  );
  const source = sources.find(option => option.source === choices.source) ?? null;
  const sourceUnavailable = !!choices.source && source == null;
  const currency = currencyDefinition.fullyqualifiedname || details.requestedcurrencyid;

  if (sourceUnavailable) {
    throw new Error(`The source you picked doesn't have enough ${currency} to pay.`);
  }

  const payment: VerusPayInvoicePayment = {
    currency,
    currencyId: details.requestedcurrencyid,
    amount: amountSats == null ? null : satsToCoins(amountSats),
    destination,
    address,
    ...(details.isTagged() ? {tag: details.tag.toXAddress()} : {}),
    source: source?.source ?? null,
    sourceName: source?.name ?? null,
    networkFee: null,
  };

  // A dry run checks the output the way the daemon will send it.
  if (amountSats != null && payment.address != null && source != null) {
    const template = await dryRunSendCurrency(api, source.source, [
      getVerusPayInvoiceOutput(payment),
    ]);
    const feeSats = sendCurrencyFeeSats(template as {feeamount?: number});

    payment.networkFee = (await summarizeNetworkFees(api, ROOT_SYSTEM_NAME, feeSats)).label;
    assertSourceCoversFee(source, payment.currencyId, amountSats, feeSats.get(ROOT_SYSTEM_ID) ?? 0n);
  }

  return {
    payment,
    sources,
    expiryHeight: details.expires() ? details.expiryheight.toNumber() : null,
    blockHeight,
  };
};
