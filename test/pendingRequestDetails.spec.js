"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const BN = require("bn.js");
const {
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationResponseDetails,
  AuthenticationResponseOrdinalVDXFObject,
  CompactIAddressObject,
  DEST_PKH,
  fromBase58Check,
  GENERIC_REQUEST_DEEPLINK_VDXF_KEY,
  GenericRequest,
  GenericResponse,
  IdentityUpdateRequestDetails,
  LOGIN_CONSENT_REQUEST_VDXF_KEY,
  LoginConsentDecision,
  LoginConsentRequest,
  LoginConsentResponse,
  IdentityUpdateRequestOrdinalVDXFObject,
  SaplingPaymentAddress,
  TransferDestination,
  VerifiableSignatureData,
  VerusIDSignature,
  VerusPayInvoiceDetails,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  IDENTITY_VIEW,
  RequestedPermission,
} = require("verus-typescript-primitives");
const { IS_TESTNET, ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const CONSENT = { api_header: { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true } };
const REQUEST_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const VERIFY_ROUTE = "/native/verusid/generic/verify_generic_request";
const OTHER_CHAIN = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";

const appKeysDetail = (derivationNumber) =>
  new AppEncryptionRequestDetails({
    flags: new BN(0),
    encryptResponseToAddress: new SaplingPaymentAddress({
      d: Buffer.alloc(11, 1),
      pkD: Buffer.alloc(32, 2),
    }),
    derivationNumber: new BN(derivationNumber),
    requestID: CompactIAddressObject.fromAddress(REQUEST_ID),
  });

const identityUpdateDetail = () =>
  IdentityUpdateRequestDetails.fromCLIJson(
    { name: "sub", parent: REQUEST_ID, primaryaddresses: ["RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF"] },
    { requestid: CompactIAddressObject.fromAddress(REQUEST_ID).toJson() }
  );

const invoiceDetail = () =>
  new VerusPayInvoiceDetails({
    requestedcurrencyid: ROOT_SYSTEM_ID,
    amount: new BN(100000000),
    destination: new TransferDestination({
      type: DEST_PKH,
      destinationBytes: fromBase58Check("RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF").hash,
    }),
  });

const signature = () =>
  new VerifiableSignatureData({
    version: VerifiableSignatureData.DEFAULT_VERSION,
    systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
    identityID: CompactIAddressObject.fromAddress(REQUEST_ID),
    signatureAsVch: Buffer.alloc(65, 1),
  });

const callRoute = async (routes, route, body) => {
  let sent;
  await routes.get(route)({ ...CONSENT, body }, { send: (value) => (sent = JSON.parse(value)) });
  return sent;
};

// Opens a consent window for a request holding one app keys and one identity update detail.
// sealed: whether the request names an encryptResponseToAddress for its answer.
const openWindow = async ({
  sealed = false,
  signed = true,
  verify = true,
  signatureValid = true,
  chainTicker = ROOT_SYSTEM_NAME,
  details = [
    new AuthenticationRequestOrdinalVDXFObject({
      data: new AuthenticationRequestDetails({ requestID: CompactIAddressObject.fromAddress(REQUEST_ID) }),
    }),
    new AppEncryptionRequestOrdinalVDXFObject({ data: appKeysDetail(0) }),
    new IdentityUpdateRequestOrdinalVDXFObject({ data: identityUpdateDetail() }),
  ],
} = {}) => {
  let focused = true;
  const window = {
    id: 7,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => focused,
    once() {},
    webContents: { isDestroyed: () => false, send() {} },
  };
  const routes = new Map();
  const api = {
    native: {
      verusid: { login: {}, provision: {}, generic: {} },
      async verify_hash() {
        return signatureValid;
      },
    },
    log() {},
    setPost(route, handler) {
      routes.set(route, handler);
    },
    startPlugin(id, builtin, onComplete, onFinishLoad) {
      onFinishLoad(window);
    },
  };
  require("./loadConsentUi")(api, {
    httpClient: { async post() {} },
    shell: { async openExternal() {} },
  });
  require("../routes/api/native/verusid/generic/verifyGenericRequest").default(api);

  const request = new GenericRequest({
    details,
    // On behalf of an app, so the window has a credential scope (snapshotDeeplinkRequest).
    appOrDelegatorID: signed ? CompactIAddressObject.fromAddress(REQUEST_ID) : undefined,
    encryptResponseToAddress: sealed
      ? new SaplingPaymentAddress({ d: Buffer.alloc(11, 4), pkD: Buffer.alloc(32, 5) })
      : undefined,
    signature: signed ? signature() : undefined,
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
  });
  const hex = request.toBuffer().toString("hex");
  api.openDeeplink(
    { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: hex },
    { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
  ).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));

  const verifyRequest = () => callRoute(routes, VERIFY_ROUTE, { chainTicker, request: hex });
  if (verify) await verifyRequest();

  const answer = () =>
    new GenericResponse({
      requestHash: request.getRawDataSha256(),
      details: [
        new AuthenticationResponseOrdinalVDXFObject({
          data: new AuthenticationResponseDetails({
            requestID: CompactIAddressObject.fromAddress(REQUEST_ID),
          }),
        }),
      ],
    })
      .toBuffer()
      .toString("hex");

  return { api, request, routes, answer, verifyRequest, blur: () => { focused = false; } };
};

describe("execute routes only run details of the focused request", function () {
  it("lets the consent window execute each detail of its request once", async function () {
    const { api } = await openWindow();
    const appKeys = appKeysDetail(0).toJson();
    const update = identityUpdateDetail().toJson();

    const claim = api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeys, undefined, REQUEST_ID);
    claim.consume();
    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeys, undefined, REQUEST_ID),
      /not part of the focused login-consent request/
    );

    api.genericRequestUi.beginCallerDetail(CONSENT, "identity-update", update).consume();
    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "identity-update", update),
      /not part of the focused/
    );
  });

  it("puts a detail back when executing it failed", async function () {
    const { api } = await openWindow();
    const appKeys = appKeysDetail(0).toJson();

    api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeys, undefined, REQUEST_ID).release();
    api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeys, undefined, REQUEST_ID).consume();
  });

  it("refuses a detail the request does not hold, or an unfocused window", async function () {
    const { api, blur } = await openWindow();

    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeysDetail(5).toJson(), undefined, REQUEST_ID),
      /not part of the focused/
    );
    blur();
    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeysDetail(0).toJson(), undefined, REQUEST_ID),
      /not part of the focused/
    );
  });

  it("only lets a window read saved credentials if its answer must leave encrypted", async function () {
    const plain = await openWindow();
    const sealed = await openWindow({ sealed: true });

    assert.strictEqual(plain.api.genericRequestUi.hasPendingCredentialScope(REQUEST_ID), false);
    assert.strictEqual(sealed.api.genericRequestUi.hasPendingCredentialScope(REQUEST_ID), true);
  });

  it("gives a v1 login window no saved credentials, since it can't ask for encryption", async function () {
    const api = {
      native: { verusid: { login: {}, provision: {} } },
      log() {},
      setPost() {},
      startPlugin(id, builtin, onComplete, onFinishLoad) {
        onFinishLoad({
          id: 8,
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
      shell: { async openExternal() {} },
    });
    const login = new LoginConsentRequest({
      system_id: "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV",
      signing_id: REQUEST_ID,
      challenge: {
        challenge_id: REQUEST_ID,
        requested_access: [new RequestedPermission(IDENTITY_VIEW.vdxfid)],
        created_at: 1664382484,
      },
    });
    api
      .openDeeplink(
        { id: LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid, data: login },
        { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
      )
      .catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    assert.strictEqual(api.genericRequestUi.hasPendingCredentialScope(REQUEST_ID), false);
  });
});

describe("identity update uploads through the consent routes", function () {
  const { getDataKey, Identity, IdentityScript } = require("verus-typescript-primitives");
  const PREVIEW_ROUTE = "/native/verusid/identity/preview_identity_update_request";
  const EXECUTE_ROUTE = "/native/verusid/identity/execute_identity_update_request";
  const NAMED_KEY = "alice.vrsctest::lab.note";
  const KEY_ID = getDataKey(NAMED_KEY).id;
  const PRIMARY = "RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF";
  const SUB_ID = "iBvyi1nuCrTA4g44xN9N7EU1t6a7gwb4h8";
  const FEE = `0.0001 ${ROOT_SYSTEM_NAME}`;
  const upload = (key, data) =>
    IdentityUpdateRequestDetails.fromCLIJson(
      { name: "sub", parent: REQUEST_ID, contentmultimap: { [key]: { data: { createmmr: true, ...data } } } },
      { requestid: CompactIAddressObject.fromAddress(REQUEST_ID).toJson() }
    );
  const asSent = (detail) => {
    const sent = new IdentityUpdateRequestDetails();

    sent.fromBuffer(detail.toBuffer());
    return sent;
  };
  const openWith = async (detail) => {
    const opened = await openWindow({ details: [new IdentityUpdateRequestOrdinalVDXFObject({ data: asSent(detail) })] });
    const updates = [];
    const script = IdentityScript.fromIdentity(
      Identity.fromJson({
        version: 3,
        flags: 0,
        name: "sub",
        parent: REQUEST_ID,
        systemid: ROOT_SYSTEM_ID,
        identityaddress: SUB_ID,
        primaryaddresses: [PRIMARY],
        minimumsignatures: 1,
        revocationauthority: SUB_ID,
        recoveryauthority: SUB_ID,
        timelock: 0,
      })
    )
      .toBuffer()
      .toString("hex");

    Object.assign(opened.api.native, {
      async get_identity() {
        return {
          txid: "ab".repeat(32),
          canspendfor: true,
          identity: { identityaddress: SUB_ID, primaryaddresses: [PRIMARY], minimumsignatures: 1, flags: 0 },
        };
      },
      async get_identity_content(coin, owner) {
        return { status: "active", identity: { identityaddress: owner, contentmultimap: {} } };
      },
      async update_identity(coin, json, returntx) {
        updates.push({ json, returntx });
        return returntx ? "unsignedtx" : "cd".repeat(32);
      },
      async callDaemon(coin, method) {
        return method === "getinfo" ? { blocks: 1000 } : { vout: [{ scriptPubKey: { hex: script } }] };
      },
    });
    opened.api.native.verusid.identity = {};
    require("../routes/api/native/verusid/identity/executeIdentityUpdateRequest")(opened.api);

    return { ...opened, updates };
  };

  it("quotes an upload under a key the signer named, from the JSON the window hands over", async function () {
    const detail = upload(NAMED_KEY, { message: "hello lab" });
    const { routes, updates } = await openWith(detail);
    const sent = await callRoute(routes, PREVIEW_ROUTE, {
      chainTicker: ROOT_SYSTEM_NAME,
      detailJSON: asSent(detail).toJson(),
    });

    assert.strictEqual(sent.msg, "success", sent.result);
    assert.strictEqual(sent.result.label, FEE);
    assert.deepStrictEqual(updates.map((update) => update.returntx), [true]);
    assert.deepStrictEqual(updates[0].json.contentmultimap[KEY_ID], {
      data: { createmmr: true, message: "hello lab", hashtype: "sha256" },
    });
  });

  it("refuses the same upload when the key was named by nobody", async function () {
    const detail = upload(KEY_ID, { message: "hello lab" });
    const { routes, updates } = await openWith(detail);
    const sent = await callRoute(routes, PREVIEW_ROUTE, {
      chainTicker: ROOT_SYSTEM_NAME,
      detailJSON: asSent(detail).toJson(),
    });

    assert.deepStrictEqual(sent, { msg: "error", result: `Cannot update with unknown key ${KEY_ID}` });
    assert.deepStrictEqual(updates, []);
  });

  it("refuses an upload the window swapped for another one", async function () {
    const { routes, updates } = await openWith(upload(NAMED_KEY, { message: "hello lab" }));
    const sent = await callRoute(routes, EXECUTE_ROUTE, {
      chainTicker: ROOT_SYSTEM_NAME,
      detailJSON: asSent(upload(NAMED_KEY, { message: "something else" })).toJson(),
      networkFee: FEE,
    });

    assert.strictEqual(sent.msg, "error");
    assert.match(sent.result, /not part of the focused login-consent request/);
    assert.deepStrictEqual(updates, []);
  });
});

describe("Desktop checks the request signature itself", function () {
  const NOT_VERIFIED = /Desktop has not verified the signature of this request/;

  it("acts on nothing until it has verified the request's signature", async function () {
    const { api, answer, verifyRequest } = await openWindow({ sealed: true, verify: false });
    const appKeys = appKeysDetail(0).toJson();

    assert.throws(() => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeys, undefined, REQUEST_ID), NOT_VERIFIED);
    assert.strictEqual(api.genericRequestUi.pendingRequestOf("app-encryption", appKeys), undefined);
    assert.strictEqual(api.genericRequestUi.hasPendingCredentialScope(REQUEST_ID), false);
    assert.throws(() => api.genericRequestUi.beginPendingGenericResponse(answer()), NOT_VERIFIED);

    assert.deepStrictEqual(await verifyRequest(), { msg: "success", result: { verified: true } });
    api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeys, undefined, REQUEST_ID).consume();
    assert.strictEqual(api.genericRequestUi.hasPendingCredentialScope(REQUEST_ID), true);
  });

  it("stays locked when the signature does not verify", async function () {
    const { api } = await openWindow({ signatureValid: false });

    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeysDetail(0).toJson(), undefined, REQUEST_ID),
      NOT_VERIFIED
    );
  });

  it("only counts a check on Desktop's own network", async function () {
    const { api } = await openWindow({ chainTicker: OTHER_CHAIN });

    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeysDetail(0).toJson(), undefined, REQUEST_ID),
      NOT_VERIFIED
    );
  });

  it("lets an unsigned invoice through, like Verus Mobile", async function () {
    const { api } = await openWindow({
      signed: false,
      verify: false,
      details: [new VerusPayInvoiceDetailsOrdinalVDXFObject({ data: invoiceDetail() })],
    });

    api.genericRequestUi.beginCallerDetail(CONSENT, "invoice", invoiceDetail()).consume();
  });

  it("never opens an unsigned request for anything else", async function () {
    const { api } = await openWindow({ signed: false, verify: false });

    assert.throws(
      () => api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeysDetail(0).toJson(), undefined, REQUEST_ID),
      /This request detail is not part of the focused login-consent request/
    );
  });

  it("answers a v1 login only after verify_request", async function () {
    const routes = new Map();
    const api = {
      native: {
        verusid: { login: {}, provision: {} },
        async verify_hash() {
          return true;
        },
        async get_currency() {
          return { name: ROOT_SYSTEM_NAME };
        },
      },
      log() {},
      setPost(route, handler) {
        routes.set(route, handler);
      },
      startPlugin(id, builtin, onComplete, onFinishLoad) {
        onFinishLoad({
          id: 9,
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
      shell: { async openExternal() {} },
    });
    require("../routes/api/native/verusid/login/verifyRequest").default(api);
    const login = new LoginConsentRequest({
      system_id: ROOT_SYSTEM_ID,
      signing_id: REQUEST_ID,
      signature: new VerusIDSignature({ signature: Buffer.alloc(65, 1).toString("base64") }),
      challenge: {
        challenge_id: REQUEST_ID,
        requested_access: [new RequestedPermission(IDENTITY_VIEW.vdxfid)],
        created_at: 1664382484,
      },
    });
    api
      .openDeeplink(
        { id: LOGIN_CONSENT_REQUEST_VDXF_KEY.vdxfid, data: login },
        { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
      )
      .catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    const response = new LoginConsentResponse({
      system_id: ROOT_SYSTEM_ID,
      signing_id: REQUEST_ID,
      decision: new LoginConsentDecision({
        decision_id: REQUEST_ID,
        request: login,
        created_at: 1664382485,
      }),
    });

    assert.strictEqual(api.loginConsentUi.hasPendingResponse(response), false);
    assert.throws(() => api.loginConsentUi.beginPendingResponse(response), NOT_VERIFIED);

    const verified = await callRoute(routes, "/native/verusid/login/verify_request", {
      chainTicker: ROOT_SYSTEM_NAME,
      request: JSON.parse(JSON.stringify(login)),
    });
    assert.deepStrictEqual(verified, { msg: "success", result: { verified: true } });
    assert.strictEqual(api.loginConsentUi.hasPendingResponse(response), true);
  });
});

describe("saved logins in the reply", function () {
  const {
    AuthenticationRequestDetails,
    AuthenticationRequestOrdinalVDXFObject,
    Credential,
    DATA_TYPE_OBJECT_CREDENTIAL,
    DataDescriptor,
    DataResponseDetails,
    DataResponseOrdinalVDXFObject,
    IDENTITY_CREDENTIAL_PLAINLOGIN,
    UserDataRequestDetails,
    UserDataRequestOrdinalVDXFObject,
    VdxfUniValue,
  } = require("verus-typescript-primitives");
  const FIRST_ID = "iB5PRXMHLYcNtM8dfLB6KwfJrHU2mKDYuU";
  const SECOND_ID = "i3bCS2hfQXktHXHmXEAxKPeby5cb6Px6Le";
  const login = (user) =>
    Credential.fromJson({
      version: 1,
      credentialkey: IDENTITY_CREDENTIAL_PLAINLOGIN.vdxfid,
      credential: [user, "secret"],
      scopes: [REQUEST_ID],
    });
  const openLogins = (signer) =>
    openWindow({
      sealed: true,
      details: [
        new AuthenticationRequestOrdinalVDXFObject({ data: new AuthenticationRequestDetails() }),
        new UserDataRequestOrdinalVDXFObject({
          data: new UserDataRequestDetails({
            flags: new BN(0),
            searchDataKey: [{ [IDENTITY_CREDENTIAL_PLAINLOGIN.vdxfid]: Buffer.alloc(32, 1) }],
            dataType: UserDataRequestDetails.FULL_DATA,
            requestType: UserDataRequestDetails.CREDENTIAL,
            signer: signer == null ? undefined : CompactIAddressObject.fromAddress(signer),
          }),
        }),
      ],
    });
  const replyWith = (request, signer, credential) => {
    const response = new GenericResponse({
      requestHash: request.getRawDataSha256(),
      appOrDelegatorID: CompactIAddressObject.fromAddress(REQUEST_ID),
      details: [
        new AuthenticationResponseOrdinalVDXFObject({ data: new AuthenticationResponseDetails({}) }),
        ...(credential == null
          ? []
          : [
              new DataResponseOrdinalVDXFObject({
                data: new DataResponseDetails({
                  data: new DataDescriptor({
                    version: DataDescriptor.DEFAULT_VERSION,
                    objectdata: new VdxfUniValue({
                      values: [{ [DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: credential }],
                    }).toBuffer(),
                  }),
                }),
              }),
            ]),
      ],
      signature: new VerifiableSignatureData({
        version: VerifiableSignatureData.DEFAULT_VERSION,
        systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
        identityID: CompactIAddressObject.fromAddress(signer),
      }),
    });
    response.setIsTestnet();
    return response.toBuffer().toString("hex");
  };

  it("let the user switch identity on the sign-in screen", async function () {
    const { api } = await openLogins();

    api.genericRequestUi.recordCredentials(REQUEST_ID, FIRST_ID, [login("first")]);
    api.genericRequestUi.recordCredentials(REQUEST_ID, SECOND_ID, [login("second")]);
  });

  it("stop at once when an action already ran with another identity", async function () {
    const { api } = await openWindow({ sealed: true });
    api.genericRequestUi.beginCallerDetail(CONSENT, "app-encryption", appKeysDetail(0).toJson(), FIRST_ID, REQUEST_ID).consume();

    assert.throws(
      () => api.genericRequestUi.recordCredentials(REQUEST_ID, SECOND_ID, [login("second")]),
      /All details in one response must use the same identity/
    );
    api.genericRequestUi.recordCredentials(REQUEST_ID, FIRST_ID, [login("first")]);
  });

  it("only go to the identity the request names", async function () {
    const { api, request } = await openLogins(SECOND_ID);

    assert.throws(
      () => api.genericRequestUi.recordCredentials(REQUEST_ID, FIRST_ID, [login("first")]),
      new RegExp(`This request must be answered by ${SECOND_ID}`)
    );
    api.genericRequestUi.recordCredentials(REQUEST_ID, SECOND_ID, [login("second")]);
    assert.throws(
      () => api.genericRequestUi.beginPendingGenericResponse(replyWith(request, FIRST_ID)),
      /The response does not match what Desktop did for this request/
    );
    api.genericRequestUi.beginPendingGenericResponse(replyWith(request, SECOND_ID, login("second"))).release();
  });

  it("only go out with the identity that signs the reply", async function () {
    const { api, request } = await openLogins();
    api.genericRequestUi.recordCredentials(REQUEST_ID, FIRST_ID, [login("first")]);
    api.genericRequestUi.recordCredentials(REQUEST_ID, SECOND_ID, [login("second")]);

    assert.throws(
      () => api.genericRequestUi.beginPendingGenericResponse(replyWith(request, SECOND_ID, login("first"))),
      /The response does not match what Desktop did for this request/
    );
    api.genericRequestUi.beginPendingGenericResponse(replyWith(request, SECOND_ID, login("second"))).release();
  });
});

describe("requests Desktop opens", function () {
  const { AuthenticationRequestDetails, AuthenticationRequestOrdinalVDXFObject } = require("verus-typescript-primitives");
  const OWN_NETWORK = IS_TESTNET ? GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET) : GenericRequest.BASE_FLAGS;
  const OTHER_NETWORK = IS_TESTNET ? GenericRequest.BASE_FLAGS : GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET);
  const signIn = () => new AuthenticationRequestOrdinalVDXFObject({ data: new AuthenticationRequestDetails() });
  const open = (request) => {
    let windows = 0;
    const api = {
      native: { verusid: { login: {}, provision: {} } },
      log() {},
      setPost() {},
      startPlugin() {
        windows += 1;
      },
    };
    require("./loadConsentUi")(api, {
      httpClient: { async post() {} },
      shell: { async openExternal() {} },
    });
    const result = api.openDeeplink(
      { id: GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid, data: request.toBuffer().toString("hex") },
      { id: "VERUS_DESKTOP_MAIN", search_builtin: true }
    );
    return { result, windows: () => windows };
  };

  it("refuses a request for the other network before any window opens", async function () {
    const { result, windows } = open(new GenericRequest({ details: [signIn()], flags: OTHER_NETWORK }));

    await assert.rejects(
      result,
      new RegExp(`This request was created for ${IS_TESTNET ? "mainnet" : "testnet"}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}`)
    );
    assert.strictEqual(windows(), 0);
  });

  it("refuses a request with no details before any window opens", async function () {
    const { result, windows } = open(
      new GenericRequest({ details: [], flags: OWN_NETWORK.or(GenericRequest.FLAG_MULTI_DETAILS) })
    );

    await assert.rejects(result, /The request contains no details/);
    assert.strictEqual(windows(), 0);
  });

  it("refuses an unsupported request version before any window opens", async function () {
    const { result, windows } = open(
      new GenericRequest({ version: new BN(2), details: [signIn()], flags: OWN_NETWORK })
    );

    await assert.rejects(result, /The request version 2 is unsupported/);
    assert.strictEqual(windows(), 0);
  });

  it("opens a request for its own network", async function () {
    const { windows } = open(new GenericRequest({ details: [signIn()], signature: signature(), flags: OWN_NETWORK }));
    await new Promise((resolve) => setImmediate(resolve));

    assert.strictEqual(windows(), 1);
  });
});
