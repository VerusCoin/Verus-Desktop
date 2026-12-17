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
const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");

const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
const PAY_ROUTE = "/native/verusid/generic/pay_veruspay_invoice";
const PREFLIGHT_ROUTE = "/native/verusid/generic/pay_veruspay_invoice_preflight";
const PAYEE = "RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF";
const TOKEN_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const AMOUNT_SATS = 1000000;

const invoiceRequest = (currencyId) => {
  const details = new VerusPayInvoiceDetails({
    requestedcurrencyid: currencyId,
    amount: new BN(AMOUNT_SATS),
    destination: new TransferDestination({
      type: DEST_PKH,
      destinationBytes: fromBase58Check(PAYEE).hash,
    }),
  });
  details.setFlags({ isTestnet: true });

  return new GenericRequest({
    details: [new VerusPayInvoiceDetailsOrdinalVDXFObject({ data: details })],
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
  });
};

const openInvoice = async ({
  currencyId = ROOT_SYSTEM_ID,
  balance = 1,
  native = balance,
  fee = 0.0001,
  send,
} = {}) => {
  const handlers = new Map();
  const calls = [];
  const daemon = {
    fee,
    operation: () => [{ status: "success", result: { txid: "ab".repeat(32) } }],
  };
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
      callDaemon: async (chain, method) => {
        calls.push(method);
        if (method === "listidentities") return [];
        if (method === "getcurrencybalance") {
          return { [ROOT_SYSTEM_ID]: native, [currencyId]: balance };
        }
        if (method === "sendcurrency") return { feeamount: daemon.fee };
        if (method === "z_getoperationstatus") return daemon.operation();
        return {};
      },
      sendcurrency: async () => {
        calls.push("send");
        if (send) return send();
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
      { api_header: CONSENT, body: { chainTicker: "VRSCTEST", request, detailIndex: 0, ...body } },
      { send: (value) => (sent = JSON.parse(value)) }
    );
    return sent;
  };
  const preflight = async () => (await post(PREFLIGHT_ROUTE, { source: "R*" })).result;
  const pay = async () => post(PAY_ROUTE, (await preflight()).payment);

  return { calls, daemon, preflight, pay, post };
};

const sends = (calls) => calls.filter((call) => call === "send").length;
const confirmedDaemonError = (message) =>
  Object.defineProperty(new Error(message), "confirmedDaemonResponse", { value: true });

describe("VerusPay invoice fees and unknown outcomes", function () {
  it("refuses a token payment whose source cannot pay the fee, before any prompt", async function () {
    const { post, calls } = await openInvoice({ currencyId: TOKEN_ID, balance: 5, native: 0.00005 });
    const sent = await post(PREFLIGHT_ROUTE, { source: "R*" });

    assert.strictEqual(sent.msg, "error");
    assert.match(sent.result, /holds 0\.00005 VRSCTEST, less than the 0\.0001 VRSCTEST network fee\./);
    assert.strictEqual(sends(calls), 0);
  });

  it("refuses a native payment whose source covers the amount but not the fee", async function () {
    const { post } = await openInvoice({ balance: 0.01005 });
    const sent = await post(PREFLIGHT_ROUTE, { source: "R*" });

    assert.strictEqual(sent.msg, "error");
    assert.match(sent.result, /less than the 0\.01 VRSCTEST to pay plus the 0\.0001 VRSCTEST network fee\./);
  });

  it("accepts a source that holds exactly the amount plus the fee", async function () {
    const { pay } = await openInvoice({ balance: 0.0101 });

    assert.strictEqual((await pay()).msg, "success");
  });

  it("lets the payer pay after reviewing the changed fee", async function () {
    const { preflight, post, pay, daemon } = await openInvoice();
    const { payment } = await preflight();

    daemon.fee = 0.0003;
    await post(PAY_ROUTE, payment);

    assert.strictEqual((await pay()).msg, "success");
  });

  it("reports an unknown outcome when contact is lost while sending", async function () {
    const { pay } = await openInvoice({
      send: () => {
        throw new Error("RPC Error");
      },
    });

    assert.deepStrictEqual(await pay(), { msg: "success", result: { opid: null, txid: null } });
  });

  it("does not pay again after an unknown outcome", async function () {
    const { pay, calls } = await openInvoice({
      send: () => {
        throw new Error("RPC Error");
      },
    });

    await pay();
    const second = await pay();

    assert.strictEqual(second.msg, "error");
    assert.match(second.result, /not part of the focused login-consent request/);
    assert.strictEqual(sends(calls), 1);
  });

  it("lets the payer try again when the daemon itself refused to send", async function () {
    let refuse = true;
    const { pay, calls } = await openInvoice({
      send: () => {
        if (refuse) throw confirmedDaemonError("Insufficient funds");
        return "opid-test";
      },
    });

    assert.deepStrictEqual(await pay(), { msg: "error", result: "Insufficient funds" });
    refuse = false;
    assert.strictEqual((await pay()).msg, "success");
    assert.strictEqual(sends(calls), 2);
  });
});
