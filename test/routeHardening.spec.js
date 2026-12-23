"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const BN = require("bn.js");
const {
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  AppEncryptionResponseDetails,
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  AuthenticationResponseDetails,
  AuthenticationResponseOrdinalVDXFObject,
  CompactIAddressObject,
  ContentMultiMapRemoveKey,
  Credential,
  DATA_TYPE_OBJECT_CREDENTIAL,
  DataDescriptor,
  GenericRequest,
  GenericResponse,
  Identity,
  IDENTITY_CREDENTIAL,
  IDENTITY_CREDENTIAL_PLAINLOGIN,
  IdentityScript,
  IdentityUpdateRequestDetails,
  R_ADDR_VERSION,
  SaplingExtendedSpendingKey,
  SaplingExtendedViewingKey,
  SaplingPaymentAddress,
  toBase58Check,
  toIAddress,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { createApiAuthorizationRequest } = require("../routes/api/native/irreversibleActionPolicy");
const { nativeChainFromPayload } = require("../routes/api/native/protectedActionExecution");
const { ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const CHAIN = "VRSCTEST";
const USER_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const APP_ID = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
const PRIMARY = "RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF";
const SECOND_PRIMARY = toBase58Check(Buffer.alloc(20, 5), R_ADDR_VERSION);
const USER_ZADDRESS =
  "zs1anxaua04mnl7dz2mjpflhw0mt73uxy9rjac53lgduk02kh3lnf0hxufk9d76j5uep5j55f5h5rk";
const SEAL_ADDRESS = new SaplingPaymentAddress({
  d: Buffer.alloc(11, 1),
  pkD: Buffer.alloc(32, 2),
});

const MAIN = Object.freeze({
  callerBuiltin: true,
  callerAppId: "VERUS_DESKTOP_MAIN",
  irreversibleAuthorizationEnabled: true,
});
const CONSENT = Object.freeze({ ...MAIN, callerAppId: "VERUS_LOGIN_CONSENT_UI" });
const OTHER_PLUGIN = Object.freeze({ ...MAIN, callerAppId: "VERUS_PBAAS_VISUALIZER" });
const CONSENT_SESSION = Object.freeze({ ...CONSENT, loginConsentSessionAvailable: true });
const CONSENT_HEADER = Object.freeze({ app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true });

// Well-formed test keys, so the real primitives parse them.
const testKey = (KeyClass) => {
  const key = new KeyClass();
  key.fromBuffer(Buffer.alloc(169, 3));
  return key.toKeyString(true);
};
const APP_VIEWING_KEY = testKey(SaplingExtendedViewingKey);
const APP_SPENDING_KEY = testKey(SaplingExtendedSpendingKey);

const SEALED = new DataDescriptor({
  flags: DataDescriptor.FLAG_ENCRYPTED_DATA,
  objectdata: Buffer.alloc(48, 3),
  epk: Buffer.alloc(32, 9),
}).toJson();

// Loads a route module against a fake Desktop API and records the HTTP routes it registers.
const load = (path, native = {}, extra = {}) => {
  const posts = new Map();
  const api = {
    native: { verusid: { generic: {}, identity: {}, login: {} }, ...native },
    setPost(url, handler, forceEncryption) {
      posts.set(url, { handler, forceEncryption });
    },
    ...extra,
  };
  const loaded = require(path);
  (loaded.default || loaded)(api);
  return { api, posts };
};

const callRoute = async (posts, url, body, apiHeader) => {
  let sent;
  await posts.get(url).handler(
    { body, api_header: apiHeader },
    { send(value) { sent = JSON.parse(value); } }
  );
  return sent;
};

const appKeysJson = ({ seal = true, spendingKey = false } = {}) => {
  const detail = new AppEncryptionRequestDetails({
    flags: new BN(0),
    encryptResponseToAddress: seal ? SEAL_ADDRESS : undefined,
    derivationNumber: new BN(4),
    requestID: CompactIAddressObject.fromAddress(USER_ID),
  });
  if (spendingKey) detail.flags = detail.flags.or(AppEncryptionRequestDetails.FLAG_RETURN_ESK);
  // As it arrives over HTTP: JSON, without undefined fields.
  return JSON.parse(JSON.stringify(detail.toJson()));
};

describe("routes that must stay internal", function () {
  const cases = [
    ["../routes/api/native/updateIdentity", "/native/update_identity", "update_identity"],
    ["../routes/api/native/zgetencryptionaddress", "/native/z_get_encryption_address", "z_get_encryption_address"],
    ["../routes/api/native/decryptdata", "/native/decrypt_data", "decrypt_data"],
  ];

  for (const [path, route, fn] of cases) {
    it(`${fn} is a Desktop function with no HTTP route`, function () {
      const { api, posts } = load(path);

      assert.strictEqual(posts.has(route), false);
      assert.strictEqual(typeof api.native[fn], "function");
    });
  }

});

describe("secrets stay out of the logs", function () {
  const recordCalls = () => {
    const calls = [];
    return {
      calls,
      async callDaemon(coin, cmd, params, options) {
        calls.push({ cmd, options });
        return { mmrdescriptor_encrypted: { datadescriptors: [SEALED] } };
      },
    };
  };

  it("decrypt_data redacts its keys and the decrypted result", async function () {
    const daemon = recordCalls();
    const { api } = load("../routes/api/native/decryptdata", { callDaemon: daemon.callDaemon });

    await api.native.decrypt_data(CHAIN, { evk: "zxviews-secret" });
    assert.deepStrictEqual(daemon.calls, [{ cmd: "decryptdata", options: { redactLogs: true } }]);
  });

  it("sign_data passes callDaemon options through", async function () {
    const daemon = recordCalls();
    const { api } = load("../routes/api/native/signdata", { callDaemon: daemon.callDaemon });

    await api.native.sign_data(CHAIN, { address: USER_ID, message: "hi" }, { redactLogs: true });
    await api.native.sign_data(CHAIN, { address: USER_ID, message: "hi" });
    assert.deepStrictEqual(daemon.calls.map((call) => call.options), [{ redactLogs: true }, undefined]);
  });

  it("get_vdxf_id and update_identity pass callDaemon options through", async function () {
    const daemon = recordCalls();
    const { api } = load("../routes/api/native/getVdxfId", { callDaemon: daemon.callDaemon });
    load("../routes/api/native/updateIdentity", { callDaemon: daemon.callDaemon }, { native: api.native });

    await api.native.get_vdxf_id(CHAIN, "vrsc::identity.credential", { uint256: "4".repeat(64) }, { redactLogs: true });
    await api.native.update_identity(CHAIN, { name: "sub" }, true, false, undefined, undefined, { redactLogs: true });
    await api.native.update_identity(CHAIN, { name: "sub" });
    assert.deepStrictEqual(daemon.calls, [
      { cmd: "getvdxfid", options: { redactLogs: true } },
      { cmd: "updateidentity", options: { redactLogs: true } },
      { cmd: "updateidentity", options: undefined },
    ]);
  });
});

describe("app keys only leave Desktop sealed", function () {
  const USER_NAME = `user.${ROOT_SYSTEM_NAME}@`;
  const NATIVE_USER = toIAddress(USER_NAME, ROOT_SYSTEM_NAME);
  const signed = (details) =>
    new GenericRequest({
      details,
      signature: new VerifiableSignatureData({
        version: VerifiableSignatureData.DEFAULT_VERSION,
        systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
        identityID: CompactIAddressObject.fromAddress(APP_ID),
        signatureAsVch: Buffer.alloc(65, 1),
      }),
      flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
    });
  const createApi = () => {
    const sealedTo = [];
    const claim = { request: signed([]), consume() {}, release() {} };
    const { posts } = load("../routes/api/native/verusid/generic/AppEncryption/executeAppEncryptionRequest", {
      async get_identity() {
        return {
          fullyqualifiedname: USER_NAME,
          identity: { identityaddress: NATIVE_USER, privateaddress: USER_ZADDRESS, systemid: ROOT_SYSTEM_ID },
        };
      },
      async z_get_encryption_address(coin, args) {
        return {
          address: SEAL_ADDRESS.toAddressString(),
          extendedviewingkey: APP_VIEWING_KEY,
          ivk: "4".repeat(64),
          ...(args.returnsecret ? { extendedspendingkey: APP_SPENDING_KEY } : {}),
        };
      },
      async sign_data(coin, params) {
        const keys = new AppEncryptionResponseDetails();
        keys.fromBuffer(Buffer.from(params.messagehex, "hex"));
        sealedTo.push({
          identity: params.address,
          zaddress: params.encrypttoaddress,
          hasSpendingKey: keys.extendedSpendingKey != null,
        });
        return { mmrdescriptor_encrypted: { datadescriptors: [SEALED] } };
      },
    }, { genericRequestUi: { beginCallerDetail: () => claim } });
    return { posts, sealedTo };
  };
  const ROUTE = "/native/verusid/generic/execute_app_encryption_request";
  const body = (detailJSON) => ({ chainTicker: CHAIN, detailJSON, fromID: NATIVE_USER, toID: APP_ID });

  it("seals the keys to the request's own address and returns only the sealed data", async function () {
    const { posts, sealedTo } = createApi();

    const result = await callRoute(posts, ROUTE, body(appKeysJson({ spendingKey: true })), CONSENT_HEADER);

    assert.deepStrictEqual(result, { msg: "success", result: SEALED });
    assert.deepStrictEqual(sealedTo, [
      { identity: NATIVE_USER, zaddress: SEAL_ADDRESS.toAddressString(), hasSpendingKey: true },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /secret-extended-key|zxviewtestsapling/);
  });

  it("derives keys for the consent window only on Desktop's chain", async function () {
    const { posts, sealedTo } = createApi();
    const other = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";

    const result = await callRoute(
      posts,
      ROUTE,
      { ...body(appKeysJson()), chainTicker: other },
      { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true }
    );

    assert.match(result.result, new RegExp(`This app keys request is for ${other}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}`));
    assert.strictEqual(sealedTo.length, 0);
  });

  it("refuses a request with no address to seal the keys to when it opens", function () {
    const { assertSupportedRequest } = require("../routes/api/utils/genericRequest");
    const request = signed([
      new AuthenticationRequestOrdinalVDXFObject({
        data: new AuthenticationRequestDetails({ requestID: CompactIAddressObject.fromAddress(APP_ID) }),
      }),
      new AppEncryptionRequestOrdinalVDXFObject({
        data: AppEncryptionRequestDetails.fromJson(appKeysJson({ seal: false })),
      }),
    ]);

    assert.throws(() => assertSupportedRequest(request), /must specify encryptResponseToAddress/);
  });
});

describe("identity update requests keep Desktop able to sign", function () {
  const CURRENT_TXID = "ab".repeat(32);
  const HEIGHT = 1000;
  const IDENTITY_SCRIPT = IdentityScript.fromIdentity(
    Identity.fromJson({
      version: 3,
      flags: 0,
      name: "sub",
      parent: APP_ID,
      systemid: ROOT_SYSTEM_ID,
      identityaddress: USER_ID,
      primaryaddresses: [PRIMARY],
      minimumsignatures: 1,
      revocationauthority: USER_ID,
      recoveryauthority: USER_ID,
      timelock: 0,
    })
  )
    .toBuffer()
    .toString("hex");
  const FEE = `0.0001 ${ROOT_SYSTEM_NAME}`;

  const createApi = ({ current = {}, canspendfor = true, outputs = 1 } = {}) => {
    const updates = [];
    const daemonCalls = [];
    const logOptions = [];
    const { api } = load("../routes/api/native/verusid/identity/executeIdentityUpdateRequest", {
      async get_identity() {
        return {
          txid: CURRENT_TXID,
          canspendfor,
          identity: {
            identityaddress: USER_ID,
            primaryaddresses: [PRIMARY],
            minimumsignatures: 1,
            privateaddress: USER_ZADDRESS,
            ...current,
          },
        };
      },
      async z_get_encryption_address() {
        return { address: USER_ZADDRESS, ivk: "4".repeat(64), extendedviewingkey: "zxviews" };
      },
      async sign_data(coin, params, options) {
        logOptions.push(["sign_data", options]);
        return { mmrdescriptor_encrypted: { datadescriptors: [SEALED] } };
      },
      async get_vdxf_id(coin, uri, data, options) {
        logOptions.push(["get_vdxf_id", options]);
        return { vdxfid: APP_ID };
      },
      async update_identity(coin, json, returntx, tokenupdate, feeoffer, sourceoffunds, options) {
        logOptions.push(["update_identity", options]);
        if (returntx) return "unsignedtx";
        updates.push({ json, feeoffer });
        return "txid";
      },
      async callDaemon(coin, method, params, options) {
        daemonCalls.push(method);
        if (method === "getinfo") return { blocks: HEIGHT };
        assert.strictEqual(method, "decoderawtransaction");
        assert.deepStrictEqual(options, { redactLogs: true });
        return { vout: Array.from({ length: outputs }, () => ({ scriptPubKey: { hex: IDENTITY_SCRIPT } })) };
      },
    });
    return { api, updates, daemonCalls, logOptions };
  };
  const update = (changes = {}, conditions = {}) =>
    IdentityUpdateRequestDetails.fromCLIJson(
      { name: "sub", parent: APP_ID, ...changes },
      { requestid: CompactIAddressObject.fromAddress(USER_ID).toJson(), ...conditions }
    );
  const preview = (api, changes, conditions) =>
    api.native.verusid.identity.preview_identity_update_request(CHAIN, update(changes, conditions));
  const execute = async (api, changes, conditions) =>
    api.native.verusid.identity.execute_identity_update_request(
      CHAIN,
      update(changes, conditions),
      (await preview(api, changes, conditions)).label
    );

  it("runs only on the chain Desktop uses", async function () {
    const { api, updates, daemonCalls } = createApi();
    const other = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";
    const refused = new RegExp(`This identity update is for ${other}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}`);

    await assert.rejects(api.native.verusid.identity.preview_identity_update_request(other, update()), refused);
    await assert.rejects(api.native.verusid.identity.execute_identity_update_request(other, update(), FEE), refused);
    assert.deepStrictEqual(updates, []);
    assert.deepStrictEqual(daemonCalls, []);
  });

  it("updates a single-signature identity that stays single-signature", async function () {
    const { api, updates } = createApi();

    await execute(api, { primaryaddresses: [SECOND_PRIMARY] });
    assert.strictEqual(updates.length, 1);
  });

  it("makes an identity multisig when the wallet holds enough keys", async function () {
    const { api, updates } = createApi();

    await execute(api, { primaryaddresses: [PRIMARY, SECOND_PRIMARY], minimumsignatures: 2 });
    assert.strictEqual(updates.length, 1);
  });

  it("updates a multisig identity when the wallet holds enough keys", async function () {
    const { api, updates } = createApi({
      current: { primaryaddresses: [PRIMARY, SECOND_PRIMARY], minimumsignatures: 2 },
    });

    await execute(api, {});
    assert.strictEqual(updates.length, 1);
  });

  it("refuses an identity this wallet cannot sign for", async function () {
    const { api, updates } = createApi({
      current: { primaryaddresses: [PRIMARY, SECOND_PRIMARY], minimumsignatures: 2 },
      canspendfor: false,
    });

    await assert.rejects(execute(api, {}), /available wallet keys cannot satisfy/);
    assert.strictEqual(updates.length, 0);
  });

  it("refuses a signature rule the identity could never meet", async function () {
    const { api, updates } = createApi();

    await assert.rejects(
      execute(api, { primaryaddresses: [PRIMARY, PRIMARY] }),
      /same primary address more than once/
    );
    await assert.rejects(
      execute(api, { primaryaddresses: [PRIMARY], minimumsignatures: 2 }),
      /more signatures than the identity has primary addresses/
    );
    await assert.rejects(execute(api, { minimumsignatures: 14 }), /between 1 and 13/);
    assert.strictEqual(updates.length, 0);
  });

  it("refuses a request that has expired or is about to", async function () {
    const { api, updates } = createApi();

    await assert.rejects(
      execute(api, {}, { expiryheight: HEIGHT + 3 }),
      /has expired or leaves fewer than four blocks/
    );
    assert.strictEqual(updates.length, 0);

    await execute(api, {}, { expiryheight: HEIGHT + 4 });
    assert.strictEqual(updates.length, 1);
  });

  it("refuses a request for another network", async function () {
    const { api, updates } = createApi();

    await assert.rejects(execute(api, {}, { systemid: APP_ID }), /different network/);
    assert.strictEqual(updates.length, 0);
  });

  it("updates an identity with no private address when no saved login is involved", async function () {
    const { api, updates } = createApi({ current: { privateaddress: undefined } });

    await execute(api, { primaryaddresses: [SECOND_PRIMARY] });
    assert.strictEqual(updates.length, 1);
  });

  it("refuses a request that changes the currency or control token flags", async function () {
    const { api, updates } = createApi();

    for (const flags of [1, 4]) {
      await assert.rejects(execute(api, { flags }), /currency or control-token authorization/);
    }
    assert.strictEqual(updates.length, 0);

    await execute(api, { flags: 32768 });
    assert.strictEqual(updates.length, 1);
  });

  it("refuses a request written for an earlier state of the identity", async function () {
    const { api, updates } = createApi();

    await assert.rejects(
      execute(api, {}, { txid: "cd".repeat(32) }),
      /identity changed after this update request/
    );
    assert.strictEqual(updates.length, 0);

    await execute(api, {}, { txid: CURRENT_TXID });
    assert.strictEqual(updates.length, 1);
  });

  it("pays the network fee it showed, and refuses a changed one", async function () {
    const { api, updates } = createApi();

    assert.deepStrictEqual(await preview(api, {}), {
      fees: [{ currency: ROOT_SYSTEM_ID, name: ROOT_SYSTEM_NAME, amount: "0.0001" }],
      label: FEE,
    });
    await assert.rejects(
      api.native.verusid.identity.execute_identity_update_request(CHAIN, update(), `0.0002 ${ROOT_SYSTEM_NAME}`),
      /The network fee changed/
    );
    assert.strictEqual(updates.length, 0);

    await api.native.verusid.identity.execute_identity_update_request(CHAIN, update(), FEE);
    assert.deepStrictEqual(updates.map((sent) => sent.feeoffer), [0.0001]);
  });

  it("leaves the fee to the daemon when the update has more than one output", async function () {
    const { api, updates } = createApi({ outputs: 2 });

    assert.strictEqual((await preview(api, {})).label, "Set by the daemon when sent");
    await execute(api, {});
    assert.deepStrictEqual(updates.map((sent) => sent.feeoffer), [undefined]);
  });

  it("keeps a saved login and the update out of the logs", async function () {
    const { api, updates, logOptions } = createApi();
    const login = {
      contentmultimap: {
        [IDENTITY_CREDENTIAL.vdxfid]: [
          {
            [DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: {
              version: Credential.VERSION_CURRENT.toNumber(),
              credentialkey: IDENTITY_CREDENTIAL_PLAINLOGIN.vdxfid,
              credential: ["lab-user", "secret-password"],
              scopes: [APP_ID],
            },
          },
        ],
      },
    };

    await execute(api, login);

    assert.deepStrictEqual(
      logOptions.map(([call]) => call),
      ["get_vdxf_id", "sign_data", "update_identity", "get_vdxf_id", "sign_data", "update_identity", "update_identity"]
    );
    for (const [call, options] of logOptions) {
      assert.deepStrictEqual(options, { redactLogs: true }, call);
    }
    assert.doesNotMatch(JSON.stringify(updates), /secret-password/);
  });
});

describe("network fees", function () {
  const {
    addFeeSats,
    identityUpdateFeeSats,
    sendCurrencyFeeSats,
    summarizeNetworkFees,
  } = require("../routes/api/native/verusid/generic/networkFees");
  const currencies = { native: { get_currency_definition: async () => ({ fullyqualifiedname: "TOKEN" }) } };
  const address = (n) => toBase58Check(Buffer.alloc(20, n), R_ADDR_VERSION);
  const feeFor = (identity) => {
    const script = IdentityScript.fromIdentity(
      Identity.fromJson({
        version: 3,
        flags: 0,
        name: "sub",
        parent: APP_ID,
        systemid: ROOT_SYSTEM_ID,
        identityaddress: USER_ID,
        primaryaddresses: [address(1)],
        minimumsignatures: 1,
        revocationauthority: USER_ID,
        recoveryauthority: USER_ID,
        timelock: 0,
        ...identity,
      })
    );
    return identityUpdateFeeSats(
      {
        native: {
          update_identity: async () => "unsignedtx",
          callDaemon: async () => ({ vout: [{ scriptPubKey: { hex: script.toBuffer().toString("hex") } }] }),
        },
      },
      CHAIN,
      {}
    );
  };

  it("charges an identity update like the daemon does", async function () {
    const sats = async (identity) => (await feeFor(identity)).get(ROOT_SYSTEM_ID);

    assert.strictEqual(await sats({}), 10000n);
    assert.strictEqual(await sats({ primaryaddresses: [address(1), address(2)] }), 10000n);
    assert.strictEqual(await sats({ primaryaddresses: [address(1), address(2), address(3)] }), 20000n);
    assert.strictEqual(await sats({ contentmultimap: { [APP_ID]: ["ab".repeat(300)] } }), 30000n);
  });

  it("adds up the fees of several transactions for each currency", async function () {
    const totals = new Map();

    addFeeSats(totals, { [ROOT_SYSTEM_ID]: "10000", [APP_ID]: "500" });
    addFeeSats(totals, { [ROOT_SYSTEM_ID]: 20000 });
    assert.deepStrictEqual(await summarizeNetworkFees(currencies, CHAIN, totals), {
      fees: [
        { currency: ROOT_SYSTEM_ID, name: ROOT_SYSTEM_NAME, amount: "0.0003" },
        { currency: APP_ID, name: "TOKEN", amount: "0.000005" },
      ],
      label: `0.0003 ${ROOT_SYSTEM_NAME}, 0.000005 TOKEN`,
    });
  });

  it("refuses a negative fee", function () {
    assert.throws(() => addFeeSats(new Map(), { [ROOT_SYSTEM_ID]: "-1" }), /cannot be negative/);
  });

  it("reads the fee of a sendcurrency dry run", function () {
    assert.deepStrictEqual(sendCurrencyFeeSats({ feeamount: 0.0001 }), new Map([[ROOT_SYSTEM_ID, 10000n]]));
    assert.deepStrictEqual(sendCurrencyFeeSats({}), new Map([[ROOT_SYSTEM_ID, 0n]]));
  });

  it("says when the daemon sets the fee", async function () {
    assert.deepStrictEqual(await summarizeNetworkFees(currencies, CHAIN, null), {
      fees: null,
      label: "Set by the daemon when sent",
    });
    assert.strictEqual((await summarizeNetworkFees(currencies, CHAIN, new Map())).label, `0 ${ROOT_SYSTEM_NAME}`);
  });
});

describe("approval prompts show what is approved", function () {
  const detailOf = (route, body, context = CONSENT) =>
    JSON.parse(
      createApiAuthorizationRequest(route, body, context).detail.split("Details:\n")[1].split("\n\nIf you")[0]
    );

  it("sign_data shows readable text, its size and hash, never raw hex", function () {
    const shown = detailOf(
      "/native/sign_data",
      {
        chainTicker: CHAIN,
        params: { address: USER_ID, messagehex: Buffer.from("hello lab").toString("hex"), vdxfdata: {} },
      },
      MAIN
    );

    assert.strictEqual(shown.messageText, "hello lab");
    assert.strictEqual(shown.messageBytes, 9);
    assert.match(shown.messageSha256, /^[0-9a-f]{64}$/);
    assert.deepStrictEqual(shown.otherParams, ["vdxfdata"]);
    assert.strictEqual(shown.signingAddress, USER_ID);
  });

  it("an identity update lists what changes, and content by key only", function () {
    const shown = detailOf("/native/verusid/identity/execute_identity_update_request", {
      chainTicker: CHAIN,
      networkFee: "0.0001 VRSCTEST",
      detailJSON: {
        identity: {
          name: "sub",
          primaryaddresses: [SECOND_PRIMARY],
          contentmultimap: { [APP_ID]: [{ data: "very large content" }] },
        },
      },
    });

    assert.deepStrictEqual(shown.identity.primaryAddresses, [SECOND_PRIMARY]);
    assert.strictEqual(shown.networkFee, "0.0001 VRSCTEST");
    assert.deepStrictEqual(shown.changedFields, ["contentmultimap", "name", "primaryaddresses"]);
    assert.deepStrictEqual(shown.contentKeys, [APP_ID]);
    assert.doesNotMatch(JSON.stringify(shown), /very large content/);
  });

  it("an identity update lists each upload by key with who can read it, never its content", function () {
    const shown = detailOf("/native/verusid/identity/execute_identity_update_request", {
      chainTicker: CHAIN,
      networkFee: "0.0001 VRSCTEST",
      detailJSON: {
        identity: { name: "sub" },
        signdatamap: {
          [USER_ID]: { flags: "1", datatype: "3", data: Buffer.from("public words").toString("hex") },
          [APP_ID]: {
            flags: "5",
            datatype: "3",
            data: Buffer.from("private words").toString("hex"),
            encrypttoaddress: SEAL_ADDRESS.toAddressString(),
          },
        },
      },
    });

    assert.deepStrictEqual(shown.uploads, {
      [APP_ID]: `Private: ${SEAL_ADDRESS.toAddressString()}`,
      [USER_ID]: "Publicly readable",
    });
    assert.doesNotMatch(JSON.stringify(shown), new RegExp(Buffer.from("public words").toString("hex")));
    assert.doesNotMatch(JSON.stringify(shown), new RegExp(Buffer.from("private words").toString("hex")));
  });

  it("an identity update says in words what it removes", function () {
    const removeKey = ContentMultiMapRemoveKey.vdxfid;
    const shown = detailOf("/native/verusid/identity/execute_identity_update_request", {
      chainTicker: CHAIN,
      networkFee: "0.0001 VRSCTEST",
      detailJSON: {
        identity: {
          name: "sub",
          contentmultimap: {
            [removeKey]: [
              { [removeKey]: { version: 1, action: 4 } },
              { [removeKey]: { version: 1, action: 3, entrykey: APP_ID } },
              { [removeKey]: { version: 1, action: 2, entrykey: APP_ID, valuehash: "11".repeat(32) } },
              [{ [removeKey]: { version: 1, action: 1, entrykey: APP_ID, valuehash: "11".repeat(32) } }, "deadbeef"],
              { [removeKey]: { version: 1, action: "constructor", entrykey: APP_ID } },
              { [removeKey]: { version: 1, action: 3 } },
              "deadbeef",
            ],
          },
        },
      },
    });

    assert.deepStrictEqual(shown.removals, [
      "Clear all current identity content",
      `Remove all current values under ${APP_ID}`,
      `Remove all current matching values under ${APP_ID}`,
      `Remove one current matching value under ${APP_ID}`,
      "Unrecognized removal data",
      "Unrecognized removal data",
      "Unrecognized removal data",
    ]);
    assert.deepStrictEqual(shown.contentKeys, [removeKey]);
  });

  it("an identity update that names the removal key in words still says what it removes", function () {
    for (const name of ["vrsc::identity.multimapremove", "VRSC::Identity.MultiMapRemove"]) {
      const shown = detailOf("/native/verusid/identity/execute_identity_update_request", {
        chainTicker: CHAIN,
        detailJSON: {
          identity: {
            name: "sub",
            contentmultimap: { [name]: [{ [ContentMultiMapRemoveKey.vdxfid]: { version: 1, action: 4 } }] },
          },
        },
      });

      assert.deepStrictEqual(shown.removals, ["Clear all current identity content"], name);
    }
  });

  it("an identity update that removes nothing lists no removals", function () {
    const shown = detailOf("/native/verusid/identity/execute_identity_update_request", {
      chainTicker: CHAIN,
      detailJSON: {
        identity: {
          name: "sub",
          contentmultimap: { [APP_ID]: [{ [ContentMultiMapRemoveKey.vdxfid]: { version: 1, action: 4 } }] },
        },
      },
    });

    assert.strictEqual(shown.removals, undefined);
  });

  it("app keys show the app, the identity, the spending key and the seal address", function () {
    const shown = detailOf("/native/verusid/generic/execute_app_encryption_request", {
      chainTicker: CHAIN,
      fromID: USER_ID,
      toID: APP_ID,
      detailJSON: appKeysJson({ spendingKey: true }),
    });

    assert.strictEqual(shown.yourIdentity, USER_ID);
    assert.strictEqual(shown.appScope, APP_ID);
    assert.strictEqual(shown.spendingKeyIncluded, "Yes");
    assert.strictEqual(shown.sealedToAddress, SEAL_ADDRESS.toAddressString());
  });

  it("a gift card claim shows the amounts it must still find", function () {
    const expectedCurrencies = [{ currencyId: "iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq", name: "VRSCTEST", amount: "1.5" }];
    const shown = detailOf("/native/verusid/generic/claim_spendable_key", {
      chainTicker: CHAIN,
      request: "00",
      password: "card password",
      detailIndex: 0,
      destinationAddress: PRIMARY,
      expectedCurrencies,
      networkFee: "0.0002 VRSCTEST",
    });

    assert.deepStrictEqual(shown.expectedCurrencies, expectedCurrencies);
    assert.strictEqual(shown.networkFee, "0.0002 VRSCTEST");
    assert.doesNotMatch(JSON.stringify(shown), /card password/);
  });

  it("refuses a generic response that is not hex before any prompt", function () {
    assert.throws(
      () => createApiAuthorizationRequest("/native/verusid/generic/sign_generic_response", { chainTicker: CHAIN, response: "zz" }, CONSENT_SESSION),
      /not valid hex/
    );
  });

  it("shows who signs a generic response and which request it answers", function () {
    const response = new GenericResponse({
      requestHash: Buffer.alloc(32, 7),
      details: [
        new AuthenticationResponseOrdinalVDXFObject({
          data: new AuthenticationResponseDetails({
            requestID: CompactIAddressObject.fromAddress(USER_ID),
          }),
        }),
      ],
    });
    const shown = detailOf(
      "/native/verusid/generic/sign_generic_response",
      { chainTicker: CHAIN, response: response.toBuffer().toString("hex") },
      CONSENT_SESSION
    );

    assert.strictEqual(shown.requestHash, "07".repeat(32));
    assert.strictEqual(shown.signingIdentity, "Missing");
    assert.strictEqual(shown.detailCount, 1);
  });
});

describe("who may call the protected routes", function () {
  const routes = [
    "/native/sign_data",
    "/native/verusid/generic/sign_data_packet",
    "/native/verusid/generic/sign_generic_response",
    "/native/verusid/generic/claim_spendable_key",
    "/native/verusid/generic/execute_app_encryption_request",
    "/native/verusid/identity/execute_identity_update_request",
  ];

  for (const route of routes) {
    it(`${route} refuses other plugins, even with prompts turned off`, function () {
      assert.throws(() => createApiAuthorizationRequest(route, {}, OTHER_PLUGIN));
      assert.throws(() =>
        createApiAuthorizationRequest(route, {}, { ...OTHER_PLUGIN, irreversibleAuthorizationEnabled: false })
      );
    });
  }

  it("the consent window can only sign a generic response for its focused request", function () {
    assert.throws(
      () => createApiAuthorizationRequest("/native/verusid/generic/sign_generic_response", {}, { ...CONSENT, loginConsentSessionAvailable: false }),
      /No matching focused login-consent request/
    );
    assert.ok(
      createApiAuthorizationRequest("/native/verusid/generic/sign_generic_response", {}, { ...CONSENT, loginConsentSessionAvailable: true })
    );
  });

  it("takes the chain of a generic response only from chainTicker", function () {
    assert.strictEqual(
      nativeChainFromPayload("/native/verusid/generic/sign_generic_response", { chainTicker: CHAIN, chain: "VRSC", coin: "VRSC" }),
      CHAIN
    );
  });
});

describe("saved credentials", function () {
  const createApi = (pendingScopes) => {
    const reads = [];
    const recorded = [];
    const { api, posts } = load("../routes/api/native/verusid/generic/UserData/getCredentials", {}, {
      genericRequestUi: {
        hasPendingCredentialScope: (scope) => pendingScopes.includes(scope),
        pendingCredentialKeys: () => [IDENTITY_CREDENTIAL_PLAINLOGIN.vdxfid],
        pendingCredentialRequest: () => new GenericRequest({ details: [] }),
        recordCredentials: (scope, address, credentials) => recorded.push({ scope, address, credentials }),
      },
    });
    api.native.get_credentials_by_scope = async (coin, address, scope) => {
      reads.push(scope);
      return [];
    };
    return { posts, reads, recorded };
  };
  const ROUTE = "/native/get_credentials_by_scope";
  const body = { coin: CHAIN, address: USER_ID, scope: APP_ID };

  it("only travel over the encrypted API channel", function () {
    assert.strictEqual(createApi([]).posts.get(ROUTE).forceEncryption, true);
  });

  it("go to the consent window only for the app of its focused request", async function () {
    const consent = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
    const other = createApi(["iOtherApp"]);
    const own = createApi([APP_ID]);

    assert.strictEqual((await callRoute(other.posts, ROUTE, body, consent)).msg, "error");
    assert.deepStrictEqual(other.reads, []);
    assert.strictEqual((await callRoute(own.posts, ROUTE, body, consent)).msg, "success");
    assert.deepStrictEqual(own.recorded, [{ scope: APP_ID, address: USER_ID, credentials: [] }]);
  });

  it("never go to the main window or to other plugins", async function () {
    const { posts, reads } = createApi([APP_ID]);

    assert.strictEqual((await callRoute(posts, ROUTE, body, { app_id: "VERUS_DESKTOP_MAIN", builtin: true })).msg, "error");
    assert.strictEqual((await callRoute(posts, ROUTE, body, { app_id: "VERUS_PBAAS_VISUALIZER", builtin: true })).msg, "error");
    assert.deepStrictEqual(reads, []);
  });

  it("are read for the consent window only on Desktop's chain", async function () {
    const other = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";
    const { posts, reads } = createApi([APP_ID]);

    assert.match(
      (await callRoute(posts, ROUTE, { ...body, coin: other }, { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true })).result,
      /This saved logins request is for/
    );
    assert.deepStrictEqual(reads, []);
  });
});

describe("fee previews", function () {
  const previews = (pending) => {
    const routes = new Map();
    const api = {
      native: { verusid: { generic: {}, identity: {} } },
      genericRequestUi: {
        pendingRequestOf: () => (pending ? new GenericRequest({ details: [] }) : null),
      },
      setPost(url, handler) {
        routes.set(url, handler);
      },
    };
    require("../routes/api/native/verusid/identity/executeIdentityUpdateRequest")(api);
    require("../routes/api/native/verusid/generic/SpendableKeys/claimSpendableKey").default(api);
    api.native.verusid.identity.preview_identity_update_request = async () => ({ fees: null, label: "fee" });
    api.native.verusid.generic.preview_spendable_key_claim = async () => ({ fees: null, label: "fee" });
    return (url, body, appId) =>
      callRoute(new Map([[url, { handler: routes.get(url) }]]), url, body, { app_id: appId, builtin: true });
  };
  const IDENTITY_PREVIEW = "/native/verusid/identity/preview_identity_update_request";
  const CLAIM_PREVIEW = "/native/verusid/generic/preview_spendable_key_claim";
  const updateBody = {
    chainTicker: CHAIN,
    detailJSON: IdentityUpdateRequestDetails.fromCLIJson(
      { name: "sub", parent: APP_ID },
      { requestid: CompactIAddressObject.fromAddress(USER_ID).toJson() }
    ).toJson(),
  };

  it("answer only the consent window, for an update in its focused request", async function () {
    assert.strictEqual((await previews(true)(IDENTITY_PREVIEW, updateBody, "VERUS_LOGIN_CONSENT_UI")).msg, "success");
    assert.match((await previews(false)(IDENTITY_PREVIEW, updateBody, "VERUS_LOGIN_CONSENT_UI")).result, /not part of the focused/);
    assert.strictEqual((await previews(true)(IDENTITY_PREVIEW, updateBody, "VERUS_DESKTOP_MAIN")).msg, "error");
    assert.strictEqual((await previews(true)(IDENTITY_PREVIEW, updateBody, "VERUS_PBAAS_VISUALIZER")).msg, "error");
  });

  it("refuse a gift card preview from anyone but the consent window", async function () {
    const preview = previews(true);

    assert.match((await preview(CLAIM_PREVIEW, { chainTicker: CHAIN }, "VERUS_PBAAS_VISUALIZER")).result, /Only the login consent window/);
    assert.match((await preview(CLAIM_PREVIEW, { chainTicker: CHAIN }, "VERUS_DESKTOP_MAIN")).result, /Only the login consent window/);
  });
});
