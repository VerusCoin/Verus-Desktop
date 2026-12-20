"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  AuthenticationResponseDetails,
  AuthenticationResponseOrdinalVDXFObject,
  CompactIAddressObject,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GENERIC_RESPONSE_DEEPLINK_VDXF_KEY,
  GenericRequest,
  GenericResponse,
  ResponseURI,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { requestHashOf } = require("../routes/api/utils/genericRequest");
const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");

const SIGNER = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const REPLY_URL = "https://app.example/reply";

const signature = () =>
  new VerifiableSignatureData({
    version: VerifiableSignatureData.DEFAULT_VERSION,
    systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
    identityID: CompactIAddressObject.fromAddress(SIGNER),
    signatureAsVch: Buffer.alloc(65, 1),
  });

const request = new GenericRequest({
  details: [new AuthenticationRequestOrdinalVDXFObject({ data: new AuthenticationRequestDetails({}) })],
  responseURIs: [ResponseURI.fromUriString(REPLY_URL, ResponseURI.TYPE_REDIRECT)],
  signature: signature(),
  flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
});
request.setFlags();

const savedReply = new GenericResponse({
  requestHash: request.getRawDataSha256(),
  details: [new AuthenticationResponseOrdinalVDXFObject({ data: new AuthenticationResponseDetails({}) })],
  signature: signature(),
})
  .toBuffer()
  .toString("hex");

const desktop = (loadDelegatedOperations) => {
  const opened = [];
  let windows = 0;
  const api = {
    native: { verusid: { login: {}, provision: {}, generic: {} } },
    log() {},
    setPost() {},
    loadDelegatedOperations,
    saveDelegatedOperations: async () => {},
    startPlugin(id, builtin, onComplete, onFinishLoad) {
      windows += 1;
      onFinishLoad({
        id: 4,
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => true,
        once() {},
        webContents: { isDestroyed: () => false, send() {} },
      });
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal(url) { opened.push(url); } },
  });
  const open = async () => {
    const result = api.openDeeplink(
      { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: request.toBuffer().toString("hex") },
      { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
    );
    result.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { open, opened, windows: () => windows };
};

describe("reopening a request whose reply was already signed", function () {
  it("sends the saved reply again without opening a window", async function () {
    const hash = requestHashOf(request).toString("hex");
    const { open, opened, windows } = desktop(async () => ({
      [hash]: { expiresAt: Math.floor(Date.now() / 1000) + 600, steps: {}, response: savedReply },
    }));

    await open();

    assert.strictEqual(windows(), 0);
    assert.strictEqual(opened.length, 1);
    const url = new URL(opened[0]);
    assert.strictEqual(`${url.origin}${url.pathname}`, REPLY_URL);
    assert.ok(url.searchParams.get(GENERIC_RESPONSE_DEEPLINK_VDXF_KEY.vdxfid));
  });

  it("opens the window when nothing was saved for the request", async function () {
    const { open, opened, windows } = desktop(async () => ({}));

    await open();

    assert.strictEqual(windows(), 1);
    assert.strictEqual(opened.length, 0);
  });

  it("still opens the window when the saved requests cannot be read", async function () {
    const { open, windows } = desktop(async () => {
      throw new Error("Existing delegatedOperations.json is invalid");
    });

    await open();

    assert.strictEqual(windows(), 1);
  });
});
