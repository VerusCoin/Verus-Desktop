import {
  AuthenticationRequestOrdinalVDXFObject,
  GenericRequest,
  RecipientConstraint,
  UserDataRequestOrdinalVDXFObject,
} from 'verus-typescript-primitives';

// dev_options.ts uses module.exports, so it can only be required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {IS_TESTNET, ROOT_SYSTEM_NAME} = require('./constants/dev_options');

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
};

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

    const constraints = detail.data.recipientConstraints ?? [];
    const allowed = (type: number): string[] =>
      constraints.filter(constraint => constraint.type === type).map(c => c.identity.toIAddress());
    const fails = (type: number, value?: string): boolean => {
      const values = allowed(type);
      return values.length > 0 && (value == null || !values.includes(value));
    };

    if (
      fails(RecipientConstraint.REQUIRED_ID, identity.identityaddress) ||
      fails(RecipientConstraint.REQUIRED_SYSTEM, identity.systemid) ||
      fails(RecipientConstraint.REQUIRED_PARENT, identity.parent)
    ) {
      throw new Error('This sign-in cannot be answered by the identity that signs the reply.');
    }
  }
};

export const hasSignInConstraints = (request: GenericRequest): boolean =>
  request.details.some(
    detail =>
      detail instanceof AuthenticationRequestOrdinalVDXFObject &&
      (detail.data.recipientConstraints ?? []).length > 0
  );

export const assertNamedSigner = (request: GenericRequest | undefined, identity: string): void => {
  const named = (request == null ? [] : namedSigners(request)).find(signer => signer !== identity);
  if (named != null) throw new Error(`This request must be answered by ${named}.`);
};

export const assertConsentCaller = (req: {api_header?: {app_id?: string}} | undefined): void => {
  if (req?.api_header?.app_id !== 'VERUS_LOGIN_CONSENT_UI') {
    throw new Error('Only the login consent window can use this route.');
  }
};

export const assertConsentCallerOnRootSystem = (
  req: {api_header?: {app_id?: string}} | undefined,
  chainTicker: string,
  subject: string
): void => {
  assertConsentCaller(req);
  assertRootSystem(chainTicker, subject);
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
