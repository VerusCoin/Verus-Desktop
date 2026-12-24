"use strict";

// Each item and statement of a data packet is signed with its own approval, only for a packet in
// the consent window's focused request, and only once.
const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  CompactIAddressObject,
  DataDescriptor,
  DataPacketRequestDetails,
  DataPacketRequestOrdinalVDXFObject,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  DataResponseDetails,
  DataResponseOrdinalVDXFObject,
  GenericRequest,
  GenericResponse,
  SignatureData,
  SignatureDataKey,
  VdxfUniValue,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { createApiAuthorizationRequest } = require("../routes/api/native/irreversibleActionPolicy");
const { ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const ROUTE = "/native/verusid/generic/sign_data_packet";
const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
const USER_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const MAIN_CONTEXT = Object.freeze({
  irreversibleAuthorizationEnabled: true,
  callerAppId: "VERUS_DESKTOP_MAIN",
  callerBuiltin: true,
});

const signatureOf = (index) => ({
  version: 1,
  systemid: ROOT_SYSTEM_ID,
  hashtype: 5,
  signaturehash: String(index).padEnd(64, "0"),
  identityid: USER_ID,
  signaturetype: 1,
  signature: Buffer.alloc(73, 1).toString("base64"),
});

const packet = (text) => {
  const details = new DataPacketRequestDetails({
    signableObjects: [
      text,
      new DataDescriptor({
        version: DataDescriptor.DEFAULT_VERSION,
        objectdata: Buffer.from("the contract text"),
        label: "contract",
      }),
    ],
    statements: ["I agree to the terms"],
  });
  details.flags = details.flags.or(DataPacketRequestDetails.FLAG_FOR_USERS_SIGNATURE);
  return details;
};

const requestHex = (...packets) =>
  new GenericRequest({
    details: packets.map((data) => new DataPacketRequestOrdinalVDXFObject({ data })),
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
    signature: new VerifiableSignatureData({
      version: VerifiableSignatureData.DEFAULT_VERSION,
      systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
      identityID: CompactIAddressObject.fromAddress(USER_ID),
      signatureAsVch: Buffer.alloc(65, 1),
    }),
  }).toBuffer().toString("hex");

// A focused consent window for `request`, and the bytes the daemon was asked to sign.
const openPacket = async (request) => {
  const handlers = new Map();
  const signed = [];
  let onComplete;
  const window = {
    id: 3,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    once() {},
    webContents: { isDestroyed: () => false, send() {} },
  };
  const api = {
    log() {},
    setPost(route, handler) {
      handlers.set(route, handler);
    },
    startPlugin(id, builtin, onResult, onFinishLoad) {
      onComplete = onResult;
      onFinishLoad(window);
    },
    native: {
      verusid: { generic: {} },
      verify_hash: async () => true,
      get_identity: async (coin, address) => ({ canspendfor: true, identity: { identityaddress: address } }),
      sign_data: async (coin, params) => {
        signed.push(Buffer.from(params.messagehex, "hex").toString("utf8"));
        return { signaturedata: signatureOf(signed.length) };
      },
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/native/verusid/generic/DataPacket/signDataPacket").default(api);
  require("../routes/api/native/verusid/generic/verifyGenericRequest").default(api);

  const delivered = api.openDeeplink(
    { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: request },
    { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
  );
  delivered.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  await handlers.get("/native/verusid/generic/verify_generic_request")(
    { api_header: CONSENT, body: { chainTicker: ROOT_SYSTEM_NAME, request } },
    { send() {} }
  );

  const sign = async (objectIndex, signedRequest = request, detailIndex = 0, chainTicker = "VRSCTEST") => {
    let sent;
    await handlers.get(ROUTE)(
      {
        api_header: CONSENT,
        body: {
          chainTicker,
          request: signedRequest,
          detailIndex,
          objectIndex,
          address: USER_ID,
        },
      },
      { send: (value) => (sent = JSON.parse(value)) }
    );
    return sent;
  };

  // An answer to the request, as the consent window would send it back to Desktop.
  const parsedRequest = new GenericRequest();
  parsedRequest.fromBuffer(Buffer.from(request, "hex"));
  const answer = (signatures = [1, 2, 3]) => {
    const response = new GenericResponse({
      requestHash: parsedRequest.getRawDataSha256(),
      details: [
        new DataResponseOrdinalVDXFObject({
          data: new DataResponseDetails({
            data: new DataDescriptor({
              version: DataDescriptor.DEFAULT_VERSION,
              objectdata: new VdxfUniValue({
                values: signatures.map((index) => ({
                  [SignatureDataKey.vdxfid]: SignatureData.fromJson(signatureOf(index)),
                })),
              }).toBuffer(),
            }),
          }),
        }),
      ],
      signature: new VerifiableSignatureData({
        version: VerifiableSignatureData.DEFAULT_VERSION,
        systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
        identityID: CompactIAddressObject.fromAddress(USER_ID),
      }),
    });
    response.setIsTestnet();
    return response.toBuffer().toString("hex");
  };
  const signAll = async () => {
    for (const objectIndex of [0, 1, 2]) await sign(objectIndex);
  };

  return { api, sign, signAll, signed, delivered, answer, finish: (data) => onComplete(data) };
};

describe("data packet signing", function () {
  const promptOf = (objectIndex, detailIndex = 0) => {
    const prompt = createApiAuthorizationRequest(
      ROUTE,
      {
        chainTicker: "VRSCTEST",
        request: requestHex(packet("hello")),
        detailIndex,
        objectIndex,
        address: USER_ID,
      },
      { ...MAIN_CONTEXT, callerAppId: "VERUS_LOGIN_CONSENT_UI" }
    );
    return JSON.parse(prompt.detail.split("Details:\n")[1].split("\n\nIf you")[0]);
  };

  it("signs one item or statement per call, items first", async function () {
    const { sign, signed } = await openPacket(requestHex(packet("hello")));

    assert.deepEqual(await sign(0), { msg: "success", result: signatureOf(1) });
    assert.equal((await sign(2)).msg, "success");
    assert.deepEqual([signed[0], signed[1]], ["hello", "I agree to the terms"]);
  });

  it("signs each item of each packet of the focused request once", async function () {
    const { sign, signed } = await openPacket(requestHex(packet("one"), packet("two")));

    assert.equal((await sign(0)).msg, "success");
    assert.match((await sign(0)).result, /not part of the focused login-consent request/);
    assert.equal((await sign(1)).msg, "success");
    assert.equal((await sign(0, undefined, 1)).msg, "success");
    assert.match((await sign(5)).result, /not part of the focused login-consent request/);
    assert.equal(signed.length, 3);
  });

  it("signs only on Desktop's chain", async function () {
    const { sign, signed } = await openPacket(requestHex(packet("hello")));
    const other = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";

    assert.match((await sign(0, undefined, 0, other)).result, new RegExp(`This data packet is for ${other}`));
    assert.equal(signed.length, 0);
    assert.equal((await sign(0)).msg, "success");
  });

  it("refuses a packet that is not in the focused request", async function () {
    const { sign, signed } = await openPacket(requestHex(packet("hello")));

    assert.match((await sign(0, requestHex(packet("something else")))).result, /not part of the focused/);
    assert.equal(signed.length, 0);
  });

  it("shows the one item it signs in its approval", function () {
    assert.equal(promptOf(0).item, "1 of 3");
    assert.equal(promptOf(0).text, "hello");
    assert.equal(promptOf(0).signingIdentity, USER_ID);
    assert.equal(promptOf(1).label, "contract");
    assert.equal(promptOf(1).dataText, "the contract text");
    assert.equal(promptOf(2).statement, "I agree to the terms");
    assert.equal(promptOf(2).item, "3 of 3");
  });

  it("refuses an item or packet that is not there before any prompt", function () {
    assert.throws(() => promptOf(3), /item not found/);
    assert.throws(() => promptOf(0, 4), /not found at specified index/);
  });

  it("keeps /native/sign_data to the main window", function () {
    assert.ok(createApiAuthorizationRequest("/native/sign_data", {}, MAIN_CONTEXT));
    assert.throws(
      () => createApiAuthorizationRequest("/native/sign_data", {}, {
        ...MAIN_CONTEXT,
        callerAppId: "VERUS_LOGIN_CONSENT_UI",
      }),
      /restricted to the main application/
    );
  });
});

describe("generic response delivery", function () {
  it("signs the reply only when it holds the signatures Desktop made", async function () {
    const { api, signAll, answer } = await openPacket(requestHex(packet("hello")));
    const mismatch = /The response does not match what Desktop did for this request/;

    assert.throws(() => api.genericRequestUi.beginPendingGenericResponse(answer()), mismatch);
    await signAll();
    assert.throws(() => api.genericRequestUi.beginPendingGenericResponse(answer([1, 2, 9])), mismatch);
    assert.throws(() => api.genericRequestUi.beginPendingGenericResponse(answer([1, 2])), mismatch);
    api.genericRequestUi.beginPendingGenericResponse(answer()).consume(answer());
  });

  it("refuses a response Desktop did not sign for the request", async function () {
    const { api, signAll, delivered, answer, finish } = await openPacket(requestHex(packet("hello")));
    await signAll();
    const signedAnswer = answer();

    api.genericRequestUi.beginPendingGenericResponse(signedAnswer).consume(signedAnswer);
    await finish({ type: "v2", response: answer([3, 2, 1]), uris: [] });
    await assert.rejects(delivered, /only delivers the response it signed/);
  });

  it("lets a request with nothing to answer end without a reply", async function () {
    const { delivered, finish } = await openPacket(requestHex(packet("hello")));

    await finish({});
    assert.equal(await delivered, undefined);
  });

  it("refuses an untyped result that carries a response", async function () {
    const { delivered, answer, finish } = await openPacket(requestHex(packet("hello")));

    await finish({ response: answer(), redirect: null });
    await assert.rejects(delivered, /does not match the original request/);
  });

  it("delivers the response Desktop signed", async function () {
    const { api, signAll, delivered, answer, finish } = await openPacket(requestHex(packet("hello")));
    await signAll();
    const signedAnswer = answer();

    api.genericRequestUi.beginPendingGenericResponse(signedAnswer).consume(signedAnswer);
    await finish({ type: "v2", response: signedAnswer, uris: [] });
    assert.equal(await delivered, signedAnswer);
  });
});

describe("data packet rules", function () {
  const {
    assertDataPacketIsForSigning,
  } = require("../routes/api/native/verusid/generic/DataPacket/signDataPacket");
  const withFlags = (...flags) => {
    const details = new DataPacketRequestDetails({ signableObjects: ["hello"] });

    for (const flag of flags) details.flags = details.flags.or(flag);

    return details;
  };

  it("accepts a packet for the user's signature", function () {
    assert.doesNotThrow(() => assertDataPacketIsForSigning(packet("hello")));
  });

  it("refuses a packet that is not for the user's signature", function () {
    assert.throws(() => assertDataPacketIsForSigning(withFlags()), /for the user's signature/);
  });

  it("refuses a packet for transmittal to the user", function () {
    assert.throws(
      () =>
        assertDataPacketIsForSigning(
          withFlags(
            DataPacketRequestDetails.FLAG_FOR_USERS_SIGNATURE,
            DataPacketRequestDetails.FLAG_FOR_TRANSMITTAL_TO_USER
          )
        ),
      /transmittal to the user is not supported/
    );
  });

  it("refuses a packet with nothing to sign", function () {
    const details = packet("hello");

    details.signableObjects = [];
    assert.throws(() => assertDataPacketIsForSigning(details), /at least one signable object/);
  });
});
