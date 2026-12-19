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
  require('./login/verifyRequest').default(api);
  require('./login/signResponse').default(api);

  // Provisioning
  require('./provision/signIdProvisioningRequest').default(api);
  require('./provision/verifyIdProvisioningResponse').default(api);

  // Generic
  require('./generic/verifyGenericRequest').default(api);
  require('./generic/signGenericResponse').default(api);
  require('./generic/AppEncryption/executeAppEncryptionRequest').default(api);
  require('./generic/AppEncryption/encryptAppEncryptionResponse').default(api);
  require('./generic/encryptGenericResponseDetails').default(api);
  require('./generic/SpendableKeys/unlockSpendableKey').default(api);
  require('./generic/SpendableKeys/discoverSpendableKeyClaims').default(api);
  require('./generic/SpendableKeys/claimSpendableKey').default(api);
  require('./generic/SpendableKeys/createSpendableKey').default(api);
  require('./generic/SpendableKeys/fundSpendableKey').default(api);
  require('./generic/Invoice/payVerusPayInvoice').default(api);
  require('./generic/DataPacket/signDataPacket').default(api);
  require('./generic/AppAuthorization/appAuthorization').default(api);
  require('./generic/AppAuthorization/connectedApps').default(api);
  require('./generic/UserData/getCredentials').default(api);

  return api;
};
