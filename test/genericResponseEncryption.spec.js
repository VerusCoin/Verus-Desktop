const assert = require("assert");
const { describe, it } = require("node:test");
const { DataDescriptor } = require("verus-typescript-primitives");

const { sealToAddress } = require("../routes/api/native/verusid/generic/encryptGenericResponseDetails");

const CHAIN = "VRSCTEST";
const IDENTITY = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const REPLY_ADDRESS =
  "zs1anxaua04mnl7dz2mjpflhw0mt73uxy9rjac53lgduk02kh3lnf0hxufk9d76j5uep5j55f5h5rk";

const ENCRYPTED_DESCRIPTOR = new DataDescriptor({
  flags: DataDescriptor.FLAG_ENCRYPTED_DATA,
  objectdata: Buffer.alloc(48, 3),
  epk: Buffer.alloc(32, 9),
}).toJson();

// A Desktop API with signdata answered by signdataResult.
const createApi = (signdataResult) => {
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

const encrypt = (api, detailsHex) => sealToAddress(api, CHAIN, IDENTITY, detailsHex, REPLY_ADDRESS);

describe("generic response encryption", function () {
  it("asks the daemon to encrypt the details to the request address", async function () {
    const { api, calls } = createApi({
      mmrdescriptor_encrypted: { datadescriptors: [ENCRYPTED_DESCRIPTOR] },
    });

    assert.deepStrictEqual(await encrypt(api, "abcd"), ENCRYPTED_DESCRIPTOR);
    assert.deepStrictEqual(calls, [
      {
        coin: CHAIN,
        params: { address: IDENTITY, messagehex: "abcd", encrypttoaddress: REPLY_ADDRESS },
        // The details are the plain answer, so the daemon call stays out of the logs.
        options: { redactLogs: true },
      },
    ]);
  });

  it("refuses a descriptor the daemon did not encrypt", async function () {
    const plain = new DataDescriptor({ objectdata: Buffer.from("plain") }).toJson();
    const { api } = createApi({ mmrdescriptor_encrypted: { datadescriptors: [plain] } });

    await assert.rejects(encrypt(api, "abcd"), /did not encrypt/);
  });

  it("refuses a descriptor that carries a key to open it", async function () {
    for (const key of ["ivk", "ssk"]) {
      const withKey = new DataDescriptor({
        flags: DataDescriptor.FLAG_ENCRYPTED_DATA,
        objectdata: Buffer.alloc(48, 3),
        epk: Buffer.alloc(32, 9),
        [key]: Buffer.alloc(32, 5),
      }).toJson();
      const { api } = createApi({ mmrdescriptor_encrypted: { datadescriptors: [withKey] } });

      await assert.rejects(encrypt(api, "abcd"), /decryption key/);
    }
  });

  it("refuses an answer without an encrypted descriptor", async function () {
    const { api } = createApi({ signature: "AQ==" });

    await assert.rejects(encrypt(api, "abcd"), /No encrypted data descriptor/);
  });

});

describe("generic response signature", () => {
  const {
    AuthenticationResponseDetails,
    AuthenticationResponseOrdinalVDXFObject,
    CompactIAddressObject,
    GenericResponse,
    VerifiableSignatureData,
  } = require("verus-typescript-primitives");
  const BN = require("bn.js");

  const signingApi = (verified) => {
    const calls = [];
    const api = {
      native: {
        verusid: { generic: {} },
        async sign_data(coin, params) {
          calls.push(["sign", params.address, params.datahash]);
          return { signature: Buffer.alloc(10, 1).toString("base64") };
        },
        async verify_hash(coin, address, hash) {
          calls.push(["verify", address, hash]);
          return verified;
        },
      },
      setPost() {},
    };
    require("../routes/api/native/verusid/generic/signGenericResponse").default(api);
    return { api, calls };
  };

  const unsignedResponse = () => {
    const response = new GenericResponse({
      requestID: CompactIAddressObject.fromAddress(IDENTITY),
      requestHash: Buffer.alloc(32, 3),
      createdAt: new BN(1),
      details: [
        new AuthenticationResponseOrdinalVDXFObject({
          data: new AuthenticationResponseDetails({
            requestID: CompactIAddressObject.fromAddress(IDENTITY),
          }),
        }),
      ],
      signature: new VerifiableSignatureData({
        version: VerifiableSignatureData.DEFAULT_VERSION,
        systemID: CompactIAddressObject.fromAddress("iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq"),
        identityID: CompactIAddressObject.fromAddress(IDENTITY),
      }),
    });
    response.setSigned();
    return response;
  };

  it("checks the signature over the hash it signed before returning the reply", async () => {
    const { api, calls } = signingApi(true);
    const response = unsignedResponse();
    const hash = response.getRawDataSha256().toString("hex");

    const signed = await api.native.verusid.generic.sign_response(CHAIN, response);

    assert.strictEqual(signed.signature.signatureAsVch.length, 10);
    assert.deepStrictEqual(calls, [
      ["sign", IDENTITY, hash],
      ["verify", IDENTITY, hash],
    ]);
  });

  it("refuses a signature that does not verify, like a half-signed multisig one", async () => {
    const { api } = signingApi(false);

    await assert.rejects(
      api.native.verusid.generic.sign_response(CHAIN, unsignedResponse()),
      /Response failed verification, ensure the identity you selected is still under your control\./
    );
  });
});

describe("the reply Desktop checks before signing", () => {
  const { createHash } = require("crypto");
  const {
    AppEncryptionRequestDetails,
    AppEncryptionRequestOrdinalVDXFObject,
    AuthenticationRequestDetails,
    AuthenticationRequestOrdinalVDXFObject,
    AuthenticationResponseDetails,
    AuthenticationResponseOrdinalVDXFObject,
    CompactIAddressObject,
    Credential,
    DATA_TYPE_OBJECT_CREDENTIAL,
    DataDescriptorOrdinalVDXFObject,
    DataPacketRequestDetails,
    DataPacketRequestOrdinalVDXFObject,
    DataResponseDetails,
    DataResponseOrdinalVDXFObject,
    GenericRequest,
    GenericResponse,
    IDENTITY_CREDENTIAL_PLAINLOGIN,
    IdentityUpdateRequestDetails,
    IdentityUpdateRequestOrdinalVDXFObject,
    IdentityUpdateResponseDetails,
    IdentityUpdateResponseOrdinalVDXFObject,
    SaplingPaymentAddress,
    SignatureData,
    SignatureDataKey,
    UserDataRequestDetails,
    UserDataRequestOrdinalVDXFObject,
    VdxfUniValue,
    VerifiableSignatureData,
  } = require("verus-typescript-primitives");
  const BN = require("bn.js");
  const { assertResponseAnswersRequest } = require("../routes/api/utils/genericResponseAnswers");
  const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");

  const REQUEST_ID = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
  const OTHER_IDENTITY = "iB5PRXMHLYcNtM8dfLB6KwfJrHU2mKDYuU";
  const TXID = "ab".repeat(32);
  const SAME_BYTES_AS_THE_CONSENT_CLIENT = {
    signIn: "2f6293c47f926b35595f3cd89e9d93ecb2b7cf8d237465d4824b946e9ec8f83f",
    identityUpdate: "8fb6e6872fb6208910c44011eef8d56adcb127deb28ddf88bdd26ac31abda25d",
    dataPacket: "36c08154b81810b5a3e858bbf06c68f7ef4725795db48edfbc7b17bec8e8330f",
    appKeys: "19235aa0d6ee2737975ea209e92e91deac5f6f2dfbe091d45c790160836d3a72",
    savedLogins: "1bcaa9cac9ba28f8cea072e71d4b4a9006572a963c17ca69fcc8e172ae39e2ee",
  };
  const requestID = () => CompactIAddressObject.fromAddress(REQUEST_ID);
  const signature = (index) => ({
    version: 1,
    systemid: "iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq",
    hashtype: 5,
    signaturehash: String(index).padEnd(64, "0"),
    identityid: IDENTITY,
    signaturetype: 1,
    signature: Buffer.alloc(73, 1).toString("base64"),
  });
  const login = (user) =>
    Credential.fromJson({
      version: 1,
      credentialkey: IDENTITY_CREDENTIAL_PLAINLOGIN.vdxfid,
      credential: [user, "secret"],
      scopes: [REQUEST_ID],
    });
  const plainDescriptor = (values) =>
    new DataDescriptor({
      version: DataDescriptor.DEFAULT_VERSION,
      objectdata: new VdxfUniValue({ values }).toBuffer(),
    });
  const dataResponse = (data) =>
    new DataResponseOrdinalVDXFObject({ data: new DataResponseDetails({ requestID: requestID(), data }) });

  const parts = {
    signIn: () =>
      new AuthenticationResponseOrdinalVDXFObject({
        data: new AuthenticationResponseDetails({ requestID: requestID() }),
      }),
    identityUpdate: (txid = TXID) =>
      new IdentityUpdateResponseOrdinalVDXFObject({
        data: new IdentityUpdateResponseDetails({
          txid: Buffer.from(txid, "hex").reverse(),
          requestID: requestID(),
        }),
      }),
    dataPacket: (count = 2) =>
      dataResponse(
        plainDescriptor(
          Array.from({ length: count }, (_, index) => ({
            [SignatureDataKey.vdxfid]: SignatureData.fromJson(signature(index)),
          }))
        )
      ),
    appKeys: () => dataResponse(DataDescriptor.fromJson(ENCRYPTED_DESCRIPTOR)),
    savedLogins: (user = "lab-user") =>
      dataResponse(plainDescriptor([{ [DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: login(user) }])),
  };

  const asked = {
    signIn: () =>
      new AuthenticationRequestOrdinalVDXFObject({
        data: new AuthenticationRequestDetails({ requestID: requestID() }),
      }),
    dataPacket: () => {
      const detail = new DataPacketRequestDetails({
        flags: new BN(0),
        signableObjects: ["I agree"],
        statements: ["Signed by me"],
        requestID: requestID(),
      });
      detail.setFlags();
      return new DataPacketRequestOrdinalVDXFObject({ data: detail });
    },
    identityUpdate: () =>
      new IdentityUpdateRequestOrdinalVDXFObject({
        data: IdentityUpdateRequestDetails.fromCLIJson(
          { name: "sub", parent: REQUEST_ID },
          { requestid: requestID().toJson() }
        ),
      }),
    savedLogins: () =>
      new UserDataRequestOrdinalVDXFObject({
        data: new UserDataRequestDetails({
          flags: new BN(0),
          searchDataKey: [{ [IDENTITY_CREDENTIAL_PLAINLOGIN.vdxfid]: Buffer.alloc(32, 1) }],
          dataType: UserDataRequestDetails.FULL_DATA,
          requestType: UserDataRequestDetails.CREDENTIAL,
          requestID: requestID(),
        }),
      }),
    appKeys: () =>
      new AppEncryptionRequestOrdinalVDXFObject({
        data: new AppEncryptionRequestDetails({
          flags: new BN(0),
          derivationNumber: new BN(0),
          encryptResponseToAddress: SaplingPaymentAddress.fromAddressString(REPLY_ADDRESS),
          requestID: requestID(),
        }),
      }),
  };

  const request = (...details) => {
    const generic = new GenericRequest({ details, requestID: requestID() });
    generic.setIsTestnet();
    return generic;
  };
  const reply = (details, { signer = IDENTITY, system = ROOT_SYSTEM_ID, encrypted = false } = {}) => {
    const response = new GenericResponse({
      requestID: requestID(),
      requestHash: Buffer.alloc(32, 3),
      createdAt: new BN(1),
      details: encrypted
        ? [new DataDescriptorOrdinalVDXFObject({ data: DataDescriptor.fromJson(ENCRYPTED_DESCRIPTOR) })]
        : details,
      signature: new VerifiableSignatureData({
        version: VerifiableSignatureData.DEFAULT_VERSION,
        systemID: CompactIAddressObject.fromAddress(system),
        identityID: CompactIAddressObject.fromAddress(signer),
      }),
    });
    response.setIsTestnet();
    if (encrypted) response.flags = response.flags.or(GenericResponse.FLAG_DETAILS_ARE_ENCRYPTED);
    const parsed = new GenericResponse();
    parsed.fromBuffer(response.toBuffer());
    return parsed;
  };
  const desktopDid = (overrides = {}) => ({
    answerOf: (kind, detailJSON) =>
      kind === "identity-update"
        ? TXID
        : kind === "data-packet"
          ? signature(detailJSON.objectIndex)
          : ENCRYPTED_DESCRIPTOR,
    credentialsOf: (identity) => (identity === IDENTITY ? [login("lab-user").toBuffer().toString("hex")] : []),
    identity: IDENTITY,
    ...overrides,
  });
  const check = (generic, response, did = desktopDid()) =>
    assertResponseAnswersRequest(generic, response, did);
  const MISMATCH = /The response does not match what Desktop did for this request/;

  it("builds every part with the same bytes as the consent client", () => {
    for (const [name, hash] of Object.entries(SAME_BYTES_AS_THE_CONSENT_CLIENT)) {
      assert.strictEqual(createHash("sha256").update(parts[name]().toBuffer()).digest("hex"), hash, name);
    }
  });

  it("signs a reply that holds exactly what Desktop did, in request order", () => {
    const generic = request(asked.signIn(), asked.dataPacket(), asked.identityUpdate(), asked.savedLogins());

    check(generic, reply([parts.signIn(), parts.dataPacket(), parts.identityUpdate(), parts.savedLogins()]));
    check(generic, reply([parts.signIn(), parts.dataPacket(), parts.identityUpdate()]));
  });

  it("leaves the sign-in out when app keys are asked for, like the consent client", () => {
    const generic = request(asked.signIn(), asked.appKeys());

    check(generic, reply([parts.appKeys()]));
    assert.throws(() => check(generic, reply([parts.signIn(), parts.appKeys()])), MISMATCH);
  });

  it("signs a storage sign-in with the storage list, and refuses one without it", () => {
    const storageSignIn = new AuthenticationRequestOrdinalVDXFObject({
      data: new AuthenticationRequestDetails({
        requestID: requestID(),
        flags: AuthenticationRequestDetails.FLAG_RETURN_STORAGE_IDENTITIES,
      }),
    });
    const generic = request(storageSignIn);
    const withStorage = (storageIdentities) =>
      new AuthenticationResponseOrdinalVDXFObject({
        data: new AuthenticationResponseDetails({ requestID: requestID(), storageIdentities }),
      });

    check(generic, reply([withStorage([{ identityID: OTHER_IDENTITY, systemID: ROOT_SYSTEM_ID }])]));
    check(generic, reply([withStorage([])]));
    assert.throws(() => check(generic, reply([parts.signIn()])), MISMATCH);
  });

  it("refuses a part Desktop did not produce", () => {
    const generic = request(asked.signIn(), asked.dataPacket(), asked.identityUpdate());

    for (const details of [
      [parts.signIn(), parts.dataPacket(), parts.identityUpdate("cd".repeat(32))],
      [parts.signIn(), parts.dataPacket(1), parts.identityUpdate()],
      [parts.signIn(), parts.identityUpdate()],
      [parts.signIn(), parts.dataPacket(), parts.identityUpdate(), parts.signIn()],
    ]) {
      assert.throws(() => check(generic, reply(details)), MISMATCH);
    }
  });

  it("takes saved logins only from the identity that signs the reply", () => {
    const generic = request(asked.signIn(), asked.savedLogins());

    assert.throws(() => check(generic, reply([parts.signIn(), parts.savedLogins("someone-else")])), MISMATCH);
    assert.throws(
      () => check(generic, reply([parts.signIn(), parts.savedLogins()], { signer: OTHER_IDENTITY }), desktopDid({ identity: null })),
      MISMATCH
    );
  });

  it("refuses a reply signed by another identity, for another system, or already encrypted", () => {
    const generic = request(asked.signIn());

    assert.throws(() => check(generic, reply([parts.signIn()], { signer: OTHER_IDENTITY })), MISMATCH);
    assert.throws(() => check(generic, reply([parts.signIn()], { system: REQUEST_ID })), MISMATCH);
    assert.throws(() => check(generic, reply([parts.signIn()], { encrypted: true })), MISMATCH);
  });

  describe("sign_generic_response", () => {
    const ROUTE = "/native/verusid/generic/sign_generic_response";
    const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };

    const signRoute = (generic) => {
      const posts = new Map();
      const encrypted = [];
      const consumed = [];
      const api = {
        native: {
          verusid: { generic: {} },
          async sign_data(coin, params) {
            if (params.encrypttoaddress == null) {
              return { signature: Buffer.alloc(10, 1).toString("base64") };
            }

            encrypted.push({
              detailsHex: params.messagehex,
              identity: params.address,
              zaddress: params.encrypttoaddress,
            });
            return { mmrdescriptor_encrypted: { datadescriptors: [ENCRYPTED_DESCRIPTOR] } };
          },
          async verify_hash() {
            return true;
          },
          async get_identity(coin, address) {
            return { canspendfor: true, identity: { identityaddress: address } };
          },
        },
        genericRequestUi: {
          beginPendingGenericResponse: () => ({
            request: generic,
            consume: (signed) => consumed.push(signed),
            release() {},
          }),
        },
        setPost(url, handler, forceEncryption) {
          posts.set(url, { handler, forceEncryption });
        },
      };
      require("../routes/api/native/verusid/generic/signGenericResponse").default(api);
      const sign = async (response, chainTicker = CHAIN) => {
        let sent;
        await posts
          .get(ROUTE)
          .handler(
            { api_header: CONSENT, body: { chainTicker, response: response.toBuffer().toString("hex") } },
            { send: (value) => (sent = JSON.parse(value)) }
          );
        return sent;
      };
      return { posts, sign, encrypted, consumed };
    };
    const signedReply = (hex) => {
      const response = new GenericResponse();
      response.fromBuffer(Buffer.from(hex, "hex"));
      return response;
    };

    it("only answers over the encrypted API channel", () => {
      assert.strictEqual(signRoute(request(asked.signIn())).posts.get(ROUTE).forceEncryption, true);
    });

    it("encrypts the checked reply to the request's address, then signs it", async () => {
      const generic = request(asked.signIn());
      generic.encryptResponseToAddress = SaplingPaymentAddress.fromAddressString(REPLY_ADDRESS);
      generic.setFlags();
      const plain = reply([parts.signIn()]);
      const { sign, encrypted, consumed } = signRoute(generic);

      const result = await sign(plain);
      const signed = signedReply(result.result);

      assert.strictEqual(result.msg, "success");
      assert.deepStrictEqual(encrypted, [
        { detailsHex: plain.getDetailsBuffer().toString("hex"), identity: IDENTITY, zaddress: REPLY_ADDRESS },
      ]);
      assert.strictEqual(signed.detailsAreEncrypted(), true);
      assert.strictEqual(signed.details.length, 1);
      assert.deepStrictEqual(consumed, [result.result]);
    });

    it("signs a reply for the consent window only on Desktop's chain", async () => {
      const { sign, consumed } = signRoute(request(asked.signIn()));

      const result = await sign(reply([parts.signIn()]), CHAIN === "VRSC" ? "VRSCTEST" : "VRSC");

      assert.match(result.result, /This response is for/);
      assert.deepStrictEqual(consumed, []);
    });

    it("signs the reply as it is when the request names no address", async () => {
      const { sign, encrypted } = signRoute(request(asked.signIn()));

      const result = await sign(reply([parts.signIn()]));

      assert.strictEqual(signedReply(result.result).detailsAreEncrypted(), false);
      assert.strictEqual(encrypted.length, 0);
    });
  });
});

describe("generic response signature", () => {
  const {
    AuthenticationResponseDetails,
    AuthenticationResponseOrdinalVDXFObject,
    CompactIAddressObject,
    GenericResponse,
    VerifiableSignatureData,
  } = require("verus-typescript-primitives");
  const BN = require("bn.js");

  const signingApi = (verified) => {
    const calls = [];
    const api = {
      native: {
        verusid: { generic: {} },
        async sign_data(coin, params) {
          calls.push(["sign", params.address, params.datahash]);
          return { signature: Buffer.alloc(10, 1).toString("base64") };
        },
        async verify_hash(coin, address, hash) {
          calls.push(["verify", address, hash]);
          return verified;
        },
      },
      setPost() {},
    };
    require("../routes/api/native/verusid/generic/signGenericResponse").default(api);
    return { api, calls };
  };

  const unsignedResponse = () => {
    const response = new GenericResponse({
      requestID: CompactIAddressObject.fromAddress(IDENTITY),
      requestHash: Buffer.alloc(32, 3),
      createdAt: new BN(1),
      details: [
        new AuthenticationResponseOrdinalVDXFObject({
          data: new AuthenticationResponseDetails({
            requestID: CompactIAddressObject.fromAddress(IDENTITY),
          }),
        }),
      ],
      signature: new VerifiableSignatureData({
        version: VerifiableSignatureData.DEFAULT_VERSION,
        systemID: CompactIAddressObject.fromAddress("iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq"),
        identityID: CompactIAddressObject.fromAddress(IDENTITY),
      }),
    });
    response.setSigned();
    return response;
  };

  it("checks the signature over the hash it signed before returning the reply", async () => {
    const { api, calls } = signingApi(true);
    const response = unsignedResponse();
    const hash = response.getRawDataSha256().toString("hex");

    const signed = await api.native.verusid.generic.sign_response(CHAIN, response);

    assert.strictEqual(signed.signature.signatureAsVch.length, 10);
    assert.deepStrictEqual(calls, [
      ["sign", IDENTITY, hash],
      ["verify", IDENTITY, hash],
    ]);
  });

  it("refuses a signature that does not verify, like a half-signed multisig one", async () => {
    const { api } = signingApi(false);

    await assert.rejects(
      api.native.verusid.generic.sign_response(CHAIN, unsignedResponse()),
      /Response failed verification, ensure the identity you selected is still under your control\./
    );
  });
});
