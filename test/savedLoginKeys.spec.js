"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const BN = require("bn.js");
const {
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  CompactIAddressObject,
  Credential,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GenericRequest,
  SaplingPaymentAddress,
  UserDataRequestDetails,
  UserDataRequestOrdinalVDXFObject,
} = require("verus-typescript-primitives");
const { ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const ROUTE = "/native/get_credentials_by_scope";
const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
const APP = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const USER = "i4nYsQLPqovvcLkuSisCcaFnvTsnEWJYD3";
const ASKED_KEY = "iHh1FFVvcNb2mcBudD11umfKJXHbBbH6Sj";
const OTHER_KEY = "i7TZSJRunm1aE74eZytJepQKeZGGjtJKFJ";

const savedLogin = (credentialKey, name) =>
  new Credential({
    version: new BN(1),
    flags: new BN(0),
    credentialKey,
    credential: [name, "password"],
    scopes: [APP],
    label: "",
  });

const loginsDetail = () =>
  new UserDataRequestOrdinalVDXFObject({
    data: new UserDataRequestDetails({
      dataType: UserDataRequestDetails.FULL_DATA,
      requestType: UserDataRequestDetails.CREDENTIAL,
      searchDataKey: [{ [ASKED_KEY]: Buffer.alloc(32, 1) }],
      requestID: CompactIAddressObject.fromAddress(APP),
    }),
  });

const signInDetail = () =>
  new AuthenticationRequestOrdinalVDXFObject({ data: new AuthenticationRequestDetails({}) });

const openRequest = async (details) => {
  const handlers = new Map();
  const window = {
    id: 7,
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
    native: { verusid: { login: {}, provision: {} } },
  };
  require("../routes/api/plugin/builtin/loginconsentui")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/native/credentials/getCredentials").default(api);
  api.native.get_credentials_map = async () => ({
    [APP]: [savedLogin(ASKED_KEY, "asked"), savedLogin(OTHER_KEY, "not asked")],
  });

  const request = new GenericRequest({
    details,
    appOrDelegatorID: CompactIAddressObject.fromAddress(APP),
    encryptResponseToAddress: new SaplingPaymentAddress({
      d: Buffer.alloc(11, 4),
      pkD: Buffer.alloc(32, 5),
    }),
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
  });
  api.loginConsentUi
    .deeplink(
      { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: request.toBuffer().toString("hex") },
      { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
    )
    .catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  api.loginConsentUi.confirmGenericRequestSignature(ROOT_SYSTEM_NAME, request);

  const read = async (credentialKeys) => {
    let sent;
    await handlers.get(ROUTE)(
      {
        api_header: CONSENT,
        body: { coin: ROOT_SYSTEM_NAME, address: USER, scope: APP, credentialKeys },
      },
      { send: (value) => (sent = JSON.parse(value)) }
    );
    return sent;
  };

  return { api, read };
};

const keysOf = (sent) => sent.result.map((login) => login.credentialKey);

describe("saved logins are picked by the request, not by the window", function () {
  it("returns only the logins the request asks for", async function () {
    const { read } = await openRequest([loginsDetail()]);
    const sent = await read([ASKED_KEY]);

    assert.strictEqual(sent.msg, "success");
    assert.deepStrictEqual(keysOf(sent), [ASKED_KEY]);
  });

  it("ignores a window that asks for every login", async function () {
    const { read } = await openRequest([loginsDetail()]);

    assert.deepStrictEqual(keysOf(await read([])), [ASKED_KEY]);
    assert.deepStrictEqual(keysOf(await read(undefined)), [ASKED_KEY]);
  });

  it("ignores a window that asks for another login", async function () {
    const { read } = await openRequest([loginsDetail()]);

    assert.deepStrictEqual(keysOf(await read([OTHER_KEY])), [ASKED_KEY]);
  });

  it("reads nothing for a request that asks for no saved logins", async function () {
    const { read } = await openRequest([signInDetail()]);
    const sent = await read([ASKED_KEY]);

    assert.deepStrictEqual(sent, {
      msg: "error",
      result: "This request does not ask for saved logins.",
    });
  });

  it("lists the keys of the focused request", async function () {
    const { api } = await openRequest([loginsDetail()]);

    assert.deepStrictEqual(api.loginConsentUi.pendingCredentialKeys(APP), [ASKED_KEY]);
    assert.deepStrictEqual(api.loginConsentUi.pendingCredentialKeys(USER), []);
  });
});
