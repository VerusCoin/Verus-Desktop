"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const BN = require("bn.js");
const {
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  CompactIAddressObject,
  DataDescriptor,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GenericRequest,
  SaplingExtendedViewingKey,
  SaplingPaymentAddress,
  toIAddress,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const ROUTE = "/native/verusid/generic/execute_app_encryption_request";
const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
const APP = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const OTHER_APP = "iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq";
const USER_NAME = `user.${ROOT_SYSTEM_NAME}@`;
const USER = toIAddress(USER_NAME, ROOT_SYSTEM_NAME);

const SEALED = new DataDescriptor({
  flags: DataDescriptor.FLAG_ENCRYPTED_DATA,
  objectdata: Buffer.alloc(48, 3),
  epk: Buffer.alloc(32, 9),
}).toJson();

const viewingKey = new SaplingExtendedViewingKey();
viewingKey.fromBuffer(Buffer.alloc(169, 7));
const derivedKeys = {
  ivk: "a".repeat(64),
  extendedviewingkey: viewingKey.toKeyString(true),
  address: new SaplingPaymentAddress({
    d: Buffer.alloc(11, 3),
    pkD: Buffer.alloc(32, 4),
  }).toAddressString(),
};

const detail = new AppEncryptionRequestDetails({
  flags: new BN(0),
  encryptResponseToAddress: new SaplingPaymentAddress({
    d: Buffer.alloc(11, 1),
    pkD: Buffer.alloc(32, 2),
  }),
  derivationNumber: new BN(0),
  requestID: CompactIAddressObject.fromAddress(APP),
});

const openAppKeysRequest = async () => {
  const handlers = new Map();
  const derivedFor = [];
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
    native: {
      verusid: {
        login: {},
        provision: {},
        generic: {},
      },
      sign_data: async () => ({ mmrdescriptor_encrypted: { datadescriptors: [SEALED] } }),
      get_identity: async () => ({
        fullyqualifiedname: USER_NAME,
        identity: { privateaddress: "zs1user", systemid: ROOT_SYSTEM_ID, identityaddress: USER },
      }),
      z_get_encryption_address: async (coin, params) => {
        derivedFor.push(params.toid);
        return derivedKeys;
      },
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/native/verusid/generic/AppEncryption/executeAppEncryptionRequest").default(api);

  const request = new GenericRequest({
    details: [
      new AuthenticationRequestOrdinalVDXFObject({
        data: new AuthenticationRequestDetails({ requestID: CompactIAddressObject.fromAddress(APP) }),
      }),
      new AppEncryptionRequestOrdinalVDXFObject({ data: detail }),
    ],
    signature: new VerifiableSignatureData({
      version: VerifiableSignatureData.DEFAULT_VERSION,
      systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
      identityID: CompactIAddressObject.fromAddress(APP),
      signatureAsVch: Buffer.alloc(65, 1),
    }),
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
  });
  api
    .openDeeplink(
      { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: request.toBuffer().toString("hex") },
      { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
    )
    .catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  api.genericRequestUi.confirmGenericRequestSignature(request);

  const derive = async (toID) => {
    let sent;
    await handlers.get(ROUTE)(
      {
        api_header: CONSENT,
        body: { chainTicker: ROOT_SYSTEM_NAME, detailJSON: detail.toJson(), fromID: USER, toID },
      },
      { send: (value) => (sent = JSON.parse(value)) }
    );
    return sent;
  };

  return { api, derive, derivedFor };
};

describe("app keys are only derived for the request's own app", function () {
  it("derives keys for the app the request is from", async function () {
    const { derive, derivedFor } = await openAppKeysRequest();

    assert.deepStrictEqual(await derive(APP), { msg: "success", result: SEALED });
    assert.deepStrictEqual(derivedFor, [APP]);
  });

  it("refuses another app before deriving anything", async function () {
    const { derive, derivedFor } = await openAppKeysRequest();
    const sent = await derive(OTHER_APP);

    assert.strictEqual(sent.msg, "error");
    assert.match(sent.result, /App keys are only derived for the app this request is from\./);
    assert.deepStrictEqual(derivedFor, []);
  });

  it("keeps the detail usable after a refused app", async function () {
    const { derive, derivedFor } = await openAppKeysRequest();

    await derive(OTHER_APP);
    assert.strictEqual((await derive(APP)).msg, "success");
    assert.deepStrictEqual(derivedFor, [APP]);
  });

  it("refuses a missing app scope", async function () {
    const { derive, derivedFor } = await openAppKeysRequest();
    const sent = await derive(null);

    assert.strictEqual(sent.msg, "error");
    assert.deepStrictEqual(derivedFor, []);
  });

  it("checks the scope where the detail is claimed", async function () {
    const { api } = await openAppKeysRequest();

    assert.throws(
      () => api.genericRequestUi.beginPendingDetail("app-encryption", detail.toJson(), USER, OTHER_APP),
      /App keys are only derived for the app this request is from\./
    );
    api.genericRequestUi.beginPendingDetail("app-encryption", detail.toJson(), USER, APP).consume();
  });
});
