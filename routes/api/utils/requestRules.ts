import {
  AppAuthorizationOfferRole,
  AppAuthorizationRequestDetails,
  AppAuthorizationRequestOrdinalVDXFObject,
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  DataDescriptor,
  DataPacketRequestDetails,
  DataPacketRequestOrdinalVDXFObject,
  GenericRequest,
  IDENTITY_CREDENTIAL,
  IDENTITY_VIEW,
  IdentityUpdateRequestDetails,
  IdentityUpdateRequestOrdinalVDXFObject,
  LoginConsentRequest,
  OrdinalVDXFObject,
  ProvisionIdentityDetailsOrdinalVDXFObject,
  RecipientConstraint,
  SPENDABLE_KEY_DETAILS_VDXF_ORDINAL,
  SpendableKeyDetails,
  SpendableKeyDetailsOrdinalVDXFObject,
  UserDataRequestDetails,
  UserDataRequestOrdinalVDXFObject,
  VERUSPAY_INVOICE_DETAILS_VDXF_ORDINAL,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {validateAppAuthorizationRequest, validateAuthenticationExpiry} from 'verusid-ts-client';
import {validateLocalIdentityUploadRequest} from 'verusid-ts-client/lib/identity/localUpdateData';

import {isIAddress} from './addresses';
import {assertNoAppAuthorizationCredentials} from './credentials/credentialBucketPolicy';

export const MAX_KDF_ITERS = 1000000;

const MAX_ENCRYPTION_INDEX = 2147483647;
const MAX_APP_AUTHORIZATION_REQUEST_BYTES = 64 * 1024;
const MAX_APP_AUTHORIZATION_GIFT_BYTES = 32 * 1024;
const SEED_ENTROPY_BYTES = 32;
const LOGIN_SCOPES = [IDENTITY_VIEW.vdxfid];
const UNSIGNED_DETAIL_TYPES = [
  VERUSPAY_INVOICE_DETAILS_VDXF_ORDINAL,
  SPENDABLE_KEY_DETAILS_VDXF_ORDINAL,
];
const RECIPIENT_CONSTRAINT_TYPES = [
  RecipientConstraint.REQUIRED_ID,
  RecipientConstraint.REQUIRED_SYSTEM,
  RecipientConstraint.REQUIRED_PARENT,
];

// The roles an app can offer an identity for, named as in the request format.
const OFFER_ROLES = {
  [AppAuthorizationOfferRole.STORAGE]: 'storage',
  [AppAuthorizationOfferRole.AUTHORITY]: 'authority',
  [AppAuthorizationOfferRole.REVOCATION]: 'revocation',
  [AppAuthorizationOfferRole.RECOVERY]: 'recovery',
} as const;

type DetailRule = (detail: OrdinalVDXFObject, request: GenericRequest) => void;
type Flags = IdentityUpdateRequestDetails['flags'];

// A role by its name in OFFER_ROLES.
export type OfferRole = (typeof OFFER_ROLES)[AppAuthorizationOfferRole];

// One identity an app authorization offers, with the role the app suggests for it.
export interface IdentityOffer {
  role: OfferRole;
  identityID: string;
}

const hasOnlyFlags = (flags: Flags, allowed: Flags): boolean =>
  !flags.isNeg() && flags.and(allowed).eq(flags);

export const canBeUnsigned = (request: GenericRequest): boolean =>
  !request.isSigned() &&
  !request.hasAppOrDelegatorID() &&
  request.details.length > 0 &&
  request.details.every(detail => UNSIGNED_DETAIL_TYPES.some(type => detail.type.eq(type)));

export const encryptionIndexOf = (
  value: AppEncryptionRequestDetails['derivationNumber'] | undefined,
  name: string
): number => {
  if (value == null || value.isNeg() || value.bitLength() > 31) {
    throw new Error(`Invalid ${name}: expected a number from 0 to ${MAX_ENCRYPTION_INDEX}.`);
  }
  return value.toNumber();
};

export const assertDataPacketIsForSigning = (details: DataPacketRequestDetails): void => {
  const hasFlag = (flag: typeof details.flags) => details.flags.and(flag).eq(flag);

  if (hasFlag(DataPacketRequestDetails.FLAG_FOR_TRANSMITTAL_TO_USER)) {
    throw new Error('Data packet transmittal to the user is not supported.');
  }
  if (!hasFlag(DataPacketRequestDetails.FLAG_FOR_USERS_SIGNATURE)) {
    throw new Error("Only data packet requests for the user's signature are supported.");
  }
  if (!Array.isArray(details.signableObjects) || details.signableObjects.length === 0) {
    throw new Error('Data packet request must contain at least one signable object.');
  }
  for (const signableObject of details.signableObjects) {
    if (typeof signableObject !== 'string' && !(signableObject instanceof DataDescriptor)) {
      throw new Error('Unsupported data packet signable object type.');
    }
  }
};

export const assertSpendableKeyFormat = (details: SpendableKeyDetails): void => {
  if (!details.isValid()) throw new Error('Invalid spendable key details.');
  if (!details.isBIP39()) throw new Error('Only BIP39 spendable key details are supported.');

  if (details.isEncrypted() || details.usesSaltedTaggedAes256Gcm()) {
    if (!details.usesSaltedTaggedAes256Gcm()) {
      throw new Error('Unsupported seed details encryption format.');
    }
    if (!details.containsKDFIters() || details.KDFIters.lten(0)) {
      throw new Error('Encrypted seed details are missing KDF iteration metadata.');
    }
    if (details.KDFIters.gtn(MAX_KDF_ITERS)) {
      throw new Error(
        `Encrypted seed details exceed the maximum supported KDF iteration count of ${MAX_KDF_ITERS}.`
      );
    }
  } else if (!details.encryptionFormat.eq(SpendableKeyDetails.ENCRYPTION_FORMAT_NONE)) {
    throw new Error('Unsupported seed details encryption format.');
  } else if (details.data.length !== SEED_ENTROPY_BYTES) {
    throw new Error('Seed details must contain 32 bytes of BIP39 entropy.');
  }
};

export const assertAuthenticationRequestNotExpired = (
  details: AuthenticationRequestDetails | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): void => {
  if (details == null || !details.hasExpiryTime()) return;

  validateAuthenticationExpiry(details, nowSeconds);
};

export const assertSignInNotExpired = (
  request: GenericRequest,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): void => {
  for (const detail of request.details) {
    if (detail instanceof AuthenticationRequestOrdinalVDXFObject) {
      assertAuthenticationRequestNotExpired(detail.data, nowSeconds);
    }
  }
};

const assertAuthenticationDetail: DetailRule = detail => {
  const details = (detail as AuthenticationRequestOrdinalVDXFObject).data;

  if (details == null || !details.isValid()) {
    throw new Error('Invalid authentication request details.');
  }
  assertAuthenticationRequestNotExpired(details);
};

const assertUserDataDetail: DetailRule = (detail, request) => {
  const details = (detail as UserDataRequestOrdinalVDXFObject).data;

  if (!request.isSigned()) {
    throw new Error('User data requests require a signed GenericRequest.');
  }
  if (details == null || !details.isValid()) {
    throw new Error('Invalid user data request details.');
  }
  if (!details.requestType.eq(UserDataRequestDetails.CREDENTIAL)) {
    throw new Error('Only credential user data requests are supported.');
  }
  if (!request.hasEncryptResponseToAddress() || request.encryptResponseToAddress == null) {
    throw new Error('Credential user data requests must specify encryptResponseToAddress.');
  }
  try {
    request.encryptResponseToAddress.toAddressString();
  } catch {
    throw new Error('Invalid encryptResponseToAddress for credential user data request.');
  }
  if (!details.dataType.eq(UserDataRequestDetails.FULL_DATA)) {
    throw new Error('Only full credential data requests are supported.');
  }
  if (details.hasSigner() && !isIAddress(details.signer?.toIAddress())) {
    throw new Error('User data request contains an invalid requested signer.');
  }
  if (!Array.isArray(details.searchDataKey) || details.searchDataKey.length === 0) {
    throw new Error('User data request must specify at least one credential key.');
  }
  for (const item of details.searchDataKey) {
    const keys = item == null || typeof item !== 'object' ? [] : Object.keys(item);
    if (keys.length !== 1 || !Buffer.isBuffer(item[keys[0]])) {
      throw new Error('User data request credential search values must be binary hashes.');
    }
  }
};

const assertAppEncryptionDetail: DetailRule = (detail, request) => {
  const details = (detail as AppEncryptionRequestOrdinalVDXFObject).data;

  if (details == null || !details.isValid()) {
    throw new Error('Invalid app encryption request detail.');
  }
  encryptionIndexOf(details.derivationNumber, 'derivation number');
  encryptionIndexOf(details.secondaryDerivationNumber, 'secondary derivation number');

  if (!details.hasEncryptResponseToAddress()) {
    throw new Error('App encryption requests must specify encryptResponseToAddress.');
  }
  const replyAddress = details.encryptResponseToAddress;
  if (replyAddress?.d?.length !== 11 || replyAddress?.pkD?.length !== 32) {
    throw new Error('Invalid encryptResponseToAddress: not a valid Sapling z-address.');
  }
  if (details.hasSecondaryDerivationID() && !isIAddress(details.secondaryDerivationID?.toIAddress())) {
    throw new Error('Invalid secondaryDerivationID: unable to parse i-address');
  }

  const signIns = request.details.filter(
    (item): item is AuthenticationRequestOrdinalVDXFObject =>
      item instanceof AuthenticationRequestOrdinalVDXFObject
  );
  if (signIns.length > 1) throw new Error('Multiple authentication requests are unsupported.');
  for (const signIn of signIns) {
    for (const constraint of signIn.data.recipientConstraints ?? []) {
      if (!RECIPIENT_CONSTRAINT_TYPES.includes(constraint.type)) {
        throw new Error('Unsupported authentication identity constraint.');
      }
      if (!isIAddress(constraint.identity.toIAddress())) {
        throw new Error('Invalid authentication identity constraint.');
      }
    }
  }
};

const assertDataPacketDetail: DetailRule = detail => {
  const details = (detail as DataPacketRequestOrdinalVDXFObject).data;

  if (details == null || !details.isValid()) {
    throw new Error('Invalid data packet request details.');
  }
  assertDataPacketIsForSigning(details);
};

export const assertSupportedIdentityUploads = (details: IdentityUpdateRequestDetails): void => {
  if (details.containsSignData() && details.signDataMap?.hasAddress(IDENTITY_CREDENTIAL.vdxfid)) {
    throw new Error('Encrypted credentials in signDataMap are not supported.');
  }
  validateLocalIdentityUploadRequest(details);
};

const IDENTITY_UPDATE_REQUEST_FLAGS = [
  IdentityUpdateRequestDetails.IDENTITY_UPDATE_REQUEST_CONTAINS_SIGNDATA,
  IdentityUpdateRequestDetails.IDENTITY_UPDATE_REQUEST_EXPIRES,
  IdentityUpdateRequestDetails.IDENTITY_UPDATE_REQUEST_CONTAINS_REQUEST_ID,
  IdentityUpdateRequestDetails.IDENTITY_UPDATE_REQUEST_CONTAINS_SYSTEM,
  IdentityUpdateRequestDetails.IDENTITY_UPDATE_REQUEST_CONTAINS_TXID,
].reduce((all, flag) => all.or(flag));

export const assertSupportedIdentityUpdate = (details: IdentityUpdateRequestDetails): void => {
  if (!hasOnlyFlags(details.flags, IDENTITY_UPDATE_REQUEST_FLAGS)) {
    throw new Error('Unsupported identity update request flags.');
  }
  assertSupportedIdentityUploads(details);
};

const assertIdentityUpdateDetail: DetailRule = detail => {
  const details = (detail as IdentityUpdateRequestOrdinalVDXFObject).data;

  if (details == null || details.identity == null) {
    throw new Error('Invalid identity update request details.');
  }
  assertSupportedIdentityUpdate(details);
  assertNoAppAuthorizationCredentials(details);
};

const assertProvisionIdentityDetail: DetailRule = detail => {
  const details = (detail as ProvisionIdentityDetailsOrdinalVDXFObject).data;

  if (details == null || !details.isValid()) {
    throw new Error('Invalid provision identity details.');
  }
};

const assertSpendableKeyDetail: DetailRule = detail =>
  assertSpendableKeyFormat((detail as SpendableKeyDetailsOrdinalVDXFObject).data);

// Finds the app authorization details of a request, when it has them.
const authorizationOf = (request: GenericRequest): AppAuthorizationRequestDetails | undefined =>
  request.details.find(
    (detail): detail is AppAuthorizationRequestOrdinalVDXFObject =>
      detail instanceof AppAuthorizationRequestOrdinalVDXFObject
  )?.data;

// True when the app authorization cannot be approved without shared storage.
export const requiresSharedStorage = (request: GenericRequest): boolean => {
  const flags = authorizationOf(request)?.flags;

  return (
    flags != null &&
    !flags.and(AppAuthorizationRequestDetails.FLAG_REQUIRES_SHARED_STORAGE).isZero()
  );
};

// Lists every identity a request offers with its role, in the order the app gave them.
export const identityOffersOf = (request: GenericRequest): IdentityOffer[] =>
  (authorizationOf(request)?.offeredIdentities ?? []).map(offer => ({
    role: OFFER_ROLES[offer.role],
    identityID: offer.identity.toIAddress(),
  }));

// The identities offered for one role. Like Verus Mobile, offered storage has no other role.
export const offeredFor = (request: GenericRequest, role: OfferRole): string[] => {
  const offers = identityOffersOf(request);
  // The offered identities with one role, as the app listed them.
  const idsFor = (wanted: OfferRole): string[] =>
    offers.filter(offer => offer.role === wanted).map(offer => offer.identityID);
  const storage = idsFor('storage');

  return [
    ...new Set(role === 'storage' ? storage : idsFor(role).filter(id => !storage.includes(id))),
  ];
};

// Storage can be shared when the request requires it or offers a storage identity.
export const allowsSharedStorage = (request: GenericRequest): boolean =>
  requiresSharedStorage(request) || offeredFor(request, 'storage').length > 0;

export const hasAuthorizationGift = (request: GenericRequest): boolean =>
  authorizationOf(request)?.gift != null;

const assertAppAuthorizationDetail: DetailRule = (_detail, request) => {
  const {authorization} = validateAppAuthorizationRequest(request, {
    maxRequestBytes: MAX_APP_AUTHORIZATION_REQUEST_BYTES,
    maxGiftBytes: MAX_APP_AUTHORIZATION_GIFT_BYTES,
  });
  // Shared storage, offered identities and a gift are supported.
  const supported = AppAuthorizationRequestDetails.FLAG_REQUIRES_SHARED_STORAGE.or(
    AppAuthorizationRequestDetails.FLAG_CONTAINS_OFFERS
  ).or(AppAuthorizationRequestDetails.FLAG_CONTAINS_GIFT);
  if (!hasOnlyFlags(authorization.flags, supported)) {
    throw new Error('This app authorization asks for something Verus Desktop does not support.');
  }
  if (authorization.gift != null) assertSpendableKeyFormat(authorization.gift);
  // An offer only names a chain when it is not the one the request is signed on.
  if ((authorization.offeredIdentities ?? []).some(offer => offer.systemID != null)) {
    throw new Error('Storage offered on another chain is not supported by Verus Desktop yet.');
  }
};

const assertInvoiceDetail: DetailRule = () => undefined;

const DETAIL_RULES: [abstract new (...args: never[]) => OrdinalVDXFObject, DetailRule][] = [
  [AuthenticationRequestOrdinalVDXFObject, assertAuthenticationDetail],
  [UserDataRequestOrdinalVDXFObject, assertUserDataDetail],
  [AppEncryptionRequestOrdinalVDXFObject, assertAppEncryptionDetail],
  [DataPacketRequestOrdinalVDXFObject, assertDataPacketDetail],
  [IdentityUpdateRequestOrdinalVDXFObject, assertIdentityUpdateDetail],
  [ProvisionIdentityDetailsOrdinalVDXFObject, assertProvisionIdentityDetail],
  [SpendableKeyDetailsOrdinalVDXFObject, assertSpendableKeyDetail],
  [AppAuthorizationRequestOrdinalVDXFObject, assertAppAuthorizationDetail],
  [VerusPayInvoiceDetailsOrdinalVDXFObject, assertInvoiceDetail],
];

const ruleOf = (detail: OrdinalVDXFObject): DetailRule | undefined =>
  DETAIL_RULES.find(([type]) => detail instanceof type)?.[1];

export const assertSupportedDetailTypes = (request: GenericRequest): void => {
  if (request.details.some(detail => ruleOf(detail) == null)) {
    throw new Error('This request contains a detail type Verus Desktop does not support.');
  }
};

export const assertRequestDetails = (request: GenericRequest): void => {
  for (const detail of request.details) {
    const rule = ruleOf(detail);
    if (rule == null) {
      throw new Error('This request contains a detail type Verus Desktop does not support.');
    }
    rule(detail, request);
  }
};

export const assertSupportedLoginRequest = (request: LoginConsentRequest): void => {
  if (!isIAddress(request.system_id)) {
    throw new Error('The sign-in request names an invalid chain.');
  }
  if (request.challenge.context != null && Object.keys(request.challenge.context.kv).length !== 0) {
    throw new Error('Login requests with context are currently unsupported.');
  }

  const permissions = request.challenge.requested_access ?? [];
  for (const permission of permissions) {
    if (!LOGIN_SCOPES.includes(permission.vdxfkey)) {
      throw new Error('Unrecognized requested permission ' + permission.vdxfkey);
    }
  }
  if (permissions.length === 0) {
    throw new Error('No permissions being requested in loginconsent request.');
  }
};
