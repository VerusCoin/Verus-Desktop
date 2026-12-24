const assert = require("assert");
const { describe, it } = require("node:test");
const {
  AppEncryptionRequestDetails,
  CompactIAddressObject,
} = require("verus-typescript-primitives");

const CHAIN = "VRSCTEST";
const USER_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const APP_ID = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
const DERIVATION_ID = "iB5PRXMHLYcNtM8dfLB6KwfJrHU2mKDYuU";
const USER_ZADDRESS =
  "zs1anxaua04mnl7dz2mjpflhw0mt73uxy9rjac53lgduk02kh3lnf0hxufk9d76j5uep5j55f5h5rk";
const ROUTE = "/native/verusid/generic/execute_app_encryption_request";

// What the daemon returns for one derivation, marked by the call's encryptionindex.
const daemonKeys = (index, withSecret) => ({
  address: `zs1-app-address-${index}`,
  extendedviewingkey: `zxviews-app-${index}`,
  ivk: String(index % 10).repeat(64),
  ...(withSecret ? { extendedspendingkey: `secret-extended-key-${index}` } : {}),
});

const appKeysRequest = ({ derivationNumber = 3, secondaryDerivationID, secondary = 0, returnESK } = {}) => {
  let flags = 0;
  if (secondaryDerivationID) flags |= AppEncryptionRequestDetails.FLAG_HAS_SECONDARY_DERIVATION_ID.toNumber();
  if (returnESK) flags |= AppEncryptionRequestDetails.FLAG_RETURN_ESK.toNumber();
  return AppEncryptionRequestDetails.fromJson({
    version: 1,
    flags,
    derivationnumber: derivationNumber,
    secondaryderivationid: secondaryDerivationID
      ? CompactIAddressObject.fromAddress(secondaryDerivationID).toJson()
      : undefined,
    secondaryderivationnumber: secondary,
  });
};

// A Desktop API with a daemon that records each z_getencryptionaddress call.
const createApi = ({ privateaddress = USER_ZADDRESS } = {}) => {
  const calls = [];
  const posts = new Map();
  const api = {
    native: {
      verusid: { generic: {} },
      async get_identity(coin, id) {
        assert.strictEqual(id, USER_ID);
        return { identity: { identityaddress: USER_ID, privateaddress } };
      },
      async z_get_encryption_address(coin, args) {
        calls.push(args);
        return daemonKeys(args.encryptionindex, args.returnsecret);
      },
    },
    setPost(url, handler, forceEncryption) {
      posts.set(url, { handler, forceEncryption });
    },
  };
  require("../routes/api/native/verusid/generic/AppEncryption/executeAppEncryptionRequest").default(api);
  return { api, calls, posts };
};

const derive = (api, detail) =>
  api.native.verusid.generic.execute_app_encryption_request(CHAIN, detail, USER_ID, APP_ID);

describe("app encryption keys", function () {
  it("derives from the identity's own z key, like Verus Mobile", async function () {
    const { api, calls } = createApi();

    const keys = await derive(api, appKeysRequest({ derivationNumber: 3 }));

    assert.deepStrictEqual(calls, [
      {
        address: USER_ZADDRESS,
        fromid: USER_ID,
        toid: APP_ID,
        encryptionindex: 3,
        returnsecret: false,
      },
    ]);
    assert.deepStrictEqual(keys, {
      address: "zs1-app-address-3",
      extendedViewingKey: "zxviews-app-3",
      incomingViewingKey: "3".repeat(64),
      extendedSpendingKey: undefined,
    });
  });

  it("derives a second time from the app's key for a secondaryDerivationID", async function () {
    const { api, calls } = createApi();

    const keys = await derive(
      api,
      appKeysRequest({ derivationNumber: 3, secondaryDerivationID: DERIVATION_ID, secondary: 7 })
    );

    assert.deepStrictEqual(calls, [
      {
        address: USER_ZADDRESS,
        fromid: USER_ID,
        toid: APP_ID,
        encryptionindex: 3,
        returnsecret: true,
      },
      {
        rootkey: "secret-extended-key-3",
        fromid: USER_ID,
        toid: DERIVATION_ID,
        encryptionindex: 7,
        returnsecret: false,
      },
    ]);
    // Only the second result is returned, and no spending key unless the request asks for one.
    assert.deepStrictEqual(keys, {
      address: "zs1-app-address-7",
      extendedViewingKey: "zxviews-app-7",
      incomingViewingKey: "7".repeat(64),
      extendedSpendingKey: undefined,
    });
  });

  it("returns the spending key only when the request asks for it", async function () {
    const { api, calls } = createApi();

    const keys = await derive(api, appKeysRequest({ returnESK: true }));

    assert.strictEqual(calls[0].returnsecret, true);
    assert.strictEqual(keys.extendedSpendingKey, "secret-extended-key-3");
  });

  it("refuses an identity without a private address", async function () {
    const { api, calls } = createApi({ privateaddress: null });

    await assert.rejects(derive(api, appKeysRequest()), /has no private address/);
    assert.strictEqual(calls.length, 0);
  });

  it("refuses an index the daemon can't derive", async function () {
    const { api, calls } = createApi();

    await assert.rejects(
      derive(api, appKeysRequest({ derivationNumber: 2147483648 })),
      /Invalid derivation number/
    );
    assert.strictEqual(calls.length, 0);
  });

  it("only answers over the encrypted API channel", function () {
    const { posts } = createApi();

    assert.strictEqual(posts.get(ROUTE).forceEncryption, true);
  });

  it("keeps z_getencryptionaddress keys out of the logs", async function () {
    let options;
    const api = {
      native: {
        async callDaemon(coin, cmd, params, callOptions) {
          options = callOptions;
          return daemonKeys(0, false);
        },
      },
      setPost() {},
    };
    require("../routes/api/native/zgetencryptionaddress").default(api);

    await api.native.z_get_encryption_address(CHAIN, { rootkey: "secret" });

    assert.deepStrictEqual(options, { redactLogs: true });
  });
});
