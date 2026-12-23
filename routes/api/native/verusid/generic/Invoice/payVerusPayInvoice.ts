import {GenericRequest} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {consentRoute, withClaim} from '../../../../utils/consentRoute';
import {parseGenericRequestHex} from '../../../../utils/genericRequest';

import {isConfirmedDaemonError, OperationFailedError, waitForOperationTxid} from '../daemonHelpers';
import {assertApprovedFee} from '../networkFees';

import {
  getVerusPayInvoiceDetails,
  getVerusPayInvoiceOutput,
  VerusPayInvoicePayment,
} from './invoiceDetails';
import {
  PAYMENT_FIELDS,
  preflightVerusPayInvoice,
  VerusPayInvoiceChoices,
  VerusPayInvoicePreflight,
} from './invoicePreflight';

export {getVerusPayInvoiceDetails, validateVerusPayInvoiceDetails} from './invoiceDetails';
export type {VerusPayInvoicePayment} from './invoiceDetails';
export {preflightVerusPayInvoice} from './invoicePreflight';
export type {VerusPayInvoicePreflight} from './invoicePreflight';
export {assertSourceCoversFee} from './invoiceSources';
export type {VerusPayInvoiceSource} from './invoiceSources';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_NAME} = require('../../../../utils/constants/dev_options');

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

    assertApprovedFee(approved.networkFee ?? null, payment.networkFee ?? null, 'payment');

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

  consentRoute(
    api,
    '/native/verusid/generic/pay_veruspay_invoice_preflight',
    {subject: 'invoice'},
    ({chainTicker, request, detailIndex, amount, destination, source}) =>
      api.native.verusid.generic.pay_veruspay_invoice_preflight(
        chainTicker,
        parseGenericRequestHex(request),
        detailIndex,
        {amount, destination, source}
      )
  );

  consentRoute(
    api,
    '/native/verusid/generic/pay_veruspay_invoice',
    {subject: 'invoice'},
    ({chainTicker, request, detailIndex, identity, ...approved}, req) => {
      const genericRequest = parseGenericRequestHex(request);
      const answerer =
        genericRequest.hasAppOrDelegatorID() && typeof identity === 'string' ? identity : undefined;

      return withClaim(
        () =>
          api.genericRequestUi.beginCallerDetail(
            req,
            'invoice',
            getVerusPayInvoiceDetails(genericRequest, detailIndex),
            answerer
          ),
        async (claim: {request: GenericRequest}) => {
          await appAuthorizationChecks(api).assertMayAnswer(chainTicker, claim.request, answerer);
          return api.native.verusid.generic.pay_veruspay_invoice(
            chainTicker,
            genericRequest,
            detailIndex,
            approved
          );
        },
        () => undefined
      );
    }
  );

  return api;
};
