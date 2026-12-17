"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const BN = require("bn.js");
const {
  DEST_PKH,
  fromBase58Check,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GenericRequest,
  TransferDestination,
  VerusPayInvoiceDetails,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} = require("verus-typescript-primitives");
const {
  IS_TESTNET,
  ROOT_SYSTEM_ID,
  ROOT_SYSTEM_NAME,
} = require("../routes/api/utils/constants/dev_options");

const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
const PAY_ROUTE = "/native/verusid/generic/pay_veruspay_invoice";
const PREFLIGHT_ROUTE = "/native/verusid/generic/pay_veruspay_invoice_preflight";
const PAYEE = "RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF";
const TOKEN_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const AMOUNT_SATS = 1000000; // 0.01

const invoiceRequest = (currencyId) => {
  const details = new VerusPayInvoiceDetails({
    requestedcurrencyid: currencyId,
    amount: new BN(AMOUNT_SATS),
    destination: new TransferDestination({
      type: DEST_PKH,
      destinationBytes: fromBase58Check(PAYEE).hash,
    }),
  });
  details.setFlags({ isTestnet: IS_TESTNET });

  return new GenericRequest({
    details: [new VerusPayInvoiceDetailsOrdinalVDXFObject({ data: details })],
    flags: IS_TESTNET
      ? GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET)
      : GenericRequest.BASE_FLAGS,
  });
};

// A focused consent window for the invoice, and a daemon holding `balance` in every source.
const openInvoice = async ({ currencyId = ROOT_SYSTEM_ID, balance = 1, identities = 0 } = {}) => {
  const handlers = new Map();
  const calls = [];
  const daemon = { operation: () => [{ status: "success", result: { txid: "ab".repeat(32) } }] };
  const window = {
    id: 9,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    once() {},
    webContents: { isDestroyed: () => false, send() {} },
  };
  const api = {
    log() {},
    setPost(route, handler) {
      handlers.set(route, handler);
    },
    startPlugin(id, builtin, onComplete, onFinishLoad) {
      onFinishLoad(window);
    },
    native: {
      verusid: { generic: {} },
      get_currency_definition: async () => ({ fullyqualifiedname: "TEST" }),
      getRpcInterface: () => ({
        getInfo: async () => ({ result: { longestchain: 100 } }),
        getIdentity: async (id) => {
          calls.push("getidentity");
          return { result: { fullyqualifiedname: `${id}@`, identity: { identityaddress: id } } };
        },
      }),
      callDaemon: async (chain, method, params) => {
        calls.push(method);
        if (method === "listidentities") {
          return Array.from({ length: identities }, (_, i) => ({
            canspendfor: true,
            identity: { identityaddress: `iIdentity${i}` },
          }));
        }
        if (method === "getcurrencybalance") return { [currencyId]: balance };
        if (method === "sendcurrency") return { feeamount: daemon.fee };
        if (method === "z_getoperationstatus") return daemon.operation();
        return {};
      },
      sendcurrency: async () => {
        calls.push("send");
        return "opid-test";
      },
    },
  };
  require("../routes/api/plugin/builtin/loginconsentui")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/native/verusid/generic/payVerusPayInvoice").default(api);

  const request = invoiceRequest(currencyId).toBuffer().toString("hex");
  api.loginConsentUi
    .deeplink(
      { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: request },
      { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
    )
    .catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));

  const post = async (route, body) => {
    let sent;
    await handlers.get(route)(
      { api_header: CONSENT, body: { chainTicker: ROOT_SYSTEM_NAME, request, detailIndex: 0, ...body } },
      { send: (value) => (sent = JSON.parse(value)) }
    );
    return sent;
  };
  const preflight = async () => (await post(PREFLIGHT_ROUTE, { source: "R*" })).result;
  const pay = async () => post(PAY_ROUTE, (await preflight()).payment);

  return { calls, daemon, preflight, pay, post };
};

describe("VerusPay invoice payments", function () {
  it("pays an invoice once per consent window", async function () {
    const { pay } = await openInvoice();

    assert.deepEqual((await pay()).result, { opid: "opid-test", txid: "ab".repeat(32) });
    const again = await pay();
    assert.equal(again.msg, "error");
    assert.match(again.result, /not part of the focused login-consent request/);
  });

  it("lets the payer try again when the daemon says the payment failed", async function () {
    const { pay, daemon } = await openInvoice();

    daemon.operation = () => [{ status: "failed", error: { message: "insufficient funds" } }];
    assert.deepEqual(await pay(), { msg: "error", result: "insufficient funds" });

    daemon.operation = () => [{ status: "success", result: { txid: "cd".repeat(32) } }];
    assert.equal((await pay()).result.txid, "cd".repeat(32));
  });

  it("returns the opid, not an error, when the payment may be on its way", async function () {
    const { pay, daemon, calls } = await openInvoice();

    daemon.operation = () => {
      throw new Error("daemon not answering");
    };
    assert.deepEqual((await pay()).result, { opid: "opid-test", txid: null });

    // It may have been sent, so the window can't pay this invoice again.
    assert.equal((await pay()).msg, "error");
    assert.equal(calls.filter((call) => call === "send").length, 1);
  });

  it("only checks the chosen source again after approval", async function () {
    const { calls, preflight, post } = await openInvoice({ identities: 50 });
    const { payment } = await preflight();

    calls.length = 0;
    await post(PAY_ROUTE, payment);
    assert.equal(calls.filter((call) => call === "getcurrencybalance").length, 1);
    assert.equal(calls.filter((call) => call === "getidentity").length, 0);
  });

  it("pays a token invoice with exactly the amount, a native one needs more for the fee", async function () {
    const token = await openInvoice({ currencyId: TOKEN_ID, balance: 0.01 });
    assert.deepEqual((await token.preflight()).sources.map((s) => s.source), ["R*", "*"]);

    const native = await openInvoice({ balance: 0.01 });
    assert.deepEqual((await native.post(PREFLIGHT_ROUTE, {})).result.sources, []);
    assert.match((await native.post(PREFLIGHT_ROUTE, { source: "R*" })).result, /doesn't have enough/);
  });

  it("shows the network fee of the daemon's dry run once the payment is complete", async function () {
    const { daemon, preflight, post } = await openInvoice();

    daemon.fee = 0.0002;
    assert.equal((await preflight()).payment.networkFee, `0.0002 ${ROOT_SYSTEM_NAME}`);
    assert.equal((await post(PREFLIGHT_ROUTE, {})).result.payment.networkFee, null);
  });

  it("refuses to pay when the network fee changed after approval", async function () {
    const { calls, daemon, preflight, post } = await openInvoice();

    daemon.fee = 0.0002;
    const { payment } = await preflight();
    daemon.fee = 0.0003;

    assert.match((await post(PAY_ROUTE, payment)).result, /The network fee changed/);
    assert.equal(calls.filter((call) => call === "send").length, 0);
  });
});
