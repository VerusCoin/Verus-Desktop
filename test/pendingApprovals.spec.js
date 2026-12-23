"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { describe, it } = require("node:test");
const {
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  AuthorizationCredential,
  CompactIAddressObject,
  GenericRequest,
  IdentityUpdateRequestDetails,
  IdentityUpdateRequestOrdinalVDXFObject,
  RecipientConstraint,
  toIAddress,
} = require("verus-typescript-primitives");

const USER = toIAddress("alice.VRSCTEST@", "VRSCTEST");
const APP = toIAddress("app.VRSCTEST@", "VRSCTEST");
const OTHER_APP = toIAddress("other.VRSCTEST@", "VRSCTEST");
const DELEGATE = toIAddress("delegate.app.VRSCTEST@", "VRSCTEST");
const BUCKET = toIAddress("bucket.VRSCTEST@", "VRSCTEST");
const appOf = { aa: APP, bb: APP, cc: OTHER_APP };
const value = (tag) => tag.repeat(40);

const chain = { confirmed: [], mempool: [], reads: [] };
const revisions = {};
const storage = { state: true, mine: new Set() };

const stub = (request, exports) => {
  const resolved = require.resolve(request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const real = require("verusid-ts-client");
stub("verusid-ts-client", {
  ...real,
  loadIdentityRevision: async (source, { identityID }) =>
    revisions[identityID] ?? { identity: { privateaddress: "zs1user" }, txid: "t", vout: 0 },
  loadCurrentIdentityContent: async () => ({
    revision: { identity: { contentmultimap: { [BUCKET]: chain.confirmed } } },
  }),
  decodeAppAuthorizationRecords: (entries) =>
    entries.map(({ credential, source }) => ({
      record: Object.assign(Object.create(AuthorizationCredential.prototype), { tag: credential.toString() }),
      source,
    })),
  resolveAppAuthorizationIdentities: async (source, record) => ({ appID: appOf[record.tag], delegateID: DELEGATE }),
  verifyAppAuthorizationStorageState: () => storage.state,
});
stub(path.join(__dirname, "../routes/api/utils/credentials/credentialBucket"), {
  credentialBucketOf: async () => ({ outerKey: BUCKET, extendedViewingKey: "zxviews" }),
});
const sealed = require("../routes/api/utils/credentials/sealedCredentials");
stub(path.join(__dirname, "../routes/api/utils/credentials/sealedCredentials"), {
  ...sealed,
  storedBytesOf: (entry) => Buffer.from(entry, "hex"),
  decryptAuthorizationCredentialValue: async (api, coin, bytes) => [
    { toBuffer: () => Buffer.from(bytes.toString("hex").slice(0, 2)) },
  ],
});

const routes = new Map();
const api = {
  native: {
    verusid: { generic: {} },
    getRpcInterface: () => ({ rpcRequestOverride: async () => ({}) }),
    get_identity_content: async (coin, identityID, options) => {
      chain.reads.push(options);
      return { identity: { contentmultimap: { [BUCKET]: chain.mempool } } };
    },
    validate_address: async (coin, address) => ({ ismine: storage.mine.has(address) }),
    get_identity: async (coin, identityID) => ({
      canspendfor: true,
      identity: { identityaddress: identityID, name: "alice", parent: toIAddress("VRSCTEST") },
    }),
  },
  setPost(route, handler) {
    routes.set(route, handler);
  },
};
const { appAuthorizationChecks } = require("../routes/api/utils/appAuthorization");
const { answerers, pendingChangesOf, storageControlled } = appAuthorizationChecks(api);
const { answerersNotice } = require("../routes/api/utils/appAuthorization");
require("../routes/api/native/verusid/generic/AppAuthorization/connectedApps").default(api);

const onChain = (confirmed, mempool) => {
  chain.confirmed = confirmed.map(value);
  chain.mempool = mempool.map(value);
};
const changes = () => pendingChangesOf("VRSCTEST", USER, APP, DELEGATE);
const previewRemoval = async () => {
  let sent;
  await routes.get("/native/verusid/generic/preview_remove_connected_app")(
    {
      api_header: { app_id: "VERUS_DESKTOP_MAIN", builtin: true },
      body: { chainTicker: "VRSCTEST", identity: USER, appID: APP, delegateID: DELEGATE },
    },
    { send: (body) => (sent = JSON.parse(body)) }
  );
  return sent;
};

describe("approvals waiting in the mempool", function () {
  it("sees nothing pending when the mempool adds nothing", async function () {
    onChain([], []);
    assert.deepStrictEqual(await changes(), { added: false, removed: false });

    onChain(["aa"], ["aa"]);
    assert.deepStrictEqual(await changes(), { added: false, removed: false });
  });

  it("sees an approval that is not confirmed yet", async function () {
    onChain([], ["aa"]);
    assert.deepStrictEqual(await changes(), { added: true, removed: false });
  });

  it("sees a second approval next to a confirmed one", async function () {
    onChain(["aa"], ["aa", "bb"]);
    assert.deepStrictEqual(await changes(), { added: true, removed: false });
  });

  it("sees a removal that is not confirmed yet", async function () {
    onChain(["aa"], []);
    assert.deepStrictEqual(await changes(), { added: false, removed: true });
  });

  it("ignores another app's approvals", async function () {
    onChain([], ["cc"]);
    assert.deepStrictEqual(await changes(), { added: false, removed: false });
  });

  it("reads the mempool with the daemon's mempool height", async function () {
    chain.reads.length = 0;
    onChain([], []);
    await changes();

    assert.deepStrictEqual(chain.reads, [{ heightend: -1, vdxfkey: BUCKET }]);
  });

  it("refuses to remove an app again while its removal is pending", async function () {
    onChain(["aa"], []);
    const sent = await previewRemoval();

    assert.strictEqual(sent.msg, "error");
    assert.match(sent.result, /Removing this app is already waiting for confirmation\./);
  });
});

const approvalPreview = ({ approved, pending }) => {
  const checks = require.resolve("../routes/api/utils/appAuthorization");
  const original = require.cache[checks];
  require.cache[checks] = {
    ...original,
    exports: {
      appAuthorizationChecks: () => ({
        revisionOf: async () => ({ txid: "t", vout: 0 }),
        delegateOf: async () => ({ delegate: { identityID: DELEGATE }, current: { txid: "t", vout: 0 } }),
        assertHandshakeAdmitted: async () => {},
        assertUserMayAct: async () => ({ identity: { name: "alice", parent: toIAddress("VRSCTEST") } }),
        currentApproval: async () => (approved ? { record: { data: { grantID: "grant" } } } : null),
        answerers: async () => ({ answerers: "any" }),
        pendingChangesOf: async () => pending,
      }),
    },
  };
  const routePath = require.resolve("../routes/api/native/verusid/generic/AppAuthorization/appAuthorization");
  delete require.cache[routePath];
  const routeApi = { native: { verusid: { generic: {}, identity: {} } }, genericRequestUi: {}, setPost() {} };
  require(routePath).default(routeApi);
  require.cache[checks] = original;

  const request = { appOrDelegatorID: { toIAddress: () => APP } };
  return () => routeApi.native.verusid.generic.preview_app_authorization("VRSCTEST", request, USER);
};

describe("approving an app while a change is waiting", function () {
  it("answers an approved app without a new update", async function () {
    const preview = approvalPreview({ approved: true, pending: { added: false, removed: false } });

    assert.deepStrictEqual(await preview(), { approved: true });
  });

  it("refuses while the app's removal is waiting for confirmation", async function () {
    const preview = approvalPreview({ approved: true, pending: { added: false, removed: true } });

    await assert.rejects(preview(), /Removing this app is waiting for confirmation\. Try again after the next block\./);
  });

  it("refuses while an approval is waiting for confirmation", async function () {
    const preview = approvalPreview({ approved: false, pending: { added: true, removed: false } });

    await assert.rejects(preview(), /This approval is waiting for confirmation\. Try again after the next block\./);
  });
});

const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");
const BOB = toIAddress("bob.VRSCTEST@", "VRSCTEST");
const CAROL = toIAddress("carol.VRSCTEST@", "VRSCTEST");

const known = (name, identityaddress, privateaddress) => {
  revisions[identityaddress] = {
    fullyqualifiedname: name,
    identity: { identityaddress, systemid: ROOT_SYSTEM_ID, parent: ROOT_SYSTEM_ID, ...(privateaddress ? { privateaddress } : {}) },
    txid: "t",
    vout: 0,
  };
};
known("alice.VRSCTEST@", USER, "zs1alice");
known("bob.VRSCTEST@", BOB);
known("carol.VRSCTEST@", CAROL);

const requestOf = (...details) =>
  new GenericRequest({ details, flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET) });
const signIn = (recipientConstraints) =>
  new AuthenticationRequestOrdinalVDXFObject({
    data: new AuthenticationRequestDetails(recipientConstraints ? { recipientConstraints } : {}),
  });
const requiredID = (address) =>
  new RecipientConstraint({ type: RecipientConstraint.REQUIRED_ID, identity: CompactIAddressObject.fromAddress(address) });
const appKeys = () => new AppEncryptionRequestOrdinalVDXFObject({ data: new AppEncryptionRequestDetails({}) });
const update = (name) =>
  new IdentityUpdateRequestOrdinalVDXFObject({
    data: IdentityUpdateRequestDetails.fromCLIJson({ name, parent: toIAddress("VRSCTEST") }, {}),
  });
const pick = (request) => answerers("VRSCTEST", request, [USER, BOB, CAROL]);

describe("who the picker lists", function () {
  it("lists everyone for a plain sign-in", async function () {
    assert.deepStrictEqual(await pick(requestOf(signIn())), { answerers: "any", notice: null });
  });

  it("lists only the identity a sign-in names", async function () {
    assert.deepStrictEqual(await pick(requestOf(signIn([requiredID(BOB)]))), {
      answerers: [BOB],
      notice: "This request must be answered by bob.VRSCTEST@.",
    });
  });

  it("refuses when no identity in the wallet is the named one", async function () {
    const stranger = toIAddress("stranger.VRSCTEST@", "VRSCTEST");

    await assert.rejects(pick(requestOf(signIn([requiredID(stranger)]))), /No identity in this wallet is one this request can be answered by\./);
  });

  it("lists only the identity an update changes", async function () {
    assert.deepStrictEqual(await pick(requestOf(update("carol"))), {
      answerers: [CAROL],
      notice: "This request must be answered by carol.VRSCTEST@.",
    });
  });

  it("refuses an update of an identity the wallet does not hold", async function () {
    await assert.rejects(pick(requestOf(update("stranger"))), /No identity in this wallet is one this request can be answered by\./);
  });

  it("counts the identities left out for having no private address", async function () {
    assert.deepStrictEqual(await pick(requestOf(signIn(), appKeys())), {
      answerers: [USER],
      notice: "2 other identities have no private address, which this request needs.",
    });
  });

  it("names the identities that approved the app", function () {
    assert.strictEqual(
      answerersNotice("delegated", ["alice.VRSCTEST@"], 0),
      "Only alice.VRSCTEST@ approved this app, so only alice.VRSCTEST@ can answer."
    );
    assert.strictEqual(
      answerersNotice("delegated", ["alice.VRSCTEST@", "bob.VRSCTEST@"], 1),
      "Only identities that approved this app can answer: alice.VRSCTEST@, bob.VRSCTEST@. " +
        "1 other identity has no private address, which this request needs."
    );
  });

  it("says nothing extra when several identities may approve", function () {
    assert.strictEqual(answerersNotice("handshake", ["alice.VRSCTEST@", "bob.VRSCTEST@"], 0), null);
    assert.strictEqual(
      answerersNotice("handshake", ["alice.VRSCTEST@"], 0),
      "Only alice.VRSCTEST@ can approve this app from this wallet."
    );
  });
});

describe("storage an app approval may use", function () {
  const { normalizeIdentityKeyID } = real;
  const WALLET_KEY = "RU7kCuuX8AbKyYfeQ3kJEnpedwmBETTzwk";
  const APP_KEY = "RCacvMSqSGwMMdZrE9WiRuDdWNL6q41kmw";
  const STORAGE = toIAddress("namesbond.VRSCTEST@", "VRSCTEST");
  const AUTHORITY = toIAddress("mynameisjeff.VRSCTEST@", "VRSCTEST");

  const identity = (identityaddress, { keys, revoker = identityaddress, flags = 0 }) => ({
    status: "active",
    blockheight: 10,
    identity: {
      identityaddress,
      primaryaddresses: keys,
      minimumsignatures: 1,
      flags,
      revocationauthority: revoker,
      recoveryauthority: revoker,
    },
    txid: "t",
    vout: 0,
  });
  const arrange = ({ storageKeys = [WALLET_KEY, APP_KEY], revoker = AUTHORITY, authorityKeys = [WALLET_KEY], mine = [WALLET_KEY, APP_KEY], state = true } = {}) => {
    revisions[STORAGE] = identity(STORAGE, { keys: storageKeys, revoker });
    revisions[AUTHORITY] = identity(AUTHORITY, { keys: authorityKeys });
    storage.mine = new Set(mine);
    storage.state = state;
  };
  const allowed = (storageSystemID) =>
    storageControlled("VRSCTEST", { data: { storageID: STORAGE, storageSystemID } }, [normalizeIdentityKeyID(APP_KEY)]);

  it("allows storage with a wallet key and another identity as its authority", async function () {
    arrange();
    assert.strictEqual(await allowed(), true);
  });

  it("refuses storage that revokes or recovers itself", async function () {
    arrange({ revoker: STORAGE });
    assert.strictEqual(await allowed(), false);
  });

  it("refuses storage whose only wallet key is the app's", async function () {
    arrange({ mine: [APP_KEY] });
    assert.strictEqual(await allowed(), false);
  });

  it("refuses storage whose authority this wallet does not fully hold", async function () {
    arrange({ authorityKeys: [APP_KEY], mine: [WALLET_KEY] });
    assert.strictEqual(await allowed(), false);
  });

  it("refuses storage on another chain or no longer in its approved state", async function () {
    arrange();
    assert.strictEqual(await allowed(toIAddress("VRSC")), false);
    arrange({ state: false });
    assert.strictEqual(await allowed(), false);
  });
});
