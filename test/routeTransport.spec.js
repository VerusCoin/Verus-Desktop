"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  createApiAuthorizationRequest,
  IRREVERSIBLE_AUTH_SETTING,
} = require("../routes/api/native/irreversibleActionPolicy");

const MAIN = { api_header: { app_id: "VERUS_DESKTOP_MAIN", builtin: true } };
const CONSENT = { api_header: { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true } };
const OTHER_WINDOW = { api_header: { app_id: "VERUS_PBAAS_VISUALIZER", builtin: true } };
const CONSENT_ONLY = /Only the login consent window can use this route\./;
const MAIN_ONLY = /Only the Verus Desktop window can use this route\./;

const CONSENT_ROUTES = [
  "/native/verusid/generic/verify_generic_request",
  "/native/verusid/generic/sign_generic_response",
  "/native/verusid/generic/execute_app_encryption_request",
  "/native/verusid/generic/sign_data_packet",
  "/native/verusid/generic/pay_veruspay_invoice_preflight",
  "/native/verusid/generic/pay_veruspay_invoice",
  "/native/verusid/generic/preview_spendable_key_claim",
  "/native/verusid/generic/claim_spendable_key",
  "/native/verusid/generic/unlock_spendable_key",
  "/native/verusid/generic/app_answerers",
  "/native/verusid/generic/storage_identities",
  "/native/verusid/generic/preview_app_authorization",
  "/native/verusid/generic/storage_candidates",
  "/native/verusid/generic/approve_app_authorization",
  "/native/verusid/generic/use_app_authorization",
  "/native/verusid/generic/app_authorization_status",
  "/native/verusid/identity/preview_identity_update_request",
  "/native/verusid/identity/execute_identity_update_request",
  "/native/get_credentials_by_scope",
];

const MAIN_ROUTES = [
  "/native/verusid/generic/list_connected_apps",
  "/native/verusid/generic/preview_remove_connected_app",
  "/native/verusid/generic/remove_connected_app",
  "/native/verusid/giftcard/create_spendable_key",
  "/native/verusid/giftcard/fund_spendable_key_preflight",
  "/native/verusid/giftcard/fund_spendable_key",
];

const SHARED_ROUTES = ["/native/verusid/generic/discover_spendable_key_claims"];

const REQUEST_ROUTE = /^\/native\/(verusid\/(generic|giftcard)\/|get_credentials_by_scope$)/;
const IDENTITY_UPDATE_ROUTE = /^\/native\/verusid\/identity\/\w+_identity_update_request$/;

const loadRoutes = () => {
  const posts = new Map();
  const reached = [];
  const claim = (name) => () => {
    reached.push(name);
    throw new Error(`${name} reached`);
  };
  const api = {
    log() {},
    setPost(url, handler, forceEncryption) {
      posts.set(url, { handler, forceEncryption });
    },
    startPlugin() {},
    seedToWif: claim("keys"),
    native: {
      callDaemon: claim("daemon"),
      getRpcInterface: claim("rpc"),
      get_identity: claim("identity"),
      sign_data: claim("signdata"),
      update_identity: claim("update"),
    },
  };
  const native = api.native;
  require("../routes/api/native/verusid/verusid")(api);
  Object.assign(api.native, native, { verusid: api.native.verusid });
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });

  const post = async (url, req) => {
    let sent;
    await posts.get(url).handler(req, { send: (value) => (sent = JSON.parse(value)) });
    return sent;
  };

  return { posts, post, reached };
};

const body = { chainTicker: "VRSCTEST", coin: "VRSCTEST", request: "00", response: "00" };

const policyContext = (callerAppId) => ({
  callerBuiltin: true,
  callerAppId,
  irreversibleAuthorizationEnabled: true,
  loginConsentSessionAvailable: true,
  currentConfig: { general: { main: { [IRREVERSIBLE_AUTH_SETTING]: true } } },
});

describe("request routes travel encrypted", function () {
  const { posts } = loadRoutes();

  for (const url of [...CONSENT_ROUTES, ...MAIN_ROUTES, ...SHARED_ROUTES]) {
    it(`refuses an unencrypted call on ${url}`, function () {
      assert.ok(posts.has(url), `${url} is not registered`);
      assert.strictEqual(posts.get(url).forceEncryption, true);
    });
  }

  it("has a caller rule for every request route", function () {
    const known = new Set([...CONSENT_ROUTES, ...MAIN_ROUTES, ...SHARED_ROUTES]);
    const unlisted = [...posts.keys()].filter(
      (url) => (REQUEST_ROUTE.test(url) || IDENTITY_UPDATE_ROUTE.test(url)) && !known.has(url)
    );

    assert.deepStrictEqual(unlisted, []);
  });
});

describe("request routes answer one window only", function () {
  for (const url of CONSENT_ROUTES) {
    it(`refuses the main window on ${url}`, async function () {
      const { post, reached } = loadRoutes();
      const sent = await post(url, { ...MAIN, body });

      assert.strictEqual(sent.msg, "error");
      assert.match(sent.result, CONSENT_ONLY);
      assert.deepStrictEqual(reached, []);
    });

    it(`refuses a caller with no header on ${url}`, async function () {
      const { post, reached } = loadRoutes();
      const sent = await post(url, { body });

      assert.strictEqual(sent.msg, "error");
      assert.match(sent.result, CONSENT_ONLY);
      assert.deepStrictEqual(reached, []);
    });
  }

  for (const url of MAIN_ROUTES) {
    for (const [name, caller] of [
      ["the consent window", CONSENT],
      ["another built-in window", OTHER_WINDOW],
      ["a caller with no header", {}],
      ["a plugin naming the main window", { api_header: { app_id: "VERUS_DESKTOP_MAIN" } }],
    ]) {
      it(`refuses ${name} on ${url}`, async function () {
        const { post, reached } = loadRoutes();
        const sent = await post(url, { ...caller, body });

        assert.strictEqual(sent.msg, "error");
        assert.match(sent.result, MAIN_ONLY);
        assert.deepStrictEqual(reached, []);
      });
    }
  }

  for (const url of [...CONSENT_ROUTES, ...MAIN_ROUTES]) {
    it(`refuses another chain on ${url}`, async function () {
      const { post, reached } = loadRoutes();
      const caller = CONSENT_ROUTES.includes(url) ? CONSENT : MAIN;
      const sent = await post(url, { ...caller, body: { ...body, chainTicker: "OTHER", coin: "OTHER" } });

      assert.strictEqual(sent.msg, "error");
      assert.deepStrictEqual(reached, []);
    });
  }
});

describe("approval prompts show the storage being changed", function () {
  it("names the storage identities an approval shares", function () {
    const prompt = createApiAuthorizationRequest(
      "/native/verusid/generic/approve_app_authorization",
      {
        chainTicker: "VRSCTEST",
        identity: "iUser",
        requestHash: "ab".repeat(32),
        storageIDs: ["iStorageOne", "iStorageTwo"],
        networkFee: "0.0002 VRSCTEST",
      },
      policyContext("VERUS_LOGIN_CONSENT_UI")
    );

    assert.match(prompt.detail, /"storageIDs": \[\s+"iStorageOne",\s+"iStorageTwo"\s+\]/);
    assert.match(prompt.detail, /"networkFee": "0\.0002 VRSCTEST"/);
    assert.doesNotMatch(prompt.detail, /requestHash/);
  });

  it("names the storage identity an app loses", function () {
    const prompt = createApiAuthorizationRequest(
      "/native/verusid/generic/remove_connected_app",
      { identity: "iUser", storageID: "iStorageOne", networkFee: "0.0001 VRSCTEST" },
      policyContext("VERUS_DESKTOP_MAIN")
    );

    assert.match(prompt.detail, /"storageID": "iStorageOne"/);
  });

  it("keeps other windows out of both prompts", function () {
    assert.throws(
      () =>
        createApiAuthorizationRequest(
          "/native/verusid/generic/approve_app_authorization",
          {},
          policyContext("VERUS_DESKTOP_MAIN")
        ),
      /restricted/
    );
    assert.throws(
      () =>
        createApiAuthorizationRequest(
          "/native/verusid/generic/remove_connected_app",
          {},
          policyContext("VERUS_LOGIN_CONSENT_UI")
        ),
      /restricted/
    );
  });
});
