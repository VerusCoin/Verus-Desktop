export const NO_LINKED_APP_APPROVAL =
  'No linked identity has a current app approval for this delegate. Complete an app authorization handshake first.';
export const NO_CURRENT_APP_APPROVAL =
  'No current app approval authorizes this delegate. Link this app instance again.';
export const APPROVAL_NOT_CONFIRMED = 'The approval is not confirmed yet.';
export const RESPONSE_NOT_AUTHORIZED =
  'This app instance is no longer authorized. The saved response was not sent.';
export const NO_SELECTED_USER =
  'Select the authorizing user identity before executing a delegated app request.';
export const NO_APPROVER =
  'No identity in this wallet can approve this app. It needs an identity with a private address whose signing keys are all in this wallet.';
export const NO_PRIVATE_ADDRESS =
  'Identity must have a z-address (private address) to store encrypted credentials.';
export const PRIVATE_KEY_MISSING =
  'This wallet does not hold the key of the identity’s private address (z-address).';
export const NO_PRIVATE_IDENTITY =
  'No identity in this wallet has a private address, which this request needs.';
export const STORAGE_CHANGED =
  'The authorized storage identities changed. Reopen the sign-in request.';
export const STORAGE_SHARED =
  'Signing in shares this identity’s approved storage IDs and their systems with the app.';
export const NO_NAMED_ANSWERER = 'No identity in this wallet is one this request can be answered by.';

export class NoPrivateAddressError extends Error {
  constructor() {
    super(NO_PRIVATE_ADDRESS);
  }
}

export class PrivateKeyMissingError extends Error {
  constructor() {
    super(PRIVATE_KEY_MISSING);
  }
}

export type AppAnswerers = 'any' | string[];

export interface StorageIdentity {
  identityID: string;
  systemID: string;
}

export type AnswerersReason = 'named' | 'delegated' | 'handshake' | 'private';

const others = (count: number, one: string, many: string): string | null =>
  count === 0
    ? null
    : count === 1
      ? `1 other identity ${one}`
      : `${count} other identities ${many}`;

export const answerersNotice = (
  reason: AnswerersReason,
  names: string[],
  withoutPrivateAddress: number,
  sharesStorage = false,
  withoutPrivateKey = 0
): string | null => {
  const [only] = names;
  const reasons: Record<AnswerersReason, string | null> = {
    named:
      names.length === 1
        ? `This request must be answered by ${only}.`
        : `This request can only be answered by ${names.join(', ')}.`,
    delegated:
      names.length === 1
        ? `Only ${only} approved this app, so only ${only} can answer.`
        : `Only identities that approved this app can answer: ${names.join(', ')}.`,
    handshake: names.length === 1 ? `Only ${only} can approve this app from this wallet.` : null,
    private: null,
  };
  const missing = others(
    withoutPrivateAddress,
    'has no private address, which this request needs.',
    'have no private address, which this request needs.'
  );
  const foreign = others(
    withoutPrivateKey,
    'has a private address whose key is not in this wallet.',
    'have a private address whose key is not in this wallet.'
  );
  const notice = [reasons[reason], missing, foreign, sharesStorage ? STORAGE_SHARED : null]
    .filter(part => part != null)
    .join(' ');

  return notice === '' ? null : notice;
};
