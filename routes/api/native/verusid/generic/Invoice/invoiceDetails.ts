import {
  GenericRequest,
  TransferDestination,
  VerusPayInvoiceDetails,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {isRAddress} from '../../../../utils/addresses';
import {assertIndex} from '../../../../utils/genericRequest';

import {IdentityResult, SATS} from '../daemonHelpers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {IS_TESTNET, ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

const AMOUNT_INPUT = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;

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
export const getVerusPayInvoiceAmountSats = (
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
export const getVerusPayInvoiceDestination = async (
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

/* getVerusPayInvoiceOutput is the sendcurrency output for a payment, like Mobile's send form. */
export const getVerusPayInvoiceOutput = ({currencyId, amount, address, tag}: VerusPayInvoicePayment) => ({
  currency: currencyId,
  amount,
  address,
  ...(tag ? {vdxftag: tag} : {}),
});
