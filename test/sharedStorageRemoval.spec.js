"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { ContentMultiMapRemoveKey, toBase58Check, toIAddress } = require("verus-typescript-primitives");
const { ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const CONNECTED_APPS = "../routes/api/native/verusid/generic/AppAuthorization/connectedApps";
const STORAGE_APPROVAL = "../routes/api/native/verusid/generic/AppAuthorization/storageApproval";
const CHECKS = "../routes/api/utils/appAuthorization";

const USER = toIAddress(`alice.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const APP = toIAddress(`app.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const D1 = toIAddress(`d1.app.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const D2 = toIAddress(`d2.app.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const STORAGE = toIAddress(`namesbond.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const BUCKET = toIAddress(`bucket.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const OTHER_SYSTEM = toIAddress(`other.${ROOT_SYSTEM_NAME}@`, ROOT_SYSTEM_NAME);
const STORAGE_NAME = `namesbond.${ROOT_SYSTEM_NAME}@`;
const WALLET_KEY = toBase58Check(Buffer.alloc(20, 7), 60);
const APP_KEY_ONE = toBase58Check(Buffer.alloc(20, 8), 60);
const APP_KEY_TWO = toBase58Check(Buffer.alloc(20, 9), 60);
const MAIN = { api_header: { app_id: "VERUS_DESKTOP_MAIN", builtin: true } };
const FEE_SET_BY_DAEMON = "Set by the daemon when sent";

const record = (tag) => ({
  source: { outerKey: BUCKET, storedValue: Buffer.from(tag.repeat(40), "hex") },
  record: { data: { grantID: tag.repeat(32) } },
});
const grant = (tag, delegateID) => ({
  entry: record(tag),
  identities: {
    appID: APP,
    delegateID,
    delegator: { fullyqualifiedname: "app@" },
    delegate: { fullyqualifiedname: delegateID },
  },
});
const binding = (tag, grantTag, storageSystemID) => {
  const bound = record(tag);
  bound.record.data = { grantID: grantTag.repeat(32), storageID: STORAGE, storageSystemID };
  return bound;
};

const INSTANCE = { appID: APP, delegateID: D1 };
const SHARED = { storageID: STORAGE };

const world = ({
  storageKeys = [WALLET_KEY, APP_KEY_ONE, APP_KEY_TWO],
  mine = [WALLET_KEY],
  system,
  grants = [grant("aa", D1), grant("bb", D2), grant("cc", D2)],
  mempoolBindings,
} = {}) => {
  const bindings = [binding("dd", "aa", system), binding("ee", "bb", system)];
  const checks = require.resolve(CHECKS);
  require.cache[checks] = {
    id: checks,
    filename: checks,
    loaded: true,
    exports: {
      appAuthorizationChecks: () => ({
        connectionsOf: async (coin, id, mempool) => ({
          grants,
          bindings: mempool && mempoolBindings ? mempoolBindings : bindings,
          unreadable: [],
        }),
        pendingChangesOf: async () => ({ added: false, removed: false }),
        revisionOf: async (id) => ({ fullyqualifiedname: id === STORAGE ? STORAGE_NAME : id }),
        walletKeysOf: async (coin, revision) =>
          new Set(revision.identity.primaryaddresses.filter((key) => mine.includes(key))),
      }),
    },
  };
  for (const path of [CONNECTED_APPS, STORAGE_APPROVAL]) delete require.cache[require.resolve(path)];

  const routes = new Map();
  const sent = [];
  const api = {
    native: {
      verusid: { generic: {} },
      async callDaemon(coin, method) {
        if (method === "getidentity") {
          return {
            status: "active",
            identity: {
              name: "namesbond",
              parent: ROOT_SYSTEM_ID,
              identityaddress: STORAGE,
              primaryaddresses: storageKeys,
              minimumsignatures: 1,
            },
          };
        }
        if (method === "listidentities") {
          return [{ identity: { identityaddress: USER, name: "alice", privateaddress: "zs1a" } }];
        }
        if (method === "decoderawtransaction") return { vout: [{}, {}] };
        return null;
      },
      get_identity: async (coin, id) => ({
        canspendfor: true,
        identity: { identityaddress: id, name: "alice", parent: ROOT_SYSTEM_ID },
      }),
      async update_identity(coin, json, returnTx) {
        if (returnTx) return "00";
        sent.push(json);
        return String(sent.length).repeat(64);
      },
    },
    setPost: (url, handler) => routes.set(url, handler),
  };
  require(CONNECTED_APPS).default(api);

  const call = async (name, body, caller = MAIN) => {
    let out;
    await routes.get(`/native/verusid/generic/${name}`)(
      { ...caller, body: { chainTicker: ROOT_SYSTEM_NAME, ...body } },
      { send: (value) => (out = JSON.parse(value)) }
    );
    return out;
  };
  const preview = (target) => call("preview_remove_connected_app", { identity: USER, ...target });
  const remove = (target, networkFee) =>
    call("remove_connected_app", { identity: USER, ...target, networkFee });
  const removalsIn = (json) => json.contentmultimap?.[ContentMultiMapRemoveKey.vdxfid]?.length;

  return { call, preview, remove, removalsIn, sent };
};

describe("connected apps with shared storage", function () {
  it("lists each instance with its storage, and each storage with its apps", async function () {
    const { call } = world();
    const [shown] = (await call("list_connected_apps", {})).result.identities;

    assert.deepStrictEqual(
      shown.apps.map((app) => [app.delegateID, app.storage.map((storage) => storage.name)]),
      [
        [D1, [STORAGE_NAME]],
        [D2, [STORAGE_NAME]],
      ]
    );
    assert.deepStrictEqual(
      shown.storage.map((storage) => [storage.identityID, storage.name, storage.apps.length]),
      [[STORAGE, STORAGE_NAME, 1]]
    );
  });

  it("still lists storage whose approval is already revoked", async function () {
    const { call } = world({ storageKeys: [WALLET_KEY, APP_KEY_ONE], grants: [grant("cc", D2)] });
    const [shown] = (await call("list_connected_apps", {})).result.identities;

    assert.deepStrictEqual(shown.apps.map((app) => [app.delegateID, app.storage]), [[D2, []]]);
    assert.deepStrictEqual(
      shown.storage.map((storage) => [storage.name, storage.apps.length]),
      [[STORAGE_NAME, 0]]
    );
  });
});

describe("revoking an instance", function () {
  it("removes the approval and leaves the storage as it is", async function () {
    const { preview, remove, removalsIn, sent } = world();
    const shown = await preview(INSTANCE);

    assert.deepStrictEqual(shown.result, {
      removed: false,
      storageUpdates: 0,
      fees: null,
      label: FEE_SET_BY_DAEMON,
    });
    assert.strictEqual((await remove(INSTANCE, shown.result.label)).msg, "success");
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].name, "alice@");
    assert.strictEqual(sent[0].primaryaddresses, undefined);
    assert.strictEqual(removalsIn(sent[0]), 1);
  });
});

describe("removing app access to shared storage", function () {
  it("drops the app keys from the storage, then removes every record that uses it", async function () {
    const { preview, remove, removalsIn, sent } = world();
    const shown = await preview(SHARED);

    assert.deepStrictEqual(shown.result, {
      removed: false,
      storageUpdates: 1,
      fees: null,
      label: FEE_SET_BY_DAEMON,
    });
    assert.strictEqual((await remove(SHARED, shown.result.label)).msg, "success");
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[0].name, "namesbond@");
    assert.deepStrictEqual(sent[0].primaryaddresses, [WALLET_KEY]);
    assert.strictEqual(sent[1].name, "alice@");
    assert.strictEqual(removalsIn(sent[1]), 4);
  });

  it("removes the storage records left behind by an approval that was revoked first", async function () {
    const { preview, remove, removalsIn, sent } = world({
      storageKeys: [WALLET_KEY, APP_KEY_ONE],
      grants: [grant("cc", D2)],
    });
    const shown = await preview(SHARED);

    assert.strictEqual(shown.result.storageUpdates, 1);
    assert.strictEqual((await remove(SHARED, shown.result.label)).msg, "success");
    assert.deepStrictEqual(sent[0].primaryaddresses, [WALLET_KEY]);
    assert.strictEqual(removalsIn(sent[1]), 2);
  });

  it("sends nothing when the network fee changed", async function () {
    const { remove, sent } = world();

    for (const fee of ["0.1 VRSCTEST", undefined, null, ""]) {
      const answer = await remove(SHARED, fee);

      assert.strictEqual(answer.msg, "error");
      assert.match(answer.result, /The network fee changed\. Review the removal again\./);
    }
    assert.deepStrictEqual(sent, []);
  });

  it("refuses a second removal while the first waits for a block", async function () {
    const { preview, remove, sent } = world({ storageKeys: [WALLET_KEY], mempoolBindings: [] });
    const waiting = /Removing app access to this storage is already waiting for confirmation\./;

    assert.match((await preview(SHARED)).result, waiting);
    assert.match((await remove(SHARED, FEE_SET_BY_DAEMON)).result, waiting);
    assert.deepStrictEqual(sent, []);
  });

  it("refuses storage this wallet holds no key on", async function () {
    const { preview, remove, sent } = world({ storageKeys: [APP_KEY_ONE, APP_KEY_TWO], mine: [] });
    const noKey = /This wallet cannot update \S+ with its own keys, so app access to it cannot be removed here\./;

    assert.match((await preview(SHARED)).result, noKey);
    assert.match((await remove(SHARED, FEE_SET_BY_DAEMON)).result, noKey);
    assert.deepStrictEqual(sent, []);
  });

  it("refuses storage on another chain", async function () {
    const { preview, remove, sent } = world({
      storageKeys: [WALLET_KEY, APP_KEY_ONE],
      system: OTHER_SYSTEM,
    });
    const otherChain = /is on another chain, so Verus Desktop cannot remove app access to it\. Take it back in Verus Mobile\./;

    assert.match((await preview(SHARED)).result, otherChain);
    assert.match((await remove(SHARED, FEE_SET_BY_DAEMON)).result, otherChain);
    assert.deepStrictEqual(sent, []);
  });

  it("has nothing to remove for storage this identity never shared", async function () {
    const { preview, remove, sent } = world({ storageKeys: [WALLET_KEY, APP_KEY_ONE] });

    assert.deepStrictEqual((await preview({ storageID: USER })).result, { removed: true });
    assert.deepStrictEqual((await remove({ storageID: USER }, FEE_SET_BY_DAEMON)).result, { txid: null });
    assert.deepStrictEqual(sent, []);
  });

  it("answers only the main window", async function () {
    const { call, sent } = world();
    const consent = { api_header: { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true } };

    for (const name of ["list_connected_apps", "preview_remove_connected_app", "remove_connected_app"]) {
      const answer = await call(name, { identity: USER, ...SHARED, networkFee: FEE_SET_BY_DAEMON }, consent);

      assert.strictEqual(answer.msg, "error");
      assert.match(answer.result, /Only the Verus Desktop window can use this route\./);
    }
    assert.deepStrictEqual(sent, []);
  });
});
