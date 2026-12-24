"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { describe, it } = require("node:test");
const { ContentMultiMapRemoveKey, toIAddress } = require("verus-typescript-primitives");
const { ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const USER = toIAddress("alice.VRSCTEST@", "VRSCTEST");
const OTHER = toIAddress("bob.VRSCTEST@", "VRSCTEST");
const NO_ZADDRESS = toIAddress("carol.VRSCTEST@", "VRSCTEST");
const APP = toIAddress("app.VRSCTEST@", "VRSCTEST");
const DELEGATE = toIAddress("delegate.app.VRSCTEST@", "VRSCTEST");
const BUCKET = toIAddress("bucket.VRSCTEST@", "VRSCTEST");
const MAIN = { app_id: "VERUS_DESKTOP_MAIN", builtin: true };
const OTHER_CHAIN = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";

const stored = (tag) => ({ outerKey: BUCKET, storedValue: Buffer.from(tag.repeat(40), "hex") });
const recorded = (tag) => ({ source: stored(tag), record: { data: { grantID: tag.repeat(32) } } });
const grant = (tag, app = APP) => ({
  entry: recorded(tag),
  identities: {
    appID: app,
    delegateID: DELEGATE,
    delegator: { fullyqualifiedname: "app.VRSCTEST@" },
    delegate: { fullyqualifiedname: "delegate.app.VRSCTEST@" },
  },
});

const loadRoutes = ({ connections = {}, pending = { added: false, removed: false } } = {}) => {
  const checks = path.join(__dirname, "../routes/api/utils/appAuthorization");
  const resolved = require.resolve(checks);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: {
      appAuthorizationChecks: () => ({
        connectionsOf: async (coin, identityID) => {
          const found = connections[identityID];
          if (found instanceof Error) throw found;
          return found ?? { grants: [], bindings: [], unreadable: [] };
        },
        pendingChangesOf: async () => pending,
      }),
    },
  };
  const appsPath = require.resolve("../routes/api/native/verusid/generic/AppAuthorization/connectedApps");
  delete require.cache[appsPath];

  const routes = new Map();
  const sent = [];
  const api = {
    native: {
      verusid: { generic: {} },
      callDaemon: async (coin, method) => {
        if (method === "listidentities") {
          return [
            { identity: { identityaddress: USER, name: "alice", privateaddress: "zs1a" } },
            { identity: { identityaddress: OTHER, name: "bob", privateaddress: "zs1b" } },
            { identity: { identityaddress: NO_ZADDRESS, name: "carol" } },
          ];
        }
        if (method === "decoderawtransaction") return { vout: [{}, {}] };
        return null;
      },
      get_identity: async (coin, identityID) => ({
        canspendfor: true,
        identity: { identityaddress: identityID, name: "alice", parent: toIAddress("VRSCTEST") },
      }),
      update_identity: async (coin, json, returnTx) => {
        if (returnTx) return "00";
        sent.push(json);
        return "ab".repeat(32);
      },
    },
    setPost(route, handler) {
      routes.set(route, handler);
    },
  };
  require(appsPath).default(api);

  const call = async (route, body, header = MAIN) => {
    let reply;
    await routes.get(`/native/verusid/generic/${route}`)(
      { body, api_header: header },
      { send: (value) => (reply = JSON.parse(value)) }
    );
    return reply;
  };

  return { call, sent };
};

const removal = { chainTicker: ROOT_SYSTEM_NAME, identity: USER, appID: APP, delegateID: DELEGATE };

describe("connected apps", function () {
  it("lists each approved app once per identity, with what could not be read", async function () {
    const { call } = loadRoutes({
      connections: {
        [USER]: { grants: [grant("aa"), grant("bb"), { entry: recorded("cc"), identities: null }], bindings: [], unreadable: [{}] },
        [OTHER]: new Error("Failed to generate credential key"),
      },
    });
    const { msg, result } = await call("list_connected_apps", {});

    assert.strictEqual(msg, "success");
    assert.strictEqual(result.chainTicker, ROOT_SYSTEM_NAME);
    const [alice, bob] = result.identities;
    assert.deepStrictEqual(alice.apps, [
      { appID: APP, appName: "app.VRSCTEST@", delegateID: DELEGATE, delegateName: "delegate.app.VRSCTEST@", storage: [] },
    ]);
    assert.strictEqual(alice.problems.length, 2);
    assert.deepStrictEqual(bob.apps, []);
    assert.match(bob.problems[0], /Failed to generate credential key/);
    assert.strictEqual(result.identities.some(({ identityID }) => identityID === NO_ZADDRESS), false);
  });

  it("answers only the main window, on Desktop's chain", async function () {
    const { call } = loadRoutes();

    assert.strictEqual((await call("list_connected_apps", {}, { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true })).msg, "error");
    assert.strictEqual((await call("list_connected_apps", { chainTicker: OTHER_CHAIN })).msg, "error");
  });

  it("shows the network fee before removing", async function () {
    const { call } = loadRoutes({ connections: { [USER]: { grants: [grant("aa")], bindings: [], unreadable: [] } } });
    const { result } = await call("preview_remove_connected_app", removal);

    assert.strictEqual(result.removed, false);
    assert.strictEqual(result.label, "Set by the daemon when sent");
  });

  it("removes every record of that app and delegate in one update", async function () {
    const { call, sent } = loadRoutes({
      connections: { [USER]: { grants: [grant("aa"), grant("bb"), grant("cc", DELEGATE)], bindings: [], unreadable: [] } },
    });
    const { result: preview } = await call("preview_remove_connected_app", removal);
    const { result } = await call("remove_connected_app", { ...removal, networkFee: preview.label });

    assert.strictEqual(result.txid, "ab".repeat(32));
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].name, "alice@");
    assert.strictEqual(sent[0].contentmultimap[ContentMultiMapRemoveKey.vdxfid].length, 2);
  });

  it("refuses a removal whose network fee changed", async function () {
    const { call, sent } = loadRoutes({ connections: { [USER]: { grants: [grant("aa")], bindings: [], unreadable: [] } } });
    const reply = await call("remove_connected_app", { ...removal, networkFee: `1 ${ROOT_SYSTEM_NAME}` });

    assert.match(reply.result, /The network fee changed/);
    assert.strictEqual(sent.length, 0);
  });

  it("has nothing to remove for an app that is not connected", async function () {
    const { call, sent } = loadRoutes();

    assert.deepStrictEqual((await call("remove_connected_app", { ...removal, networkFee: "x" })).result, { txid: null });
    assert.deepStrictEqual((await call("preview_remove_connected_app", removal)).result, { removed: true });
    assert.strictEqual(sent.length, 0);
  });

  it("refuses a removal without an app", async function () {
    const { call } = loadRoutes();

    assert.match((await call("remove_connected_app", { chainTicker: ROOT_SYSTEM_NAME, identity: USER })).result, /Choose the app to remove/);
  });

  it("refuses to remove an app twice while the first removal is pending", async function () {
    const { call, sent } = loadRoutes({
      connections: { [USER]: { grants: [grant("aa")], bindings: [], unreadable: [] } },
      pending: { added: false, removed: true },
    });

    assert.match((await call("remove_connected_app", { ...removal, networkFee: "x" })).result, /already waiting for confirmation/);
    assert.strictEqual(sent.length, 0);
  });
});
