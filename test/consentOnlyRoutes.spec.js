"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  createApiAuthorizationRequest,
  IRREVERSIBLE_AUTH_SETTING,
} = require("../routes/api/native/irreversibleActionPolicy");

const MAIN = { api_header: { app_id: "VERUS_DESKTOP_MAIN", builtin: true } };
const CONSENT_ONLY = /Only the login consent window can use this route\./;

const policyContext = (callerAppId) => ({
  callerBuiltin: true,
  callerAppId,
  irreversibleAuthorizationEnabled: true,
  currentConfig: { general: { main: { [IRREVERSIBLE_AUTH_SETTING]: true } } },
});

const loadRoutes = () => {
  const handlers = new Map();
  const reached = [];
  const claim = (name) => () => {
    reached.push(name);
    throw new Error(`${name} reached`);
  };
  const api = {
    log() {},
    setPost(route, handler) {
      handlers.set(route, handler);
    },
    startPlugin() {},
    native: {
      verusid: { generic: {}, login: {}, provision: {}, identity: {} },
      callDaemon: claim("daemon"),
      getRpcInterface: claim("rpc"),
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/native/verusid/generic/AppEncryption/executeAppEncryptionRequest").default(api);
  require("../routes/api/native/verusid/generic/DataPacket/signDataPacket").default(api);
  require("../routes/api/native/verusid/generic/Invoice/payVerusPayInvoice").default(api);
  require("../routes/api/native/verusid/generic/SpendableKeys/claimSpendableKey").default(api);
  require("../routes/api/native/verusid/generic/signGenericResponse").default(api);
  require("../routes/api/native/verusid/generic/UserData/getCredentials").default(api);
  require("../routes/api/native/verusid/login/signResponse").default(api);
  require("../routes/api/native/verusid/provision/signIdProvisioningRequest").default(api);

  const post = async (route, req) => {
    let sent;
    await handlers.get(route)(req, { send: (value) => (sent = JSON.parse(value)) });
    return sent;
  };

  return { api, post, reached };
};

const CONSENT_ONLY_ROUTES = [
  "/native/verusid/generic/execute_app_encryption_request",
  "/native/verusid/generic/sign_data_packet",
  "/native/verusid/generic/pay_veruspay_invoice",
  "/native/verusid/generic/pay_veruspay_invoice_preflight",
  "/native/verusid/generic/claim_spendable_key",
  "/native/verusid/generic/preview_spendable_key_claim",
  "/native/verusid/generic/sign_generic_response",
  "/native/get_credentials_by_scope",
  "/native/verusid/login/sign_response",
  "/native/verusid/provision/sign_id_provisioning_request",
];

const PROMPTED_CONSENT_ONLY_ROUTES = [
  "/native/verusid/generic/execute_app_encryption_request",
  "/native/verusid/generic/sign_data_packet",
  "/native/verusid/generic/pay_veruspay_invoice",
  "/native/verusid/generic/claim_spendable_key",
  "/native/verusid/generic/sign_generic_response",
  "/native/verusid/identity/execute_identity_update_request",
  "/native/verusid/login/sign_response",
  "/native/verusid/provision/sign_id_provisioning_request",
];

describe("request routes only answer the consent window", function () {
  for (const route of CONSENT_ONLY_ROUTES) {
    it(`refuses the main window on ${route}`, async function () {
      const { post, reached } = loadRoutes();
      const sent = await post(route, {
        ...MAIN,
        body: { chainTicker: "VRSCTEST", coin: "VRSCTEST", request: "00", response: "00" },
      });

      assert.strictEqual(sent.msg, "error");
      assert.match(sent.result, CONSENT_ONLY);
      assert.deepStrictEqual(reached, []);
    });

    it(`refuses a caller with no header on ${route}`, async function () {
      const { post } = loadRoutes();
      const sent = await post(route, { body: { chainTicker: "VRSCTEST", coin: "VRSCTEST" } });

      assert.strictEqual(sent.msg, "error");
      assert.match(sent.result, CONSENT_ONLY);
    });
  }

  it("gives no detail claim to the main window", function () {
    const { api } = loadRoutes();

    assert.throws(() => api.genericRequestUi.beginCallerDetail(MAIN, "app-encryption", {}), CONSENT_ONLY);
    assert.throws(() => api.genericRequestUi.beginCallerDetail(undefined, "invoice", {}), CONSENT_ONLY);
  });

  for (const route of PROMPTED_CONSENT_ONLY_ROUTES) {
    it(`keeps the main window out of the approval policy for ${route}`, function () {
      assert.throws(
        () => createApiAuthorizationRequest(route, {}, policyContext("VERUS_DESKTOP_MAIN")),
        /restricted/
      );
      assert.throws(
        () => createApiAuthorizationRequest(route, {}, policyContext("VERUS_PBAAS_VISUALIZER")),
        /restricted/
      );
    });
  }
});
