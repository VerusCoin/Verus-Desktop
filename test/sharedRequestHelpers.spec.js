"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { AppEncryptionResponseDetails, DataDescriptor } = require("verus-typescript-primitives");

const { sealToAddress } = require("../routes/api/native/verusid/generic/encryptGenericResponseDetails");

const CHAIN = "VRSCTEST";
const IDENTITY = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const REPLY_ADDRESS =
  "zs1anxaua04mnl7dz2mjpflhw0mt73uxy9rjac53lgduk02kh3lnf0hxufk9d76j5uep5j55f5h5rk";
const APP_VIEWING_KEY =
  "zxviews1q0duytgcqqqqpqre26wkl45gvwwwd706xw608hucmvfalr759ejwf7qshjf5r9aa7323zulvz6plhttp5mltqcgs9t039cx2d09mgq05ts63n8u35hyv6h9nc9ctqqtue2u7cer2mqegunuulq2luhq3ywjcz35yyljewa4mgkgjzyfwh6fr6jd0dzd44ghk0nxdv2hnv4j5nxfwv24rwdmgllhe0p8568sgqt9ckt02v2kxf5ahtql6s0ltjpkckw8gtymxtxuu9gcr0swvz";

const descriptor = (extra = {}) =>
  new DataDescriptor({
    flags: DataDescriptor.FLAG_ENCRYPTED_DATA,
    objectdata: Buffer.alloc(48, 3),
    epk: Buffer.alloc(32, 9),
    ...extra,
  }).toJson();

const appKeys = () =>
  AppEncryptionResponseDetails.fromJson({
    version: 1,
    incomingviewingkey: "1".repeat(64),
    extendedviewingkey: APP_VIEWING_KEY,
    address: REPLY_ADDRESS,
  });

const sealingApi = (signdataResult) => {
  const calls = [];
  const api = {
    native: {
      async sign_data(coin, params, options) {
        calls.push({ coin, params, options });
        return signdataResult;
      },
    },
  };

  return { api, calls };
};

const sealKeys = (api) =>
  sealToAddress(api, CHAIN, IDENTITY, appKeys().toBuffer().toString("hex"), REPLY_ADDRESS);

describe("app keys are sealed like a reply", function () {
  it("asks the daemon to encrypt the keys to the request address, out of the logs", async function () {
    const sealed = descriptor();
    const { api, calls } = sealingApi({ mmrdescriptor_encrypted: { datadescriptors: [sealed] } });

    assert.deepStrictEqual(await sealKeys(api), sealed);
    assert.deepStrictEqual(calls, [
      {
        coin: CHAIN,
        params: {
          address: IDENTITY,
          messagehex: appKeys().toBuffer().toString("hex"),
          encrypttoaddress: REPLY_ADDRESS,
        },
        options: { redactLogs: true },
      },
    ]);
  });

  it("refuses keys the daemon did not encrypt", async function () {
    const plain = new DataDescriptor({ objectdata: Buffer.from("plain") }).toJson();
    const { api } = sealingApi({ mmrdescriptor_encrypted: { datadescriptors: [plain] } });

    await assert.rejects(sealKeys(api), /did not encrypt/);
  });

  it("refuses keys that travel with a key to open them", async function () {
    for (const key of ["ivk", "ssk"]) {
      const withKey = descriptor({ [key]: Buffer.alloc(32, 5) });
      const { api } = sealingApi({ mmrdescriptor_encrypted: { datadescriptors: [withKey] } });

      await assert.rejects(sealKeys(api), /decryption key/);
    }
  });

  it("refuses an answer without an encrypted descriptor", async function () {
    for (const answer of [{}, { mmrdescriptor_encrypted: {} }, { mmrdescriptor_encrypted: { datadescriptors: [] } }]) {
      const { api } = sealingApi(answer);

      await assert.rejects(sealKeys(api), /No encrypted data descriptor/);
    }
  });

});

describe("an approved network fee", function () {
  const { assertApprovedFee } = require("../routes/api/native/verusid/generic/networkFees");
  const {
    sendIdentityUpdates,
  } = require("../routes/api/native/verusid/identity/identityUpdateHelpers");

  it("passes only when it is the fee shown", function () {
    assert.doesNotThrow(() => assertApprovedFee("0.0001 VRSCTEST", "0.0001 VRSCTEST", "update"));
    assert.doesNotThrow(() => assertApprovedFee(null, null, "payment"));
  });

  it("names what to review again when it changed", function () {
    for (const action of ["update", "removal", "payment", "claim"]) {
      assert.throws(
        () => assertApprovedFee("0.0001 VRSCTEST", "0.0002 VRSCTEST", action),
        new RegExp(`^Error: The network fee changed\\. Review the ${action} again\\.$`)
      );
    }
  });

  it("does not treat a missing, numeric or similar fee as approved", function () {
    for (const approved of [undefined, null, 0.0001, "0.0001", "0.0001 vrsctest", " 0.0001 VRSCTEST"]) {
      assert.throws(() => assertApprovedFee(approved, "0.0001 VRSCTEST", "update"), /fee changed/);
    }
  });

  it("sends nothing when the fee changed", async function () {
    const sent = [];
    const api = {
      native: {
        async update_identity(coin, jsonidentity, returnTx) {
          if (returnTx) return "00";
          sent.push(jsonidentity);
          return "txid";
        },
        async callDaemon() {
          return { vout: [] };
        },
      },
    };

    await assert.rejects(
      sendIdentityUpdates(api, CHAIN, [{ name: "user@" }], "0.0001 VRSCTEST", "removal"),
      /Review the removal again/
    );
    assert.deepStrictEqual(sent, []);
  });
});

describe("wallet identity lookups", function () {
  const {
    identityWithPending,
    walletIdentities,
  } = require("../routes/api/native/verusid/generic/daemonHelpers");

  const daemon = (answer) => {
    const calls = [];
    return {
      calls,
      api: {
        native: {
          async callDaemon(coin, method, params) {
            calls.push({ coin, method, params });
            return answer;
          },
        },
      },
    };
  };

  it("lists the wallet's identities with the ones it can only watch left in", async function () {
    const listed = [{ identity: { identityaddress: IDENTITY } }];
    const { api, calls } = daemon(listed);

    assert.strictEqual(await walletIdentities(api, CHAIN), listed);
    assert.deepStrictEqual(calls, [
      { coin: CHAIN, method: "listidentities", params: [true, false, false] },
    ]);
  });

  it("gives an empty list when the wallet has none", async function () {
    assert.deepStrictEqual(await walletIdentities(daemon(null).api, CHAIN), []);
    assert.deepStrictEqual(await walletIdentities(daemon(undefined).api, CHAIN), []);
  });

  it("reads an identity with its unconfirmed update", async function () {
    const found = { identity: { identityaddress: IDENTITY, primaryaddresses: [] } };
    const { api, calls } = daemon(found);

    assert.strictEqual(await identityWithPending(api, CHAIN, IDENTITY), found);
    assert.deepStrictEqual(calls, [{ coin: CHAIN, method: "getidentity", params: [IDENTITY, -1] }]);
  });

  it("refuses an identity the daemon does not know", async function () {
    for (const answer of [null, undefined, {}, { identity: null }]) {
      await assert.rejects(
        identityWithPending(daemon(answer).api, CHAIN, IDENTITY),
        new RegExp(`No identity found for ${IDENTITY}\\.`)
      );
    }
  });
});

describe("split request files keep their public names", function () {
  const GENERIC = "../routes/api/native/verusid/generic";

  it("claim, discover and invoice files still export what other files import", function () {
    const claim = require(`${GENERIC}/SpendableKeys/claimSpendableKey`);
    const discover = require(`${GENERIC}/SpendableKeys/discoverSpendableKeyClaims`);
    const invoice = require(`${GENERIC}/Invoice/payVerusPayInvoice`);

    for (const name of ["default", "controlsClaimedIdentity", "preflightSpendableKeyClaim", "broadcastSpendableKeyClaim"]) {
      assert.strictEqual(typeof claim[name], "function", `claimSpendableKey.${name}`);
    }
    for (const name of ["default", "getIdentityAuthorityIssues", "discoverSpendableKeyClaims", "getGiftCardClaimInfo"]) {
      assert.strictEqual(typeof discover[name], "function", `discoverSpendableKeyClaims.${name}`);
    }
    for (const name of [
      "default",
      "getVerusPayInvoiceDetails",
      "validateVerusPayInvoiceDetails",
      "assertSourceCoversFee",
      "preflightVerusPayInvoice",
    ]) {
      assert.strictEqual(typeof invoice[name], "function", `payVerusPayInvoice.${name}`);
    }
  });

  it("app authorization checks keep every check they had", function () {
    const { appAuthorizationChecks, answerersNotice, NO_CURRENT_APP_APPROVAL } = require(
      "../routes/api/utils/appAuthorization"
    );
    const checks = appAuthorizationChecks({ native: {} });

    assert.strictEqual(typeof answerersNotice, "function");
    assert.strictEqual(typeof NO_CURRENT_APP_APPROVAL, "string");
    assert.deepStrictEqual(Object.keys(checks).sort(), [
      "answerers",
      "assertAppKeysUser",
      "assertDelegatorGrant",
      "assertHandshakeAdmitted",
      "assertMayAnswer",
      "assertMayRelease",
      "assertStorageAnswer",
      "assertUserMayAct",
      "authorityControlled",
      "connectionsOf",
      "currentApproval",
      "delegateOf",
      "delegatedUntil",
      "pendingChangesOf",
      "revisionOf",
      "storageControlled",
      "storageIdentitiesOf",
      "walletKeysOf",
    ]);
  });

  it("the generic request window keeps every function other files call", function () {
    const api = { currentUser: "test-user", setPost() {}, native: {} };
    require("./loadConsentUi")(api, { httpClient: { async post() {} }, shell: { async openExternal() {} } });

    assert.deepStrictEqual(Object.keys(api.genericRequestUi).sort(), [
      "approvalOf",
      "beginCallerDetail",
      "beginGenericProvisioningRequestVerification",
      "beginPendingDetail",
      "beginPendingGenericResponse",
      "confirmGenericRequestSignature",
      "deeplink",
      "hasPendingCredentialScope",
      "hasPendingGenericResponse",
      "keptRequestOf",
      "pendingCredentialKeys",
      "pendingCredentialRequest",
      "pendingRequestByHash",
      "pendingRequestOf",
      "recordCredentials",
      "respond",
    ]);
    assert.deepStrictEqual(Object.keys(api.consentWindows).sort(), [
      "assertSameIdentity",
      "assertSameScope",
      "assertSignatureVerified",
      "assertSignedIn",
      "beginPendingClaim",
      "beginProvisioningSigning",
      "beginProvisioningStatusRequest",
      "beginProvisioningSubmission",
      "beginRequestVerification",
      "beginVerifiedClaim",
      "closeAll",
      "externalShell",
      "httpClient",
      "interactiveEntries",
      "lookup",
      "markSignatureVerified",
      "matchingEntries",
      "minimizeAfterPost",
      "now",
      "openConsentWindow",
      "pendingEntryIsInteractive",
      "pendingEntryIsLive",
      "pendingEntryIsLiveAndVisible",
      "pendingRequests",
      "provisioningSourceOf",
      "requireLoginConsentCaller",
    ]);
  });
});

describe("address kinds", function () {
  const { isIAddress, isRAddress } = require("../routes/api/utils/addresses");
  const { toBase58Check } = require("verus-typescript-primitives");
  const R_ADDRESS = "RYQbUr9WtRRAnMjuddZGryrNEpFEV1h8ph";

  it("tells an R-address from an i-address", function () {
    assert.strictEqual(isRAddress(R_ADDRESS), true);
    assert.strictEqual(isIAddress(R_ADDRESS), false);
    assert.strictEqual(isIAddress(IDENTITY), true);
    assert.strictEqual(isRAddress(IDENTITY), false);
  });

  it("is neither for a z-address, a name, a typo or nothing", function () {
    const typo = `${R_ADDRESS.slice(0, -1)}${R_ADDRESS.endsWith("h") ? "j" : "h"}`;

    for (const value of [REPLY_ADDRESS, "alice@", "alice.VRSCTEST@", typo, "", null, undefined, 5, {}]) {
      assert.strictEqual(isRAddress(value), false, `R: ${String(value)}`);
      assert.strictEqual(isIAddress(value), false, `i: ${String(value)}`);
    }
  });

  it("is neither for another address version", function () {
    const scriptHash = toBase58Check(Buffer.alloc(20, 7), 85);

    assert.strictEqual(isRAddress(scriptHash), false);
    assert.strictEqual(isIAddress(scriptHash), false);
  });
});

describe("gift card claim fees", function () {
  const { STANDARD_FEE_SATS } = require("../routes/api/native/verusid/generic/networkFees");
  const fees = require("../routes/api/native/verusid/generic/SpendableKeys/spendableKeyHelpers");

  it("are one standard fee, or two when the card holds other currencies or an identity", function () {
    assert.strictEqual(STANDARD_FEE_SATS, 10000n);
    assert.strictEqual(fees.SPENDABLE_KEY_CLAIM_FEE_SATS, 10000n);
    assert.strictEqual(fees.SPENDABLE_KEY_CLAIM_NON_NATIVE_FEE_SATS, 20000n);
    assert.strictEqual(fees.SPENDABLE_KEY_CLAIM_IDENTITY_SWEEP_FEE_SATS, 20000n);
    assert.strictEqual(fees.getSweepClaimFee(false), 10000n);
    assert.strictEqual(fees.getSweepClaimFee(true), 20000n);
    assert.strictEqual(fees.getSweepClaimFee(false, true), 20000n);
  });
});

describe("identity update builders", function () {
  const {
    updateDetailOf,
    updateOf,
  } = require("../routes/api/native/verusid/identity/identityUpdateHelpers");
  const identity = { name: "alice", parent: "iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq", flags: 0 };
  const R_ADDRESS = "RYQbUr9WtRRAnMjuddZGryrNEpFEV1h8ph";

  it("names only the identity and the fields that change", function () {
    const update = updateOf(identity, { primaryaddresses: [R_ADDRESS] });

    assert.strictEqual(update.name, "alice@");
    assert.strictEqual(update.parent, identity.parent);
    assert.deepStrictEqual(update.primaryaddresses, [R_ADDRESS]);
    assert.strictEqual(update.flags, undefined);
    assert.strictEqual(update.contentmultimap, undefined);
  });

  it("builds the same detail for a direct update and for the reviewed update path", function () {
    const detail = updateDetailOf(identity, { primaryaddresses: [R_ADDRESS] });

    assert.strictEqual(detail.identity.name, "alice");
    assert.deepStrictEqual(
      detail.identity.primaryAddresses.map((address) => address.toAddress()),
      [R_ADDRESS]
    );

    detail.identity.name = "alice@";
    assert.deepStrictEqual(detail.toCLIJson(), updateOf(identity, { primaryaddresses: [R_ADDRESS] }));
  });
});

describe("identity update uploads", function () {
  const {
    DATA_TYPE_STRING,
    GenericRequest,
    IDENTITY_CREDENTIAL,
    IdentityUpdateRequestDetails,
    IdentityUpdateRequestOrdinalVDXFObject,
  } = require("verus-typescript-primitives");
  const { ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");
  const { assertRequestDetails, assertSupportedIdentityUploads } = require("../routes/api/utils/requestRules");
  const KEY = "iBvyi1nuCrTA4g44xN9N7EU1t6a7gwb4h8";
  const PARENT = "iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq";
  const update = (data, key = KEY) =>
    IdentityUpdateRequestDetails.fromCLIJson({
      name: "alice",
      parent: PARENT,
      ...(data == null ? {} : { contentmultimap: { [key]: { data: { createmmr: true, ...data } } } }),
    });
  const refuses = (data, message) => assert.throws(() => assertSupportedIdentityUploads(update(data)), message);

  it("reads uploads with the same library copy as the SDK that checks them", function () {
    assert.strictEqual(
      require("verusid-ts-client").primitives.PartialSignData,
      require("verus-typescript-primitives").PartialSignData
    );
  });

  it("accepts an update without uploads and the inline uploads Verus Mobile accepts", function () {
    for (const data of [
      null,
      { message: "hello" },
      { message: "hello", encrypttoaddress: REPLY_ADDRESS },
      { messagehex: "00ff10" },
      { vdxfdata: { [DATA_TYPE_STRING.vdxfid]: "hello" } },
      { mmrdata: [{ message: "a" }, { message: "b" }] },
      { mmrdata: [{ message: "a" }, { datahash: "11".repeat(32) }] },
    ]) {
      assert.doesNotThrow(() => assertSupportedIdentityUploads(update(data)), JSON.stringify(data));
    }
  });

  it("accepts the same upload after it travelled as bytes and as JSON", function () {
    const sent = update({ message: "hello", encrypttoaddress: REPLY_ADDRESS });
    const fromBytes = new IdentityUpdateRequestDetails();

    fromBytes.fromBuffer(sent.toBuffer());
    assert.doesNotThrow(() => assertSupportedIdentityUploads(fromBytes));
    assert.doesNotThrow(() => assertSupportedIdentityUploads(IdentityUpdateRequestDetails.fromJson(sent.toJson())));
  });

  it("refuses an upload that names who signs the data", function () {
    refuses({ address: IDENTITY, message: "hello" }, /data signatures are not supported/);
    refuses({ address: IDENTITY, mmrdata: [{ message: "a" }, { datahash: "11".repeat(32) }] }, /data signatures/);
    refuses({ signature: Buffer.alloc(65, 1).toString("base64"), message: "hello" }, /data signatures/);
  });

  it("refuses an upload that names a file on this computer", function () {
    refuses({ filename: "/home/user/wallet.dat" }, /inline data, not a remote filename/);
    refuses({ mmrdata: [{ message: "a" }, { filename: "/etc/hostname" }] }, /inline data, not a remote filename/);
  });

  it("refuses a bare hash, signature bindings and a data root that is switched off", function () {
    refuses({ datahash: "11".repeat(32) }, /hash-only upload/);
    refuses({ message: "hello", prefixstring: "x" }, /signature bindings are not supported/);
    refuses({ message: "hello", boundhashes: ["22".repeat(32)] }, /signature bindings are not supported/);
    refuses({ message: "hello", createmmr: false }, /createmmr=true/);
  });

  it("refuses more data than Verus Mobile uploads at once", function () {
    refuses({ messagehex: "ab".repeat(1000001) }, /size limit/);
  });

  it("refuses a key that is both an upload and ordinary content", function () {
    const detail = update({ message: "hello" });

    detail.identity.contentMultiMap = IdentityUpdateRequestDetails.fromCLIJson({
      name: "alice",
      parent: PARENT,
      contentmultimap: { [KEY]: [{ [DATA_TYPE_STRING.vdxfid]: "x" }] },
    }).identity.contentMultiMap;

    assert.throws(() => assertSupportedIdentityUploads(detail), /cannot also contain ordinary content/);
  });

  it("still refuses saved logins sent as an upload", function () {
    assert.throws(
      () => assertSupportedIdentityUploads(update({ message: "x" }, IDENTITY_CREDENTIAL.vdxfid)),
      /Encrypted credentials in signDataMap are not supported/
    );
  });

  it("refuses them when the request is opened", function () {
    const opened = (data) =>
      new GenericRequest({ details: [new IdentityUpdateRequestOrdinalVDXFObject({ data: update(data) })] });

    assert.doesNotThrow(() => assertRequestDetails(opened({ message: "hello" })));
    assert.throws(() => assertRequestDetails(opened({ address: IDENTITY, message: "hello" })), /data signatures/);
    assert.throws(() => assertRequestDetails(opened({ filename: "/etc/hostname" })), /remote filename/);
  });

  describe("named upload keys", function () {
    const { CompactIAddressObject, getDataKey, VerifiableSignatureData } = require("verus-typescript-primitives");
    const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");
    const { identityUpdateNamespaces } = require("../routes/api/utils/identityUpdateNamespaces");
    const NAMED_KEY = "alice.vrsctest::lab.note";
    const { id: KEY_ID, namespace: OWNER } = getDataKey(NAMED_KEY);
    const asSent = (detail) => {
      const sent = new IdentityUpdateRequestDetails();

      sent.fromBuffer(detail.toBuffer());
      return sent;
    };
    const asHandedOver = (detail) => IdentityUpdateRequestDetails.fromJson(asSent(detail).toJson());
    const signedBy = (signer, detail) =>
      new GenericRequest({
        details: [new IdentityUpdateRequestOrdinalVDXFObject({ data: asSent(detail) })],
        signature: new VerifiableSignatureData({
          version: VerifiableSignatureData.DEFAULT_VERSION,
          systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
          identityID: CompactIAddressObject.fromAddress(signer),
          signatureAsVch: Buffer.alloc(65, 1),
        }),
      });
    const namespaces = () => {
      const lookups = [];
      const { assertNamespaceKeys } = identityUpdateNamespaces({
        native: {
          async get_identity_content(coin, owner) {
            lookups.push(owner);
            return { status: "active", identity: { identityaddress: owner, contentmultimap: {} } };
          },
        },
      });

      return { assertNamespaceKeys, lookups };
    };

    it("loses the name when the window hands the update to Desktop", function () {
      const named = update({ message: "hello" }, NAMED_KEY);

      assert.deepStrictEqual(asSent(named).getContentMultiMapKeys(), [NAMED_KEY]);
      assert.deepStrictEqual(asHandedOver(named).getContentMultiMapKeys(), [KEY_ID]);
    });

    it("reads the name from the signed request, so the signer may upload under its own key", async function () {
      const named = update({ message: "hello" }, NAMED_KEY);
      const { assertNamespaceKeys, lookups } = namespaces();
      const allowed = await assertNamespaceKeys(ROOT_SYSTEM_NAME, signedBy(OWNER, named), asHandedOver(named), IDENTITY);

      assert.deepStrictEqual([...allowed], [KEY_ID]);
      assert.deepStrictEqual(lookups, []);
    });

    it("still refuses a named key that belongs to someone else", async function () {
      const named = update({ message: "hello" }, NAMED_KEY);

      await assert.rejects(
        namespaces().assertNamespaceKeys(ROOT_SYSTEM_NAME, signedBy(KEY, named), asHandedOver(named), IDENTITY),
        /outside the signer or authorized delegator namespace/
      );
    });

    it("still refuses a key nobody named or declared", async function () {
      const bare = update({ message: "hello" }, KEY_ID);
      const { assertNamespaceKeys, lookups } = namespaces();

      await assert.rejects(
        assertNamespaceKeys(ROOT_SYSTEM_NAME, signedBy(OWNER, bare), asHandedOver(bare), IDENTITY),
        new RegExp(`Cannot update with unknown key ${KEY_ID}`)
      );
      assert.deepStrictEqual(lookups, [OWNER]);
    });
  });

  it("sends nothing to the daemon for them", async function () {
    const calls = [];
    const api = {
      native: {
        verusid: { generic: {}, identity: {} },
        async get_identity() {
          calls.push("get_identity");
          return { txid: "00".repeat(32), identity: { name: "alice", parent: PARENT, flags: 0 } };
        },
        async callDaemon(coin, method) {
          calls.push(method);
          return {};
        },
        async update_identity() {
          calls.push("update_identity");
          return "txid";
        },
      },
      genericRequestUi: { pendingRequestOf: () => null },
      setPost() {},
    };
    require("../routes/api/native/verusid/identity/executeIdentityUpdateRequest")(api);
    const { execute_identity_update_request: execute, preview_identity_update_request: preview } =
      api.native.verusid.identity;

    await assert.rejects(
      execute(ROOT_SYSTEM_NAME, update({ address: IDENTITY, message: "hello" }), "0.0001"),
      /data signatures are not supported/
    );
    await assert.rejects(preview(ROOT_SYSTEM_NAME, update({ filename: "/etc/hostname" })), /remote filename/);
    assert.deepStrictEqual(calls, ["get_identity", "get_identity"]);
  });
});

describe("identity update request flags", function () {
  const BN = require("bn.js");
  const {
    CompactIAddressObject,
    GenericRequest,
    IdentityUpdateRequestDetails,
    IdentityUpdateRequestOrdinalVDXFObject,
  } = require("verus-typescript-primitives");
  const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");
  const { assertRequestDetails, assertSupportedIdentityUpdate } = require("../routes/api/utils/requestRules");
  const everyKnownFlag = () =>
    IdentityUpdateRequestDetails.fromCLIJson(
      {
        name: "alice",
        parent: ROOT_SYSTEM_ID,
        contentmultimap: { iBvyi1nuCrTA4g44xN9N7EU1t6a7gwb4h8: { data: { createmmr: true, message: "hello" } } },
      },
      {
        requestid: CompactIAddressObject.fromAddress(IDENTITY).toJson(),
        expiryheight: "1000",
        systemid: ROOT_SYSTEM_ID,
        txid: "ab".repeat(32),
      }
    );
  const asSent = (detail) => {
    const sent = new IdentityUpdateRequestDetails();

    sent.fromBuffer(detail.toBuffer());
    return sent;
  };

  it("accepts every flag the library defines", function () {
    const sent = asSent(everyKnownFlag());

    assert.strictEqual(sent.flags.toNumber(), 31);
    assert.doesNotThrow(() => assertSupportedIdentityUpdate(sent));
  });

  it("refuses a flag it does not know, like Verus Mobile", function () {
    const detail = everyKnownFlag();

    detail.flags = detail.flags.or(new BN(32));
    const sent = asSent(detail);

    assert.strictEqual(sent.flags.toNumber(), 63);
    assert.throws(() => assertSupportedIdentityUpdate(sent), /Unsupported identity update request flags/);
    assert.throws(
      () =>
        assertRequestDetails(new GenericRequest({ details: [new IdentityUpdateRequestOrdinalVDXFObject({ data: sent })] })),
      /Unsupported identity update request flags/
    );
    assert.throws(
      () => assertSupportedIdentityUpdate(IdentityUpdateRequestDetails.fromJson(sent.toJson())),
      /Unsupported identity update request flags/
    );
  });
});
