import {
  AuthenticationRequestOrdinalVDXFObject,
  GenericRequest,
  IdentityUpdateRequestOrdinalVDXFObject,
  nameAndParentAddrToIAddr,
  UserDataRequestOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {
  hasAppAuthorizationRequest,
  requestsStorageIdentities,
  validateAuthenticationRecipient,
  VerusIdInterface,
} from 'verusid-ts-client';

import {assertRequestDetails, assertSupportedDetailTypes, canBeUnsigned} from './requestRules';

export {assertSignInNotExpired} from './requestRules';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {IS_TESTNET, ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('./constants/dev_options');

// The deeplink handler and the consent window pass generic requests as hex, so IPC doesn't turn
// the buffer into a larger JSON object.
export const parseGenericRequestHex = (hex: unknown): GenericRequest => {
  if (typeof hex !== 'string') {
    throw new Error('Generic request must be a hex string');
  }

  const request = new GenericRequest();
  request.fromBuffer(Buffer.from(hex, 'hex'));

  return request;
};

export const assertSupportedRequest = (request: GenericRequest): void => {
  if (!request.isValidVersion()) {
    throw new Error(`The request version ${request.version} is unsupported.`);
  }

  if (request.details.length === 0) {
    throw new Error('The request contains no details.');
  }

  if (request.isTestnet() !== IS_TESTNET) {
    const network = request.isTestnet() ? 'testnet' : 'mainnet';
    throw new Error(
      `This request was created for ${network}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}.`
    );
  }

  if (request.isSigned() && request.signature?.systemID.toIAddress() !== ROOT_SYSTEM_ID) {
    throw new Error('Requests signed on another chain are not supported by Verus Desktop yet.');
  }

  if (request.hasDelegatorSystemID()) {
    throw new Error('Apps on another chain are not supported by Verus Desktop yet.');
  }

  if (requestsStorageIdentities(request)) {
    throw new Error('Storage sign-ins are not supported by Verus Desktop yet.');
  }

  assertSupportedDetailTypes(request);

  if (!request.isSigned() && !canBeUnsigned(request)) {
    throw new Error('This type of request requires a signature');
  }

  assertRequestDetails(request);

  if (!VerusIdInterface.validateUnsignedGenericRequest(request)) {
    throw new Error('The detail structure within the request is not valid.');
  }
};

export const requestSystemOf = (request: GenericRequest): string =>
  request.isSigned() && request.signature != null
    ? request.signature.systemID.toIAddress()
    : nameAndParentAddrToIAddr(request.isTestnet() ? 'VRSCTEST' : 'VRSC');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const chainTickerOf = async (api: any, systemId: string): Promise<string> => {
  const currency = await api.native.get_currency(ROOT_SYSTEM_NAME, systemId);
  if (typeof currency?.name !== 'string') {
    throw new Error(`Verus Desktop cannot find the chain ${systemId}.`);
  }
  return currency.name.toUpperCase();
};

export const assertSameChain = (sent: unknown, chainTicker: string, subject: string): void => {
  if (sent != null && sent !== chainTicker) {
    throw new Error(
      `This ${subject} is for ${chainTicker}, but the request window asked for ${String(sent)}.`
    );
  }
};

export const requestHashOf = (request: GenericRequest): Buffer =>
  request.getRawDataSha256(hasAppAuthorizationRequest(request));

export const namedSigners = (request: GenericRequest): string[] =>
  request.details.flatMap(detail =>
    detail instanceof UserDataRequestOrdinalVDXFObject &&
    detail.data.hasSigner() &&
    detail.data.signer != null
      ? [detail.data.signer.toIAddress()]
      : []
  );

export const requestedCredentialKeys = (request: GenericRequest): string[] =>
  request.details.flatMap(detail =>
    detail instanceof UserDataRequestOrdinalVDXFObject
      ? (detail.data.searchDataKey ?? []).flatMap(item => Object.keys(item))
      : []
  );

export interface SignInIdentity {
  identityaddress?: string;
  systemid?: string;
  parent?: string;
}

export const assertSignInConstraints = (request: GenericRequest, identity: SignInIdentity): void => {
  for (const detail of request.details) {
    if (!(detail instanceof AuthenticationRequestOrdinalVDXFObject)) continue;
    if (!detail.data.recipientConstraints?.length) continue;

    try {
      validateAuthenticationRecipient(detail.data, {
        identityID: identity.identityaddress ?? '',
        systemID: identity.systemid ?? '',
        parentID: identity.parent,
      });
    } catch {
      throw new Error('This sign-in cannot be answered by the identity that signs the reply.');
    }
  }
};

export const assertWalletCanSign = (identity: {canspendfor?: boolean} | null | undefined): void => {
  if (identity?.canspendfor !== true) {
    throw new Error(
      'The available wallet keys cannot satisfy this identity required signatures. Use a wallet with all required signing keys.'
    );
  }
};

export const updatedIdentities = (request: GenericRequest): string[] => [
  ...new Set(
    request.details.flatMap(detail =>
      detail instanceof IdentityUpdateRequestOrdinalVDXFObject
        ? [detail.data.getIdentityAddress(request.isTestnet())]
        : []
    )
  ),
];

export const namesAnswerer = (request: GenericRequest): boolean =>
  namedSigners(request).length > 0 ||
  updatedIdentities(request).length > 0 ||
  request.details.some(
    detail =>
      detail instanceof AuthenticationRequestOrdinalVDXFObject &&
      (detail.data.recipientConstraints?.length ?? 0) > 0
  );

export const assertAnswerer = (request: GenericRequest, identity: SignInIdentity): void => {
  assertNamedSigner(request, identity.identityaddress ?? '');

  const updated = updatedIdentities(request).find(target => target !== identity.identityaddress);
  if (updated != null) throw new Error(`This request updates ${updated}, so only it can answer.`);

  assertSignInConstraints(request, identity);
};

export const assertNamedSigner = (request: GenericRequest | undefined, identity: string): void => {
  const named = (request == null ? [] : namedSigners(request)).find(signer => signer !== identity);
  if (named != null) throw new Error(`This request must be answered by ${named}.`);
};

export const assertConsentCaller = (req: {api_header?: {app_id?: string}} | undefined): void => {
  if (req?.api_header?.app_id !== 'VERUS_LOGIN_CONSENT_UI') {
    throw new Error('Only the login consent window can use this route.');
  }
};

export const assertMainCaller = (
  req: {api_header?: {app_id?: string; builtin?: boolean}} | undefined
): void => {
  if (req?.api_header?.builtin !== true || req.api_header.app_id !== 'VERUS_DESKTOP_MAIN') {
    throw new Error('Only the Verus Desktop window can use this route.');
  }
};

// An index from a window must be a whole number before it picks a detail or an item, so a string
// or a property name can't stand in for one.
export const assertIndex = (index: unknown, subject: string): void => {
  if (!Number.isInteger(index) || (index as number) < 0) {
    throw new Error(`Invalid index for ${subject}`);
  }
};

// Desktop only acts on requests for the chain it is running, e.g. 'spendable key' or 'invoice'.
export const assertRootSystem = (chainTicker: string, subject: string): void => {
  if (chainTicker !== ROOT_SYSTEM_NAME) {
    throw new Error(
      `This ${subject} is for ${chainTicker}, but Verus Desktop is using ${ROOT_SYSTEM_NAME}.`
    );
  }
};
