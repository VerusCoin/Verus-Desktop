const assertSingleSignatureIdentity = (identity) => {
  if (
    identity == null ||
    !Array.isArray(identity.primaryaddresses) ||
    identity.primaryaddresses.length !== 1 ||
    identity.minimumsignatures !== 1
  ) {
    throw new Error(
      "Verus Desktop can only change identities with one primary address and one required signature. Use the CLI to change this identity."
    );
  }
};

const MAX_PRIMARY_ADDRESSES = 25;
const MAX_MINIMUM_SIGNATURES = 13;

const assertValidSignatureRule = (identity) => {
  const addresses = identity == null ? null : identity.primaryaddresses;
  const minimum = identity == null ? null : identity.minimumsignatures;

  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > MAX_PRIMARY_ADDRESSES) {
    throw new Error("An identity needs between 1 and 25 primary addresses.");
  }
  if (new Set(addresses).size !== addresses.length) {
    throw new Error("This update lists the same primary address more than once.");
  }
  if (!Number.isInteger(minimum) || minimum < 1 || minimum > MAX_MINIMUM_SIGNATURES) {
    throw new Error("Required signatures must be between 1 and 13.");
  }
  if (minimum > addresses.length) {
    throw new Error("This update would need more signatures than the identity has primary addresses.");
  }
};

module.exports = { assertSingleSignatureIdentity, assertValidSignatureRule };
