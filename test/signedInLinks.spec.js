"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const { describe, it } = require("node:test");
const {
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  CompactIAddressObject,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GenericRequest,
  IDENTITY_VIEW,
  LOGIN_CONSENT_REQUEST_VDXF_KEY,
  LoginConsentRequest,
  RequestedPermission,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");

const boxes = [];
const loadModule = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") return { dialog: { showErrorBox: (title, text) => boxes.push(text) } };
  return loadModule.call(this, request, ...rest);
};
const { openWhenSignedIn } = require("../routes/deeplink/openurlhandler");

const SIGNER = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const SIGNED_OUT = /Sign in to Verus Desktop to open this request\./;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const queue = ({ signedIn = false, daemonUp = true, daemonDelay = 0, maxWaitMs } = {}) => {
  const opened = [];
  const api = {
    currentUser: signedIn ? "user" : null,
    native: {
      callDaemon: async () => {
        if (daemonDelay) await wait(daemonDelay);
        if (!api.daemonUp) throw new Error("connect ECONNREFUSED");
        return {};
      },
    },
    daemonUp,
    dlhandler: (url) => opened.push(url),
    log() {},
  };
  const open = openWhenSignedIn(api, { retryMs: 5, ...(maxWaitMs == null ? {} : { maxWaitMs }) });
  return { api, open, opened };
};

const desktop = ({ signedIn = true } = {}) => {
  const windows = [];
  const api = {
    currentUser: signedIn ? "user" : null,
    native: { verusid: { login: {}, provision: {}, generic: {} } },
    log() {},
    setPost() {},
    startPlugin(id, builtin, onComplete, onFinishLoad) {
      const window = {
        id: windows.length + 1,
        closed: false,
        close() {
          this.closed = true;
        },
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => true,
        once() {},
        webContents: { isDestroyed: () => false, send() {} },
      };
      windows.push(window);
      onFinishLoad(window);
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  return { api, windows };
};

const genericLink = () => ({
  id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid,
  data: new GenericRequest({
    details: [new AuthenticationRequestOrdinalVDXFObject({ data: new AuthenticationRequestDetails({}) })],
    signature: new VerifiableSignatureData({
      version: VerifiableSignatureData.DEFAULT_VERSION,
      systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
      identityID: CompactIAddressObject.fromAddress(SIGNER),
      signatureAsVch: Buffer.alloc(65, 1),
    }),
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
  })
    .toBuffer()
    .toString("hex"),
});

const loginLink = () => ({
  id: LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid,
  data: new LoginConsentRequest({
    system_id: ROOT_SYSTEM_ID,
    signing_id: SIGNER,
    challenge: {
      challenge_id: SIGNER,
      requested_access: [new RequestedPermission(IDENTITY_VIEW.vdxfid)],
      created_at: 1664382484,
    },
  }),
});

const ORIGIN = { id: "VERUS_DESKTOP_MAIN", search_builtin: true };

describe("wallet links wait for a signed-in profile", function () {
  it("holds a link while nobody is signed in, even with the daemon running", async function () {
    const { api, open, opened } = queue({ signedIn: false });

    open("verus://1/a");
    await wait(30);
    assert.deepStrictEqual(opened, []);

    api.currentUser = "user";
    await wait(30);
    assert.deepStrictEqual(opened, ["verus://1/a"]);
  });

  it("holds a link until the daemon answers", async function () {
    const { api, open, opened } = queue({ signedIn: true, daemonUp: false });

    open("verus://1/a");
    await wait(30);
    assert.deepStrictEqual(opened, []);

    api.daemonUp = true;
    await wait(30);
    assert.deepStrictEqual(opened, ["verus://1/a"]);
  });

  it("opens a link at once when signed in and the daemon answers", async function () {
    const { open, opened } = queue({ signedIn: true });

    open("verus://1/a");
    await wait(5);
    assert.deepStrictEqual(opened, ["verus://1/a"]);
  });

  it("opens only the newest link, once, when links arrive during a check", async function () {
    const { open, opened } = queue({ signedIn: true, daemonDelay: 20 });

    open("verus://1/a");
    open("verus://1/b");
    await wait(80);
    assert.deepStrictEqual(opened, ["verus://1/b"]);
  });

  it("drops a link when nobody signs in in time", async function () {
    const { api, open, opened } = queue({ signedIn: false, maxWaitMs: 15 });

    open("verus://1/a");
    await wait(40);
    api.currentUser = "user";
    await wait(30);
    assert.deepStrictEqual(opened, []);
  });
});

describe("request windows need a signed-in profile", function () {
  it("refuses a generic request before any window when signed out", async function () {
    const { api, windows } = desktop({ signedIn: false });

    await assert.rejects(api.genericRequestUi.deeplink(genericLink(), ORIGIN), SIGNED_OUT);
    assert.strictEqual(windows.length, 0);
  });

  it("refuses a v1 login before any window when signed out", async function () {
    const { api, windows } = desktop({ signedIn: false });

    await assert.rejects(api.loginConsentUi.deeplink(loginLink(), ORIGIN), SIGNED_OUT);
    assert.strictEqual(windows.length, 0);
  });

  it("closes a window that finishes loading after the profile signed out", async function () {
    const { api, windows } = desktop();
    const startPlugin = api.startPlugin;
    api.startPlugin = (...args) => {
      api.currentUser = null;
      return startPlugin.apply(api, args);
    };

    api.genericRequestUi.deeplink(genericLink(), ORIGIN).catch(() => {});
    await wait(10);

    assert.strictEqual(windows.length, 1);
    assert.strictEqual(windows[0].closed, true);
    assert.strictEqual(api.consentWindows.pendingRequests.size, 0);
  });

  it("closes every request window when the profile signs out", async function () {
    const { api, windows } = desktop();
    const routes = new Map();
    api.setPost = (url, handler) => routes.set(url, handler);
    api.setGet = () => {};
    require("../routes/api/users")(api);

    api.genericRequestUi.deeplink(genericLink(), ORIGIN).catch(() => {});
    api.loginConsentUi.deeplink(loginLink(), ORIGIN).catch(() => {});
    await wait(10);
    assert.strictEqual(windows.length, 2);

    routes.get("/users/logout")({}, { send() {} });
    assert.strictEqual(api.currentUser, null);
    assert.deepStrictEqual(windows.map((window) => window.closed), [true, true]);
    await assert.rejects(api.genericRequestUi.deeplink(genericLink(), ORIGIN), SIGNED_OUT);
    assert.strictEqual(windows.length, 2);
  });
});
