import {
  ContentMultiMapRemoveKey,
  CredentialKey,
  CrossChainDataRefKey,
  CURRENCY_ADDRESS,
  CurrencyStartNotarizationKey,
  DATA_TYPE_DEFINEDKEY,
  DataByteKey,
  DataByteVectorKey,
  DataCurrencyMapKey,
  DataDescriptorKey,
  DataInt16Key,
  DataInt32Key,
  DataInt32VectorKey,
  DataInt64Key,
  DataInt64VectorKey,
  DataRatingsKey,
  DataStringKey,
  DataTransferDestinationKey,
  DataUint16Key,
  DataUint32Key,
  DataUint64Key,
  DataUint160Key,
  DataUint256Key,
  DataURLKey,
  DataVectorKey,
  DefinedKey,
  EncryptionDescriptorKey,
  GenericRequest,
  getDataKey,
  ID_ADDRESS_VDXF_KEY,
  ID_FULLYQUALIFIEDNAME_VDXF_KEY,
  ID_PARENT_VDXF_KEY,
  ID_SYSTEMID_VDXF_KEY,
  IDENTITY_AUTH_SIG_VDXF_KEY,
  IDENTITY_CREDENTIAL,
  IDENTITY_CREDENTIAL_PLAINLOGIN,
  IDENTITY_NAME_COMMITMENT_TXID,
  IDENTITY_REGISTRATION_TXID,
  IDENTITY_UPDATE_REQUEST_VDXF_KEY,
  IDENTITY_UPDATE_RESPONSE_VDXF_KEY,
  IDENTITY_UPDATE_TXID,
  IdentityUpdateRequestDetails,
  LOGIN_CONSENT_CHALLENGE_VDXF_KEY,
  LOGIN_CONSENT_CONTEXT_VDXF_KEY,
  LOGIN_CONSENT_DECISION_VDXF_KEY,
  LOGIN_CONSENT_ID_PROVISIONING_WEBHOOK_VDXF_KEY,
  LOGIN_CONSENT_PROVISIONING_CHALLENGE_VDXF_KEY,
  LOGIN_CONSENT_PROVISIONING_DECISION_VDXF_KEY,
  LOGIN_CONSENT_PROVISIONING_ERROR_KEY_COMMIT_FAILED,
  LOGIN_CONSENT_PROVISIONING_ERROR_KEY_CREATION_FAILED,
  LOGIN_CONSENT_PROVISIONING_ERROR_KEY_NAMETAKEN,
  LOGIN_CONSENT_PROVISIONING_ERROR_KEY_TRANSFER_FAILED,
  LOGIN_CONSENT_PROVISIONING_ERROR_KEY_UNKNOWN,
  LOGIN_CONSENT_PROVISIONING_REQUEST_VDXF_KEY,
  LOGIN_CONSENT_PROVISIONING_RESPONSE_VDXF_KEY,
  LOGIN_CONSENT_PROVISIONING_RESULT_STATE_COMPLETE,
  LOGIN_CONSENT_PROVISIONING_RESULT_STATE_FAILED,
  LOGIN_CONSENT_PROVISIONING_RESULT_STATE_PENDINGAPPROVAL,
  LOGIN_CONSENT_PROVISIONING_RESULT_STATE_PENDINGREQUIREDINFO,
  LOGIN_CONSENT_PROVISIONING_RESULT_VDXF_KEY,
  LOGIN_CONSENT_REDIRECT_VDXF_KEY,
  LOGIN_CONSENT_REQUEST_VDXF_KEY,
  LOGIN_CONSENT_RESPONSE_SIG_VDXF_KEY,
  LOGIN_CONSENT_RESPONSE_VDXF_KEY,
  LOGIN_CONSENT_WEBHOOK_VDXF_KEY,
  MMRDescriptorKey,
  MMRLinksKey,
  MultiMapKey,
  NULL_I_ADDR,
  ProfileMediaKey,
  SaltedDataKey,
  SignatureDataKey,
  SIGNED_SESSION_OBJECT,
  SIGNED_SESSION_OBJECT_DATA,
  TypeDefinitionKey,
  UTXORefKey,
  VectorUint256Key,
  VERUSPAY_INVOICE_VDXF_KEY,
  WALLET_VDXF_KEY,
  ZMemoMessageKey,
  ZMemoSignatureKey,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from './appAuthorization';

const KNOWN_KEYS = new Set(
  [
    DataByteKey,
    DataInt16Key,
    DataUint16Key,
    DataInt32Key,
    DataUint32Key,
    DataInt64Key,
    DataUint64Key,
    DataUint160Key,
    DataUint256Key,
    DataStringKey,
    DataVectorKey,
    DataByteVectorKey,
    DataInt32VectorKey,
    DataInt64VectorKey,
    DataCurrencyMapKey,
    DataRatingsKey,
    DataURLKey,
    DataTransferDestinationKey,
    UTXORefKey,
    CrossChainDataRefKey,
    EncryptionDescriptorKey,
    SaltedDataKey,
    DataDescriptorKey,
    SignatureDataKey,
    VectorUint256Key,
    MMRLinksKey,
    MMRDescriptorKey,
    TypeDefinitionKey,
    MultiMapKey,
    ContentMultiMapRemoveKey,
    ProfileMediaKey,
    ZMemoMessageKey,
    ZMemoSignatureKey,
    CurrencyStartNotarizationKey,
    VERUSPAY_INVOICE_VDXF_KEY,
    IDENTITY_UPDATE_REQUEST_VDXF_KEY,
    IDENTITY_UPDATE_RESPONSE_VDXF_KEY,
    IDENTITY_AUTH_SIG_VDXF_KEY,
    LOGIN_CONSENT_RESPONSE_SIG_VDXF_KEY,
    LOGIN_CONSENT_REQUEST_VDXF_KEY,
    LOGIN_CONSENT_RESPONSE_VDXF_KEY,
    LOGIN_CONSENT_CHALLENGE_VDXF_KEY,
    LOGIN_CONSENT_DECISION_VDXF_KEY,
    WALLET_VDXF_KEY,
    LOGIN_CONSENT_REDIRECT_VDXF_KEY,
    LOGIN_CONSENT_WEBHOOK_VDXF_KEY,
    LOGIN_CONSENT_CONTEXT_VDXF_KEY,
    LOGIN_CONSENT_ID_PROVISIONING_WEBHOOK_VDXF_KEY,
    ID_ADDRESS_VDXF_KEY,
    ID_SYSTEMID_VDXF_KEY,
    ID_FULLYQUALIFIEDNAME_VDXF_KEY,
    ID_PARENT_VDXF_KEY,
    LOGIN_CONSENT_PROVISIONING_REQUEST_VDXF_KEY,
    LOGIN_CONSENT_PROVISIONING_CHALLENGE_VDXF_KEY,
    LOGIN_CONSENT_PROVISIONING_DECISION_VDXF_KEY,
    LOGIN_CONSENT_PROVISIONING_RESPONSE_VDXF_KEY,
    LOGIN_CONSENT_PROVISIONING_RESULT_VDXF_KEY,
    IDENTITY_NAME_COMMITMENT_TXID,
    IDENTITY_REGISTRATION_TXID,
    IDENTITY_UPDATE_TXID,
    LOGIN_CONSENT_PROVISIONING_RESULT_STATE_PENDINGREQUIREDINFO,
    LOGIN_CONSENT_PROVISIONING_RESULT_STATE_PENDINGAPPROVAL,
    LOGIN_CONSENT_PROVISIONING_RESULT_STATE_COMPLETE,
    LOGIN_CONSENT_PROVISIONING_RESULT_STATE_FAILED,
    LOGIN_CONSENT_PROVISIONING_ERROR_KEY_NAMETAKEN,
    LOGIN_CONSENT_PROVISIONING_ERROR_KEY_UNKNOWN,
    LOGIN_CONSENT_PROVISIONING_ERROR_KEY_COMMIT_FAILED,
    LOGIN_CONSENT_PROVISIONING_ERROR_KEY_CREATION_FAILED,
    LOGIN_CONSENT_PROVISIONING_ERROR_KEY_TRANSFER_FAILED,
    SIGNED_SESSION_OBJECT_DATA,
    SIGNED_SESSION_OBJECT,
    CURRENCY_ADDRESS,
    DATA_TYPE_DEFINEDKEY,
    IDENTITY_CREDENTIAL,
    CredentialKey,
    IDENTITY_CREDENTIAL_PLAINLOGIN,
  ].map(key => key.vdxfid)
);

const HEX = /^(?:[\da-f]{2})+$/i;

const namespaceOf = (uri: string): {id: string; nsid: string} => {
  const separator = uri.indexOf(':');
  if (separator <= 0 || !uri.startsWith('::', separator) || separator + 2 === uri.length) {
    throw new Error('Invalid fully qualified VDXF key.');
  }

  const {id, namespace} = getDataKey(uri);
  if (id === NULL_I_ADDR) throw new Error('Invalid VDXF key name.');

  return {id, nsid: namespace};
};

const declaredKeys = (
  identity: {identityaddress?: string; contentmultimap?: Record<string, unknown>} | undefined,
  owner: string
): Map<string, string> => {
  const found = new Map<string, string>();
  if (identity?.identityaddress !== owner) return found;

  const values = identity.contentmultimap?.[DATA_TYPE_DEFINEDKEY.vdxfid] ?? [];
  for (const raw of Array.isArray(values) ? values : [values]) {
    if (typeof raw !== 'string' || !HEX.test(raw)) continue;

    try {
      const bytes = Buffer.from(raw, 'hex');
      const definition = new DefinedKey();
      if (
        definition.fromBuffer(bytes) !== bytes.length ||
        !definition.version.eq(DefinedKey.DEFINEDKEY_VERSION_CURRENT) ||
        !definition.flags.isZero() ||
        !definition.toBuffer().equals(bytes)
      ) {
        continue;
      }

      const {id, nsid} = namespaceOf(definition.vdxfuri);
      if (nsid === owner) found.set(id, nsid);
    } catch {
      continue;
    }
  }

  return found;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const identityUpdateNamespaces = (api: any) => {
  const currentDeclarations = async (coin: string, owner: string): Promise<Map<string, string>> => {
    const content = await api.native.get_identity_content(coin, owner, {
      vdxfkey: DATA_TYPE_DEFINEDKEY.vdxfid,
    });
    if (content?.status !== 'active') {
      throw new Error('The namespace identity is no longer active.');
    }

    return declaredKeys(content.identity, owner);
  };

  const assertNamespaceKeys = async (
    coin: string,
    request: GenericRequest,
    detail: IdentityUpdateRequestDetails,
    identityID: string
  ): Promise<void> => {
    if (!request.isSigned()) throw new Error('An identity update request must be signed.');

    const signer = request.signature!.identityID.toIAddress();
    const app = request.hasAppOrDelegatorID() ? request.appOrDelegatorID!.toIAddress() : null;
    let signerKeys: Map<string, string> | undefined;
    let appKeys: Map<string, string> | undefined;
    let needsGrant = false;

    for (const key of new Set(detail.getContentMultiMapKeys())) {
      let nsid: string | undefined;

      if (key.includes('::')) {
        const named = namespaceOf(key);
        if (KNOWN_KEYS.has(named.id)) continue;
        nsid = named.nsid;
      } else {
        if (KNOWN_KEYS.has(key)) continue;

        signerKeys ??= await currentDeclarations(coin, signer);
        nsid = signerKeys.get(key);
        if (nsid == null && app != null && app !== signer) {
          appKeys ??= await currentDeclarations(coin, app);
          nsid = appKeys.get(key);
        }
        if (nsid == null) throw new Error(`Cannot update with unknown key ${key}`);
      }

      if (nsid === signer) continue;
      if (nsid !== app) {
        throw new Error(
          'Cannot update with a key outside the signer or authorized delegator namespace.'
        );
      }

      needsGrant = true;
    }

    if (needsGrant) {
      await appAuthorizationChecks(api).assertDelegatorGrant(coin, request, identityID);
    }
  };

  return {assertNamespaceKeys};
};
