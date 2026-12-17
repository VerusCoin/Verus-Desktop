import {
  GenericRequest,
  TransferDestination,
  VerusPayInvoiceDetails,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {
  assertConsentCallerOnRootSystem,
  assertIndex,
  assertRootSystem,
  parseGenericRequestHex,
} from '../../../utils/genericRequest';

import {
  dryRunSendCurrency,
  getCurrencyValueSats,
  getRootRpc,
  IdentityResult,
  isConfirmedDaemonError,
  isRAddress,
  OperationFailedError,
  SATS,
  satsToCoins,
  unwrapRpc,
  waitForOperationTxid,
} from './daemonHelpers';
import {sendCurrencyFeeSats, summarizeNetworkFees} from './networkFees';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {IS_TESTNET, ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../../../utils/constants/dev_options');

// The checks are ported from Verus Mobile's src/utils/deeplink/validator/
// verusPayInvoiceDetailsValidator.js. Like Mobile's direct fund source, the invoice is paid in its
// own currency on the Verus chain. Conversions, other systems, preconverts and burns are not
// supported yet.

// Like Mobile's fund sources (main wallet and VerusID wallets), plus Desktop's sendcurrency default.
const R_ADDRESSES_SOURCE = 'R*';
const ANY_ADDRESS_SOURCE = '*';
const AMOUNT_INPUT = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
const PAYMENT_FIELDS = [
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

// A sendcurrency source (R*, *, or a VerusID's i-address) and its balance in the invoice currency.
export interface VerusPayInvoiceSource {
  source: string;
  name: string;
  balance: string;
  nativeBalance: string;
}

// amount, destination, address and source are null until the payer picks them.
export interface VerusPayInvoicePayment {
  currency: string;
  currencyId: string;
  amount: string | null;
  destination: string | null;
  address: string | null;
  tag?: string;
  source: string | null;
  sourceName: string | null;
  networkFee: string | null;
}

interface VerusPayInvoiceChoices {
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

const getNetworkName = (isTestnet: boolean): string => (isTestnet ? 'testnet' : 'mainnet');

/* getVerusPayInvoiceDetails finds the invoice and checks it is for this network, like Mobile. */
export const getVerusPayInvoiceDetails = (
  request: GenericRequest,
  detailIndex: number
): VerusPayInvoiceDetails => {
  assertIndex(detailIndex, 'request details');
  const detail = request.details[detailIndex];

  if (detail == null) throw new Error('Invalid index for request details');
  if (!(detail instanceof VerusPayInvoiceDetailsOrdinalVDXFObject)) {
    throw new Error('Invoice details not found at specified index');
  }

  const details = detail.data;
  const invoiceNetwork = getNetworkName(details.isTestnet());
  const requestNetwork = getNetworkName(request.isTestnet());

  if (invoiceNetwork !== requestNetwork) {
    throw new Error(
      `Invoice details are for ${invoiceNetwork}, but the enclosing request is for ${requestNetwork}.`
    );
  }

  if (details.isTestnet() !== IS_TESTNET) {
    throw new Error(
      `This invoice is for ${invoiceNetwork}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}.`
    );
  }

  return details;
};

/* validateVerusPayInvoiceDetails runs Mobile's checks and refuses what Desktop can't pay yet. */
export const validateVerusPayInvoiceDetails = (
  details: VerusPayInvoiceDetails,
  blockHeight: number
): void => {
  const tagInvalid = details.isTagged() && (details.tag == null || !details.tag.isValid());
  const isExpired = details.expires() && details.expiryheight.toNumber() < blockHeight;

  if (tagInvalid) throw new Error('Invalid VerusPay invoice tag.');

  if (isExpired) {
    throw new Error(`This invoice expired at block ${details.expiryheight.toString()}.`);
  }

  if (details.destinationIsSaplingPaymentAddress()) {
    throw new Error('Sapling invoice destinations not yet supported.');
  }

  if (details.excludesVerusBlockchain()) {
    throw new Error(
      "This invoice is only payable on other systems, which Verus Desktop can't pay on yet."
    );
  }

  if (details.isPreconvert()) {
    throw new Error('Preconvert invoices are not supported by Verus Desktop yet.');
  }

  if (details.isBurnChangePrice()) {
    throw new Error('Burn invoices are not supported by Verus Desktop yet.');
  }
};

/* getVerusPayInvoiceAmountSats gets the amount from the invoice, or from the payer if it's open. */
const getVerusPayInvoiceAmountSats = (
  details: VerusPayInvoiceDetails,
  amount?: string | null
): bigint | null => {
  if (!details.acceptsAnyAmount()) return BigInt(details.amount.toString());
  if (!amount) return null;

  if (!AMOUNT_INPUT.test(amount)) {
    throw new Error('Enter an amount with up to 8 decimal places.');
  }

  const [coins, fraction = ''] = amount.split('.');

  return BigInt(coins) * SATS + BigInt(fraction.padEnd(8, '0'));
};

/* getVerusPayInvoiceDestination gets the address to pay and the name to show for it. */
const getVerusPayInvoiceDestination = async (
  rpc: VerusdRpcInterface,
  details: VerusPayInvoiceDetails,
  destination?: string | null
): Promise<{destination: string | null; address: string | null}> => {
  let addressOrName = destination;

  if (!details.acceptsAnyDestination()) {
    const invoiceDestination = details.destination;
    const destinationSupported =
      invoiceDestination instanceof TransferDestination &&
      !invoiceDestination.isGateway() &&
      !invoiceDestination.hasAuxDests() &&
      (invoiceDestination.isPKH() || invoiceDestination.isIAddr());

    if (!destinationSupported) {
      throw new Error("This invoice's destination type is not supported by Verus Desktop yet.");
    }

    addressOrName = invoiceDestination.getAddressString();
  }

  if (!addressOrName) return {destination: null, address: null};
  if (isRAddress(addressOrName)) return {destination: addressOrName, address: addressOrName};

  const identityRes = await rpc.getIdentity(addressOrName);

  if (identityRes.error) {
    throw new Error(
      details.acceptsAnyDestination()
        ? 'Enter a VerusID or transparent address to pay.'
        : identityRes.error.message
    );
  }

  const result = identityRes.result as IdentityResult;
  const address = result.identity?.identityaddress;

  if (!address) throw new Error(`No VerusID was found for ${addressOrName}.`);

  return {destination: result.fullyqualifiedname || address, address};
};

/* getVerusPayInvoiceSources lists sources that can pay the amount, or checks only onlySource. */
const getVerusPayInvoiceSources = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  rpc: VerusdRpcInterface,
  currencyId: string,
  amountSats: bigint,
  onlySource: string | null = null
): Promise<VerusPayInvoiceSource[]> => {
  const identities = await api.native.callDaemon(ROOT_SYSTEM_NAME, 'listidentities', [
    true,
    false,
    false,
  ]);
  const candidates = [{source: R_ADDRESSES_SOURCE, name: 'R-addresses in this wallet'}];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const {identity, canspendfor} of identities ?? ([] as any[])) {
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

/* getVerusPayInvoiceOutput is the sendcurrency output for a payment, like Mobile's send form. */
const getVerusPayInvoiceOutput = ({currencyId, amount, address, tag}: VerusPayInvoicePayment) => ({
  currency: currencyId,
  amount,
  address,
  ...(tag ? {vdxftag: tag} : {}),
});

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.pay_veruspay_invoice_preflight = async (
    chainTicker: string,
    request: GenericRequest,
    detailIndex: number,
    choices: VerusPayInvoiceChoices
  ): Promise<VerusPayInvoicePreflight> =>
    preflightVerusPayInvoice(api, chainTicker, request, detailIndex, choices);

  // Only what the native prompt showed is sent, after checking it still matches the invoice.
  api.native.verusid.generic.pay_veruspay_invoice = async (
    chainTicker: string,
    request: GenericRequest,
    detailIndex: number,
    approved: VerusPayInvoicePayment
  ): Promise<{opid: string | null; txid: string | null}> => {
    const {payment} = await preflightVerusPayInvoice(
      api,
      chainTicker,
      request,
      detailIndex,
      {amount: approved.amount, destination: approved.destination, source: approved.source},
      true
    );
    const paymentIncomplete =
      payment.amount == null || payment.address == null || payment.source == null;
    const paymentChanged = PAYMENT_FIELDS.some(
      field => field !== 'networkFee' && (payment[field] ?? null) !== (approved[field] ?? null)
    );

    if (paymentIncomplete) throw new Error('Pick the amount, destination and source to pay.');

    if (paymentChanged) {
      throw new Error('The payment shown for approval does not match the invoice.');
    }

    if ((payment.networkFee ?? null) !== (approved.networkFee ?? null)) {
      throw new Error('The network fee changed. Review the payment again.');
    }

    let opid: string;

    try {
      opid = await api.native.sendcurrency(ROOT_SYSTEM_NAME, payment.source, [
        getVerusPayInvoiceOutput(payment),
      ]);
    } catch (e) {
      if (isConfirmedDaemonError(e)) throw e;
      return {opid: null, txid: null};
    }

    try {
      return {opid, txid: await waitForOperationTxid(api, opid)};
    } catch (e) {
      // A failed operation sent nothing. Otherwise the payment may already be on its way, so the
      // payer gets its opid to check instead of an error they would answer by paying again.
      if (e instanceof OperationFailedError) throw e;
      return {opid, txid: null};
    }
  };

  api.setPost(
    '/native/verusid/generic/pay_veruspay_invoice_preflight',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {chainTicker, request, detailIndex, amount, destination, source} = req.body;

      try {
        assertConsentCallerOnRootSystem(req, chainTicker, 'invoice');
        res.send(
          JSON.stringify({
            msg: 'success',
            result: await api.native.verusid.generic.pay_veruspay_invoice_preflight(
              chainTicker,
              parseGenericRequestHex(request),
              detailIndex,
              {amount, destination, source}
            ),
          })
        );
      } catch (e) {
        res.send(
          JSON.stringify({
            msg: 'error',
            result: e instanceof Error ? e.message : String(e),
          })
        );
      }
    },
    true
  );

  api.setPost(
    '/native/verusid/generic/pay_veruspay_invoice',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {chainTicker, request, detailIndex, ...approved} = req.body;
      let pendingDetail = null;

      try {
        assertConsentCallerOnRootSystem(req, chainTicker, 'invoice');
        const genericRequest = parseGenericRequestHex(request);
        // The consent window may only pay an invoice of its focused request, once.
        pendingDetail = api.loginConsentUi.beginCallerDetail(
          req,
          'invoice',
          getVerusPayInvoiceDetails(genericRequest, detailIndex)
        );
        const result = await api.native.verusid.generic.pay_veruspay_invoice(
          chainTicker,
          genericRequest,
          detailIndex,
          approved
        );

        pendingDetail?.consume();
        res.send(JSON.stringify({msg: 'success', result}));
      } catch (e) {
        // Only errors from before anything was sent reach here, so the payer may try again.
        pendingDetail?.release();
        res.send(
          JSON.stringify({
            msg: 'error',
            result: e instanceof Error ? e.message : String(e),
          })
        );
      }
    },
    true
  );

  return api;
};
