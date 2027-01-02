import {GenericRequest, UnsupportedDelegatorProfileError} from 'verus-typescript-primitives';
import {
  hasAppAuthorizationRequest,
  IdentityRevision,
  requestsStorageIdentities,
} from 'verusid-ts-client';

import {assertAnswerer, namesAnswerer, requestedCredentialKeys} from '../genericRequest';
import {
  allowsSharedStorage,
  hasAuthorizationGift,
  offeredFor,
  requiresSharedStorage,
} from '../requestRules';

import {ApprovalChecks} from './approval';
import {assertNativeUser, ControlChecks, hasAppKeys, hasPrivateAddress} from './control';
import {fullNameOf, IdentityChecks} from './identities';
import {
  AnswerersReason,
  answerersNotice,
  AppAnswerers,
  APPROVAL_NOT_CONFIRMED,
  NO_APPROVER,
  NO_CURRENT_APP_APPROVAL,
  NO_LINKED_APP_APPROVAL,
  NO_NAMED_ANSWERER,
  NO_PRIVATE_IDENTITY,
  NO_SELECTED_USER,
  NoPrivateAddressError,
  PrivateKeyMissingError,
  RESPONSE_NOT_AUTHORIZED,
  STORAGE_CHANGED,
  StorageIdentity,
} from './messages';

const fitsNamedAnswerer = (request: GenericRequest, revision: IdentityRevision): boolean => {
  try {
    assertAnswerer(request, revision.identity);
    return true;
  } catch {
    return false;
  }
};

export const answererChecks = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  {revisionOf}: IdentityChecks,
  {assertUserMayAct, holdsPrivateKey}: ControlChecks,
  {needsApproval, currentApproval, assertSignedExpiry, assertHandshakeAdmitted}: ApprovalChecks
) => {
  const assertMayAnswer = async (
    coin: string,
    request: GenericRequest,
    identityID: string | undefined,
    release = false
  ): Promise<void> => {
    if (!request.hasAppOrDelegatorID()) return;

    const handshake = hasAppAuthorizationRequest(request);
    if (!handshake) {
      if (!(await needsApproval(coin, request))) return;
      if (!release) assertSignedExpiry(request);
    }

    if (identityID == null) throw new Error(NO_SELECTED_USER);
    if ((await currentApproval(coin, request, identityID)) == null) {
      throw new Error(
        release
          ? RESPONSE_NOT_AUTHORIZED
          : handshake
            ? APPROVAL_NOT_CONFIRMED
            : NO_CURRENT_APP_APPROVAL
      );
    }
  };

  const approvedAmong = async (
    coin: string,
    request: GenericRequest,
    answerers: string[]
  ): Promise<string[]> => {
    const approved: string[] = [];
    for (const identityID of answerers) {
      try {
        if ((await currentApproval(coin, request, identityID)) != null) approved.push(identityID);
      } catch {
        continue;
      }
    }

    return approved;
  };

  // Where the picker starts, like Verus Mobile: already approved, else the offer, else the gifted.
  const preferredOf = (
    request: GenericRequest,
    answerers: string[],
    approved: string[],
    gifted: string[]
  ): string | undefined => {
    if (approved.length > 0) return approved.length === 1 ? approved[0] : undefined;

    const offered = offeredFor(request, 'authority').filter(id => answerers.includes(id));
    if (offered.length > 0) return offered.length === 1 ? offered[0] : undefined;

    const storage = offeredFor(request, 'storage');
    const brought = gifted.filter(id => answerers.includes(id) && !storage.includes(id));

    return brought.length === 1 ? brought[0] : undefined;
  };

  const answerers = async (
    coin: string,
    request: GenericRequest,
    candidates: string[],
    gifted: string[] = []
  ): Promise<{
    answerers: AppAnswerers;
    notice: string | null;
    preferred?: string;
    connected?: string[];
  }> => {
    const unique = [...new Set(candidates)];
    const needsPrivateAddress = hasAppKeys(request) || requestedCredentialKeys(request).length > 0;
    const named = namesAnswerer(request);
    const handshake = request.hasAppOrDelegatorID() && hasAppAuthorizationRequest(request);
    const gift = handshake && hasAuthorizationGift(request);

    if (handshake) await assertHandshakeAdmitted(request);
    const delegated =
      request.hasAppOrDelegatorID() && !handshake && (await needsApproval(coin, request));
    if (delegated) assertSignedExpiry(request);

    if (!handshake && !delegated && !needsPrivateAddress && !named) {
      return {answerers: 'any', notice: null};
    }

    const answerers: string[] = [];
    const names: string[] = [];
    let withoutPrivateAddress = 0;
    let withoutPrivateKey = 0;
    for (const identityID of unique) {
      try {
        const revision = await revisionOf(identityID);
        if (!fitsNamedAnswerer(request, revision)) continue;

        if (handshake) await assertUserMayAct(coin, request, identityID);
        else if (delegated) {
          if ((await currentApproval(coin, request, identityID)) == null) continue;
        } else if (needsPrivateAddress) {
          if (!hasPrivateAddress(revision)) throw new NoPrivateAddressError();
          if (!(await holdsPrivateKey(coin, revision))) throw new PrivateKeyMissingError();
        }

        answerers.push(identityID);
        names.push(fullNameOf(revision, identityID));
      } catch (e) {
        if (e instanceof UnsupportedDelegatorProfileError) throw e;
        if (e instanceof NoPrivateAddressError) withoutPrivateAddress++;
        if (e instanceof PrivateKeyMissingError) withoutPrivateKey++;
      }
    }

    if (answerers.length === 0 && !gift) {
      throw new Error(
        handshake
          ? NO_APPROVER
          : delegated
            ? NO_LINKED_APP_APPROVAL
            : named
              ? NO_NAMED_ANSWERER
              : NO_PRIVATE_IDENTITY
      );
    }

    const reason: AnswerersReason = named
      ? 'named'
      : delegated
        ? 'delegated'
        : handshake
          ? 'handshake'
          : 'private';

    const offersUser =
      handshake && offeredFor(request, 'authority').some(id => answerers.includes(id));
    const approved = gift || offersUser ? await approvedAmong(coin, request, answerers) : [];
    // Only an app authorization can offer the identity to start on.
    const preferred = handshake ? preferredOf(request, answerers, approved, gifted) : undefined;

    return {
      answerers,
      notice: answerersNotice(
        reason,
        names,
        withoutPrivateAddress,
        requestsStorageIdentities(request),
        withoutPrivateKey
      ),
      ...(preferred != null ? {preferred} : {}),
      ...(gift ? {connected: approved} : {}),
    };
  };

  const approvedStorageOf = async (coin: string, request: GenericRequest, identityID: string) => {
    const grant = await currentApproval(coin, request, identityID);
    if (grant == null) throw new Error(NO_CURRENT_APP_APPROVAL);

    return grant.storageIdentities;
  };

  const storageIdentitiesOf = async (coin: string, request: GenericRequest, identityID: string) => {
    if (!requestsStorageIdentities(request)) {
      throw new Error('This request does not ask for storage identities.');
    }
    assertSignedExpiry(request);

    return approvedStorageOf(coin, request, identityID);
  };

  const assertStorageAnswer = async (
    coin: string,
    request: GenericRequest,
    identityID: string,
    sent: StorageIdentity[] | undefined
  ): Promise<void> => {
    // An approval can carry storage when the request requires it or offers it as an option.
    const approving = allowsSharedStorage(request);
    if (!approving && !requestsStorageIdentities(request)) return;

    const current = await (approving ? approvedStorageOf : storageIdentitiesOf)(
      coin,
      request,
      identityID
    );
    const listOf = (identities: StorageIdentity[]) =>
      JSON.stringify(identities.map(({identityID, systemID}) => [identityID, systemID]));
    // Optional storage the user left out is sent as no list at all, which matches an empty one.
    const given = sent ?? (approving && !requiresSharedStorage(request) ? [] : undefined);

    if (given == null || listOf(given) !== listOf(current)) throw new Error(STORAGE_CHANGED);
  };

  const assertAppKeysUser = async (
    coin: string,
    request: GenericRequest,
    identityID: string
  ): Promise<void> => {
    assertNativeUser(await api.native.get_identity(coin, identityID));
    await assertMayAnswer(coin, request, identityID);
  };

  return {
    assertMayAnswer,
    answerers,
    approvedStorageOf,
    storageIdentitiesOf,
    assertStorageAnswer,
    assertAppKeysUser,
  };
};
