"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const { describe, it } = require("node:test");
const {
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  CompactIAddressObject,
  GenericRequest,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");

const boxes = [];
const loadModule = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") {
    return { dialog: { showErrorBox: (title, text) => boxes.push(text) } };
  }
  return loadModule.call(this, request, ...rest);
};
const openurlhandler = require("../routes/deeplink/openurlhandler");

const link = (testnet) =>
  new GenericRequest({
    details: [
      new AuthenticationRequestOrdinalVDXFObject({ data: new AuthenticationRequestDetails({}) }),
    ],
    signature: new VerifiableSignatureData({
      version: VerifiableSignatureData.DEFAULT_VERSION,
      systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
      identityID: CompactIAddressObject.fromAddress("i5f5njYtso65186mo5WHMkRme9YG6hrZE2"),
      signatureAsVch: Buffer.alloc(65, 1),
    }),
    flags: testnet
      ? GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET)
      : GenericRequest.BASE_FLAGS,
  }).toWalletDeeplinkUri();

const desktop = ({ experimental = true, complete } = {}) => {
  const window = {
    id: 7,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    once() {},
    webContents: { isDestroyed: () => false, send() {} },
  };
  const api = {
    native: { verusid: { login: {}, provision: {} } },
    appConfig: { general: { main: { experimentalFeatures: experimental } } },
    log() {},
    setPost() {},
    startPlugin(id, builtin, onComplete, onFinishLoad) {
      onFinishLoad(window);
      if (complete !== undefined) setImmediate(() => onComplete(complete));
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/dlhandler")(api);
  return api;
};

const open = async (api, uri) => {
  boxes.length = 0;
  openurlhandler(null, uri, api.dlhandler);
  await new Promise((resolve) => setTimeout(resolve, 30));
  return [...boxes];
};

describe("errors of links opened from outside", function () {
  it("shows why a request for the other network was refused", async function () {
    const uri = link(false);
    const shown = await open(desktop(), uri);

    assert.strictEqual(shown.length, 1);
    assert.match(shown[0], /This request was created for mainnet, but Verus Desktop is using/);
    assert.strictEqual(shown[0].includes(uri), false);
  });

  it("shows an error thrown before the request is read, without the link", async function () {
    const uri = link(true);
    const shown = await open(desktop({ experimental: false }), uri);

    assert.strictEqual(shown.length, 1);
    assert.match(shown[0], /only allowed with experimental features enabled/);
    assert.strictEqual(shown[0].includes(uri), false);
  });

  it("shows a failure that happens after the window closes", async function () {
    const shown = await open(
      desktop({ complete: { type: "v2", response: "aa", uris: [] } }),
      link(true)
    );

    assert.strictEqual(shown.length, 1);
    assert.match(shown[0], /Desktop only delivers the response it signed for this request/);
  });

  it("stays quiet when the user closes the window", async function () {
    assert.deepStrictEqual(await open(desktop({ complete: null }), link(true)), []);
  });

  it("stays quiet for an error the window already showed", async function () {
    assert.deepStrictEqual(
      await open(desktop({ complete: { error: "The request is not signed." } }), link(true)),
      []
    );
  });

  it("stays quiet while the window is open", async function () {
    assert.deepStrictEqual(await open(desktop(), link(true)), []);
  });
});
