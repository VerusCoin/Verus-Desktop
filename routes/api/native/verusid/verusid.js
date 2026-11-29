module.exports = api => {
  api.native.verusid = {};
  api.native.verusid.login = {};
  api.native.verusid.provision = {};
  api.native.verusid.identity = {};
  api.native.verusid.generic = {};
  api.native.verusid.giftcard = {};

  // Identity
  require('./identity/executeIdentityUpdateRequest')(api);

  // Login
  require('./login/verifyRequest')(api);
  require('./login/signResponse')(api);

  // Provisioning
  require('./provision/signIdProvisioningRequest')(api);
  require('./provision/verifyIdProvisioningResponse')(api);

  // Generic
  require('./generic/verifyGenericRequest')(api);
  require('./generic/signGenericResponse').default(api);
  require('./generic/executeAppEncryptionRequest').default(api);
  require('./generic/encryptAppEncryptionResponse').default(api);
  require('./generic/encryptGenericResponseDetails').default(api);
  require('./generic/unlockSpendableKey').default(api);
  require('./generic/discoverSpendableKeyClaims').default(api);
  require('./generic/claimSpendableKey').default(api);
  require('./generic/createSpendableKey').default(api);
  require('./generic/fundSpendableKey').default(api);
  require('./generic/payVerusPayInvoice').default(api);

  return api;
};
