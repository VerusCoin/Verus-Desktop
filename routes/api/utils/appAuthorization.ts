import {
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationRequestOrdinalVDXFObject,
  AuthorizationCredential,
  AuthorizationStorageBindingCredential,
  GenericRequest,
  IDENTITY_FLAG_REVOKED,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  toIAddress,
  UnsupportedDelegatorProfileError,
} from 'verus-typescript-primitives';
import {
  assertAppDelegatorProfileSupportedV1,
  decodeAppAuthorizationRecords,
  hasAppAuthorizationRequest,
  IdentityRevision,
  inspectAuthorizationSigners,
  loadCurrentIdentityContent,
  loadIdentityRevision,
  normalizeIdentityKeyID,
  requestsStorageIdentities,
  resolveAppAuthorizationIdentities,
  SourcedAppAuthorizationRecord,
  validateAuthenticationExpiry,
  verifyAppAuthorizationStorageState,
  verifyAppDelegatorState,
  verifyDelegatedAppAuthorization,
  VerusIdInterface,
} from 'verusid-ts-client';

import {credentialBucketOf} from './credentials/credentialBucket';
import {
  assertAuthorizationCredentialsComplete,
  decryptAuthorizationCredentialValue,
  MAX_CREDENTIAL_BUCKET_BYTES,
  MAX_CREDENTIAL_BUCKET_ENTRIES,
  storedBytesOf,
} from './credentials/sealedCredentials';
import {assertAnswerer, namesAnswerer, requestedCredentialKeys} from './genericRequest';
import {requiresSharedStorage} from './requestRules';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('./constants/dev_options');

const NO_LINKED_APP_APPROVAL =
  'No linked identity has a current app approval for this delegate. Complete an app authorization handshake first.';
export const NO_CURRENT_APP_APPROVAL =
  'No current app approval authorizes this delegate. Link this app instance again.';
const APPROVAL_NOT_CONFIRMED = 'The approval is not confirmed yet.';
const RESPONSE_NOT_AUTHORIZED =
  'This app instance is no longer authorized. The saved response was not sent.';
const NO_SELECTED_USER =
  'Select the authorizing user identity before executing a delegated app request.';
const NO_APPROVER =
  'No identity in this wallet can approve this app. It needs an identity with a private address whose signing keys are all in this wallet.';
const NO_PRIVATE_ADDRESS =
  'Identity must have a z-address (private address) to store encrypted credentials.';
const NO_PRIVATE_IDENTITY =
  'No identity in this wallet has a private address, which this request needs.';
const STORAGE_CHANGED =
  'The authorized storage identities changed. Reopen the sign-in request.';
const STORAGE_SHARED =
  'Signing in shares this identity’s approved storage IDs and their systems with the app.';
const MAX_AUTHORITY_IDENTITIES = 32;
const NO_NAMED_ANSWERER = 'No identity in this wallet is one this request can be answered by.';

class NoPrivateAddressError extends Error {
  constructor() {
    super(NO_PRIVATE_ADDRESS);
  }
}

export type AppAnswerers = 'any' | string[];

const hasPrivateAddress = (user: IdentityRevision): boolean =>
  !!(user.identity as {privateaddress?: string}).privateaddress;

const sameRevision = (left: IdentityRevision, right: IdentityRevision): boolean =>
  left.txid === right.txid && left.vout === right.vout && left.blockheight === right.blockheight;

export interface StorageIdentity {
  identityID: string;
  systemID: string;
}

export type AnswerersReason = 'named' | 'delegated' | 'handshake' | 'private';

export const answerersNotice = (
  reason: AnswerersReason,
  names: string[],
  withoutPrivateAddress: number,
  sharesStorage = false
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
  const missing =
    withoutPrivateAddress === 0
      ? null
      : withoutPrivateAddress === 1
        ? '1 other identity has no private address, which this request needs.'
        : `${withoutPrivateAddress} other identities have no private address, ` +
          'which this request needs.';
  const notice = [reasons[reason], missing, sharesStorage ? STORAGE_SHARED : null]
    .filter(part => part != null)
    .join(' ');

  return notice === '' ? null : notice;
};

const fitsNamedAnswerer = (request: GenericRequest, revision: IdentityRevision): boolean => {
  try {
    assertAnswerer(request, revision.identity);
    return true;
  } catch {
    return false;
  }
};

interface NamedIdentity {
  fullyqualifiedname?: string;
  identity: {systemid?: string; identityaddress?: string};
}

const hasAppKeys = (request: GenericRequest): boolean =>
  request.details.some(detail => detail instanceof AppEncryptionRequestOrdinalVDXFObject);

const withStorageFirst = (records: SourcedAppAuthorizationRecord[]) => {
  const hasStorage = ({record}: SourcedAppAuthorizationRecord) =>
    record instanceof AuthorizationCredential && record.data.storageManifestHash != null;

  return [...records.filter(hasStorage), ...records.filter(entry => !hasStorage(entry))];
};

const signInOf = (request: GenericRequest) =>
  request.details.find(
    (detail): detail is AuthenticationRequestOrdinalVDXFObject =>
      detail instanceof AuthenticationRequestOrdinalVDXFObject
  );

const assertNativeUser = (user: NamedIdentity): void => {
  const name = user.fullyqualifiedname;

  if (
    user.identity.systemid !== ROOT_SYSTEM_ID ||
    !name ||
    /\.@?$/.test(name) ||
    toIAddress(name, ROOT_SYSTEM_NAME) !== user.identity.identityaddress
  ) {
    throw new Error(
      "App encryption requires a user identity native to the request signer's system and network."
    );
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const appAuthorizationChecks = (api: any) => {
  const chainOf = () => {
    const verusId = new VerusIdInterface(
      ROOT_SYSTEM_ID,
      '',
      undefined,
      api.native.getRpcInterface(ROOT_SYSTEM_NAME, ROOT_SYSTEM_ID).rpcRequestOverride
    );

    return {
      verusId,
      source: {rpc: verusId.interface, systemID: ROOT_SYSTEM_ID, rootSystemID: ROOT_SYSTEM_ID},
    };
  };

  const revisionOf = (identityID: string): Promise<IdentityRevision> =>
    loadIdentityRevision(chainOf().source, {identityID, systemID: ROOT_SYSTEM_ID});

  const walletKeysOf = async (coin: string, revision: IdentityRevision): Promise<Set<string>> => {
    const keys = [...new Set(revision.identity.primaryaddresses ?? [])];
    const owned = await Promise.all(
      keys.map(async key => (await api.native.validate_address(coin, key))?.ismine === true)
    );

    return new Set(keys.filter((_, index) => owned[index]));
  };

  const controls = async (
    coin: string,
    revision: IdentityRevision,
    everyKey: boolean
  ): Promise<boolean> => {
    const threshold = revision.identity.minimumsignatures;
    if (
      revision.status !== 'active' ||
      (revision.identity.flags & IDENTITY_FLAG_REVOKED.toNumber()) !== 0 ||
      !Number.isSafeInteger(threshold) ||
      threshold < 1
    ) {
      return false;
    }

    const held = (await walletKeysOf(coin, revision)).size;
    return everyKey ? held === new Set(revision.identity.primaryaddresses).size : held >= threshold;
  };

  const authorityControlled = async (
    coin: string,
    identityID: string,
    seen: Set<string> = new Set()
  ): Promise<boolean> => {
    if (seen.has(identityID)) return true;
    if (seen.size >= MAX_AUTHORITY_IDENTITIES) return false;
    seen.add(identityID);

    const authority = await revisionOf(identityID);
    if (
      authority.blockheight < 1 ||
      (authority.identity.flags & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()) !== 0 ||
      !(await controls(coin, authority, true))
    ) {
      return false;
    }

    for (const dependency of [
      authority.identity.revocationauthority,
      authority.identity.recoveryauthority,
    ]) {
      if (!(await authorityControlled(coin, dependency, seen))) return false;
    }
    return true;
  };

  const storageControlled = async (
    coin: string,
    binding: AuthorizationStorageBindingCredential,
    appKeyIDs: string[]
  ): Promise<boolean> => {
    const storageID = binding.data.storageID;
    if ((binding.data.storageSystemID ?? ROOT_SYSTEM_ID) !== ROOT_SYSTEM_ID) return false;

    const current = await revisionOf(storageID);
    if (
      current.blockheight < 1 ||
      (current.identity.flags & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()) !== 0 ||
      !verifyAppAuthorizationStorageState(binding, appKeyIDs, current, ROOT_SYSTEM_ID)
    ) {
      return false;
    }

    const appKeys = new Set(appKeyIDs.map(keyID => keyID.toLowerCase()));
    const walletKeys = [...(await walletKeysOf(coin, current))].map(key =>
      normalizeIdentityKeyID(key)
    );
    if (!walletKeys.some(keyID => !appKeys.has(keyID))) return false;

    for (const authorityID of new Set([
      current.identity.revocationauthority,
      current.identity.recoveryauthority,
    ])) {
      if (authorityID === storageID || !(await authorityControlled(coin, authorityID))) {
        return false;
      }
    }
    return sameRevision(current, await revisionOf(storageID));
  };

  const delegateOf = async (request: GenericRequest) => {
    const {verusId, source} = chainOf();
    const delegate = {
      identityID: request.signature!.identityID.toIAddress(),
      systemID: ROOT_SYSTEM_ID,
    };

    const {height} = await verusId.getSignatureInfo(
      delegate.identityID,
      request.signature!.signatureAsVch.toString('base64'),
      ROOT_SYSTEM_ID
    );
    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new Error('Invalid request signature height.');
    }

    const [signed, current] = await Promise.all([
      loadIdentityRevision(source, delegate, height),
      loadIdentityRevision(source, delegate),
    ]);

    return {source, delegate, signed, current};
  };

  const signerIsSelfControlled = async (coin: string, request: GenericRequest): Promise<boolean> => {
    const {signed, current} = await delegateOf(request);

    return (await controls(coin, current, false)) && (await controls(coin, signed, true));
  };

  const needsApproval = async (coin: string, request: GenericRequest): Promise<boolean> =>
    requestsStorageIdentities(request) || !(await signerIsSelfControlled(coin, request));

  const assertMayAct = async (
    coin: string,
    request: GenericRequest,
    user: IdentityRevision
  ): Promise<IdentityRevision> => {
    if (!hasPrivateAddress(user)) throw new NoPrivateAddressError();
    if (
      user.status !== 'active' ||
      user.blockheight < 1 ||
      (user.identity.flags & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()) !== 0
    ) {
      throw new Error(
        'App authorization requires confirmed, active identities without tokenized control.'
      );
    }
    if (!(await controls(coin, user, true))) {
      throw new Error('This wallet must hold every signing key of the selected identity.');
    }
    assertAnswerer(request, user.identity);
    if (hasAppKeys(request)) assertNativeUser(user);

    return user;
  };

  const assertUserMayAct = async (
    coin: string,
    request: GenericRequest,
    identityID: string
  ): Promise<IdentityRevision> => assertMayAct(coin, request, await revisionOf(identityID));

  const approvalViewOf = async (coin: string, identityID: string, mempool = false) => {
    const {source} = chainOf();
    const user = {identityID, systemID: ROOT_SYSTEM_ID};
    const zaddress = ((await revisionOf(identityID)).identity as {privateaddress?: string})
      .privateaddress;
    if (!zaddress) throw new NoPrivateAddressError();

    const {outerKey, extendedViewingKey} = await credentialBucketOf(api, coin, identityID, zaddress);

    const content = mempool
      ? await api.native.get_identity_content(coin, identityID, {heightend: -1, vdxfkey: outerKey})
      : (await loadCurrentIdentityContent(source, user, outerKey)).revision;
    const stored = content.identity.contentmultimap?.[outerKey];
    const entries = stored == null ? [] : Array.isArray(stored) ? stored : [stored];
    if (entries.length > MAX_CREDENTIAL_BUCKET_ENTRIES) {
      throw new Error('The encrypted credential bucket exceeds this wallet’s supported entry count.');
    }

    const unreadable: string[] = [];
    const members: Buffer[] = [];
    let size = 0;

    for (const entry of entries) {
      let bytes: Buffer;
      try {
        bytes = storedBytesOf(entry);
      } catch (e) {
        unreadable.push(e instanceof Error ? e.message : String(e));
        continue;
      }

      size += bytes.length;
      if (size > MAX_CREDENTIAL_BUCKET_BYTES) {
        throw new Error('The encrypted credential bucket exceeds this wallet’s supported size.');
      }
      members.push(bytes);
    }

    const decrypted = new Map<string, Buffer[]>();
    for (const storedValue of members) {
      const hex = storedValue.toString('hex');
      if (decrypted.has(hex)) continue;

      try {
        const credentials = await decryptAuthorizationCredentialValue(
          api,
          coin,
          storedValue,
          extendedViewingKey
        );
        decrypted.set(hex, credentials.map(credential => credential.toBuffer()));
      } catch (e) {
        unreadable.push(
          (e instanceof Error && e.message) || 'The stored value could not be decrypted.'
        );
      }
    }

    const records: SourcedAppAuthorizationRecord[] = [];
    for (const [hex, credentials] of decrypted) {
      try {
        records.push(
          ...decodeAppAuthorizationRecords(
            credentials.map(credential => ({
              credential,
              source: {...user, outerKey, storedValue: Buffer.from(hex, 'hex')},
            }))
          )
        );
      } catch (e) {
        unreadable.push((e instanceof Error && e.message) || 'The stored record is malformed.');
      }
    }

    return {outerKey, records, unreadable};
  };

  const approvalRecordsOf = async (
    coin: string,
    identityID: string
  ): Promise<SourcedAppAuthorizationRecord[]> => {
    const {records, unreadable} = await approvalViewOf(coin, identityID);
    assertAuthorizationCredentialsComplete(identityID, unreadable);

    return records;
  };

  const connectionsOf = async (coin: string, identityID: string, mempool = false) => {
    const {source} = chainOf();
    const {records, unreadable} = await approvalViewOf(coin, identityID, mempool);
    const grants = await Promise.all(
      records
        .filter(
          (entry): entry is SourcedAppAuthorizationRecord<AuthorizationCredential> =>
            entry.record instanceof AuthorizationCredential
        )
        .map(async entry => {
          try {
            return {
              entry,
              identities: await resolveAppAuthorizationIdentities(source, entry.record, source),
            };
          } catch {
            return {entry, identities: null};
          }
        })
    );

    const bindings = records.filter(
      (entry): entry is SourcedAppAuthorizationRecord<AuthorizationStorageBindingCredential> =>
        entry.record instanceof AuthorizationStorageBindingCredential
    );

    return {grants, bindings, unreadable};
  };

  const pendingChangesOf = async (
    coin: string,
    identityID: string,
    appID: string,
    delegateID: string
  ) => {
    const keysOf = async (mempool: boolean) => {
      const {grants} = await connectionsOf(coin, identityID, mempool);
      return new Set(
        grants
          .filter(
            ({identities}) => identities?.appID === appID && identities.delegateID === delegateID
          )
          .map(({entry}) => `${entry.source.outerKey}:${entry.source.storedValue.toString('hex')}`)
      );
    };
    const [confirmed, withMempool] = await Promise.all([keysOf(false), keysOf(true)]);

    return {
      added: Array.from(withMempool).some(key => !confirmed.has(key)),
      removed: Array.from(confirmed).some(key => !withMempool.has(key)),
    };
  };

  const currentApproval = async (coin: string, request: GenericRequest, identityID: string) => {
    const {source, delegate, signed, current} = await delegateOf(request);
    const appID = request.appOrDelegatorID!.toIAddress();
    const app = {identityID: appID, systemID: ROOT_SYSTEM_ID};

    const [delegator, records] = await Promise.all([
      assertAppDelegatorProfileSupportedV1(source, app),
      approvalRecordsOf(coin, identityID),
    ]);

    const grant = await verifyDelegatedAppAuthorization({
      user: {identityID, systemID: ROOT_SYSTEM_ID},
      delegate,
      appID,
      delegatorSystemID: app.systemID,
      rootSystemID: ROOT_SYSTEM_ID,
      records: withStorageFirst(records),
      verifyDelegatorProfile: async binding => {
        await assertAppDelegatorProfileSupportedV1(source, binding);
      },
      verifyUserControl: async () => {
        try {
          await assertUserMayAct(coin, request, identityID);
          return true;
        } catch {
          return false;
        }
      },
      verifyStorageControl: async (binding, appKeyIDs) => {
        try {
          return await storageControlled(coin, binding, appKeyIDs);
        } catch {
          return false;
        }
      },
      verifyAuthority: async credential => {
        const original = await resolveAppAuthorizationIdentities(source, credential);
        if (original.appID !== appID || original.delegateID !== delegate.identityID) {
          return undefined;
        }

        return verifyAppDelegatorState(original.delegator, delegator) &&
          inspectAuthorizationSigners(request, signed, current, original.delegate).valid
          ? original
          : undefined;
      },
    });

    return grant != null && requiresSharedStorage(request) && grant.storageIdentities.length === 0
      ? undefined
      : grant;
  };

  const assertSignedExpiry = (request: GenericRequest): void => {
    const signIn = signInOf(request);
    if (signIn == null) throw new Error('A delegated request requires a current signed expiry.');

    validateAuthenticationExpiry(signIn.data);
  };

  const delegatedUntil = async (coin: string, request: GenericRequest): Promise<number | null> => {
    if (!request.hasAppOrDelegatorID() || hasAppAuthorizationRequest(request)) return null;
    if (await signerIsSelfControlled(coin, request)) return null;

    const signIn = signInOf(request);
    return signIn?.data.hasExpiryTime() ? signIn.data.expiryTime.toNumber() : null;
  };

  const assertHandshakeAdmitted = async (request: GenericRequest): Promise<void> => {
    if (!(await chainOf().verusId.verifyGenericRequest(request, undefined, ROOT_SYSTEM_ID))) {
      throw new Error('The app authorization request could not be verified.');
    }
  };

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

  const answerers = async (
    coin: string,
    request: GenericRequest,
    candidates: string[]
  ): Promise<{answerers: AppAnswerers; notice: string | null}> => {
    const unique = [...new Set(candidates)];
    const needsPrivateAddress = hasAppKeys(request) || requestedCredentialKeys(request).length > 0;
    const named = namesAnswerer(request);
    const handshake = request.hasAppOrDelegatorID() && hasAppAuthorizationRequest(request);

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
    for (const identityID of unique) {
      try {
        const revision = await revisionOf(identityID);
        if (!fitsNamedAnswerer(request, revision)) continue;

        if (handshake) await assertUserMayAct(coin, request, identityID);
        else if (delegated) {
          if ((await currentApproval(coin, request, identityID)) == null) continue;
        } else if (needsPrivateAddress && !hasPrivateAddress(revision)) {
          throw new NoPrivateAddressError();
        }

        answerers.push(identityID);
        names.push((revision as {fullyqualifiedname?: string}).fullyqualifiedname ?? identityID);
      } catch (e) {
        if (e instanceof UnsupportedDelegatorProfileError) throw e;
        if (e instanceof NoPrivateAddressError) withoutPrivateAddress++;
      }
    }

    if (answerers.length === 0) {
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

    return {
      answerers,
      notice: answerersNotice(
        reason,
        names,
        withoutPrivateAddress,
        requestsStorageIdentities(request)
      ),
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
    const approving = requiresSharedStorage(request);
    if (!approving && !requestsStorageIdentities(request)) return;

    const current = await (approving ? approvedStorageOf : storageIdentitiesOf)(
      coin,
      request,
      identityID
    );
    const listOf = (identities: StorageIdentity[]) =>
      JSON.stringify(identities.map(({identityID, systemID}) => [identityID, systemID]));

    if (sent == null || listOf(sent) !== listOf(current)) throw new Error(STORAGE_CHANGED);
  };

  const assertDelegatorGrant = async (
    coin: string,
    request: GenericRequest,
    identityID: string
  ): Promise<void> => {
    if ((await currentApproval(coin, request, identityID)) == null) {
      throw new Error(NO_CURRENT_APP_APPROVAL);
    }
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
    revisionOf,
    walletKeysOf,
    authorityControlled,
    delegateOf,
    assertHandshakeAdmitted,
    assertUserMayAct,
    currentApproval,
    answerers,
    assertMayAnswer: (coin: string, request: GenericRequest, identityID?: string) =>
      assertMayAnswer(coin, request, identityID),
    assertMayRelease: (coin: string, request: GenericRequest, identityID: string) =>
      assertMayAnswer(coin, request, identityID, true),
    assertAppKeysUser,
    assertDelegatorGrant,
    connectionsOf,
    pendingChangesOf,
    delegatedUntil,
    storageIdentitiesOf,
    assertStorageAnswer,
    storageControlled,
  };
};
