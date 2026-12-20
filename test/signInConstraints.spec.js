"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  AuthenticationResponseDetails,
  AuthenticationResponseOrdinalVDXFObject,
  CompactIAddressObject,
  GenericRequest,
  GenericResponse,
  IdentityUpdateRequestDetails,
  IdentityUpdateRequestOrdinalVDXFObject,
  RecipientConstraint,
  VerifiableSignatureData,
} = require("verus-typescript-primitives");
const { assertAnswerer, assertSignInConstraints } = require("../routes/api/utils/genericRequest");
const { ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

const ROUTE = "/native/verusid/generic/sign_generic_response";
const CONSENT = { app_id: "VERUS_LOGIN_CONSENT_UI", builtin: true };
const USER = "i4nYsQLPqovvcLkuSisCcaFnvTsnEWJYD3";
const OTHER_USER = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const PARENT = "i3f6TcgR1GCoF96Eyn35jwz1ymGGkPHM5x";
const OTHER_PARENT = "i7TZSJRunm1aE74eZytJepQKeZGGjtJKFJ";
const OTHER_SYSTEM = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
const REFUSED = /This sign-in cannot be answered by the identity that signs the reply\./;

const constraint = (type, address) =>
  new RecipientConstraint({ type, identity: CompactIAddressObject.fromAddress(address) });

const signIn = (constraints) =>
  new GenericRequest({
    details: [
      new AuthenticationRequestOrdinalVDXFObject({
        data: new AuthenticationRequestDetails(
          constraints.length > 0 ? { recipientConstraints: constraints } : {}
        ),
      }),
    ],
    flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
  });

const identity = { identityaddress: USER, systemid: ROOT_SYSTEM_ID, parent: PARENT };

const replyFrom = (signer) =>
  new GenericResponse({
    requestHash: Buffer.alloc(32, 7),
    signature: new VerifiableSignatureData({
      version: VerifiableSignatureData.DEFAULT_VERSION,
      systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
      identityID: CompactIAddressObject.fromAddress(signer),
    }),
    details: [
      new AuthenticationResponseOrdinalVDXFObject({ data: new AuthenticationResponseDetails({}) }),
    ],
  })
    .toBuffer()
    .toString("hex");

const signingRoute = (request) => {
  const handlers = new Map();
  const lookups = [];
  let signed = 0;
  const api = {
    setPost(route, handler) {
      handlers.set(route, handler);
    },
    genericRequestUi: {
      beginPendingGenericResponse: () => ({ request, consume() {}, release() {} }),
    },
    native: {
      verusid: { generic: {} },
      sign_data: async () => {
        signed += 1;
        return { signature: "AQ==" };
      },
      verify_hash: async () => true,
      get_identity: async (coin, address) => {
        lookups.push(address);
        return { canspendfor: true, identity: { ...identity, identityaddress: address } };
      },
    },
  };
  require("../routes/api/native/verusid/generic/signGenericResponse").default(api);

  const sign = async (signer) => {
    let sent;
    await handlers.get(ROUTE)(
      { api_header: CONSENT, body: { chainTicker: ROOT_SYSTEM_NAME, response: replyFrom(signer) } },
      { send: (value) => (sent = JSON.parse(value)) }
    );
    return sent;
  };

  return { sign, lookups, signed: () => signed };
};

describe("sign-in constraints are checked when the reply is signed", function () {
  it("accepts any identity when the sign-in names none", function () {
    assertSignInConstraints(signIn([]), identity);
  });

  it("accepts the required identity and refuses another", function () {
    const request = signIn([constraint(RecipientConstraint.REQUIRED_ID, USER)]);

    assertSignInConstraints(request, identity);
    assert.throws(
      () => assertSignInConstraints(request, { ...identity, identityaddress: OTHER_USER }),
      REFUSED
    );
  });

  it("accepts any one of several required identities", function () {
    const request = signIn([
      constraint(RecipientConstraint.REQUIRED_ID, OTHER_USER),
      constraint(RecipientConstraint.REQUIRED_ID, USER),
    ]);

    assertSignInConstraints(request, identity);
  });

  it("refuses an identity on another system", function () {
    const request = signIn([constraint(RecipientConstraint.REQUIRED_SYSTEM, ROOT_SYSTEM_ID)]);

    assertSignInConstraints(request, identity);
    assert.throws(
      () => assertSignInConstraints(request, { ...identity, systemid: OTHER_SYSTEM }),
      REFUSED
    );
  });

  it("refuses an identity under another parent", function () {
    const request = signIn([constraint(RecipientConstraint.REQUIRED_PARENT, PARENT)]);

    assertSignInConstraints(request, identity);
    assert.throws(
      () => assertSignInConstraints(request, { ...identity, parent: OTHER_PARENT }),
      REFUSED
    );
  });

  it("needs every kind of constraint to be met", function () {
    const request = signIn([
      constraint(RecipientConstraint.REQUIRED_ID, USER),
      constraint(RecipientConstraint.REQUIRED_PARENT, OTHER_PARENT),
    ]);

    assert.throws(() => assertSignInConstraints(request, identity), REFUSED);
  });

  it("refuses an identity that could not be read", function () {
    const request = signIn([constraint(RecipientConstraint.REQUIRED_ID, USER)]);

    assert.throws(() => assertSignInConstraints(request, {}), REFUSED);
  });

  it("signs a reply from the required identity", async function () {
    const route = signingRoute(signIn([constraint(RecipientConstraint.REQUIRED_ID, USER)]));

    assert.strictEqual((await route.sign(USER)).msg, "success");
    assert.deepStrictEqual(route.lookups, [USER]);
    assert.strictEqual(route.signed(), 1);
  });

  it("does not sign a reply from another identity", async function () {
    const route = signingRoute(signIn([constraint(RecipientConstraint.REQUIRED_ID, USER)]));
    const sent = await route.sign(OTHER_USER);

    assert.strictEqual(sent.msg, "error");
    assert.match(sent.result, REFUSED);
    assert.strictEqual(route.signed(), 0);
  });

  it("looks up only the signer for a sign-in without constraints", async function () {
    const route = signingRoute(signIn([]));

    assert.strictEqual((await route.sign(OTHER_USER)).msg, "success");
    assert.deepStrictEqual(route.lookups, [OTHER_USER]);
  });
});

describe("the identity an update changes is the one that answers", function () {
  const updateOf = (name) =>
    new GenericRequest({
      details: [
        new IdentityUpdateRequestOrdinalVDXFObject({
          data: IdentityUpdateRequestDetails.fromCLIJson({ name, parent: ROOT_SYSTEM_ID }, {}),
        }),
      ],
      flags: GenericRequest.BASE_FLAGS.or(GenericRequest.FLAG_IS_TESTNET),
    });

  it("accepts the updated identity and refuses another", function () {
    const request = updateOf("alice");
    const alice = request.details[0].data.getIdentityAddress(true);

    assertAnswerer(request, { ...identity, identityaddress: alice });
    assert.throws(
      () => assertAnswerer(request, identity),
      new RegExp(`This request updates ${alice}, so only it can answer\\.`)
    );
  });
});
