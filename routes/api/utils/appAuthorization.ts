import {
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationRequestOrdinalVDXFObject,
  Credential,
  DATA_DESCRIPTOR_VDXF_KEY,
  DATA_TYPE_OBJECT_CREDENTIAL,
  GenericRequest,
  IDENTITY_CREDENTIAL,
  IDENTITY_FLAG_REVOKED,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  toIAddress,
  UnsupportedDelegatorProfileError,
  VdxfUniValue,
} from 'verus-typescript-primitives';
import {
  assertAppDelegatorProfileSupportedV1,
  decodeAppAuthorizationRecords,
  hasAppAuthorizationRequest,
  IdentityRevision,
  inspectAuthorizationSigners,
  loadCurrentIdentityContent,
  loadIdentityRevision,
  resolveAppAuthorizationIdentities,
  SourcedAppAuthorizationRecord,
  validateAuthenticationExpiry,
  verifyAppDelegatorState,
  verifyDelegatedAppAuthorization,
  VerusIdInterface,
} from 'verusid-ts-client';

import {assertSignInConstraints} from './genericRequest';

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
  'No identity in this wallet can approve this app. It needs an identity whose signing keys are all in this wallet.';
const MAX_APPROVAL_BUCKET_ENTRIES = 2048;

export type AppAnswerers = 'any' | string[];

interface SelfChannelKeys {
  ivk: string;
  extendedviewingkey: string;
}

interface NamedIdentity {
  fullyqualifiedname?: string;
  identity: {systemid?: string; identityaddress?: string};
}

const hasAppKeys = (request: GenericRequest): boolean =>
  request.details.some(detail => detail instanceof AppEncryptionRequestOrdinalVDXFObject);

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

  const assertUserMayAct = async (
    coin: string,
    request: GenericRequest,
    identityID: string
  ): Promise<IdentityRevision> => {
    const user = await revisionOf(identityID);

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
    assertSignInConstraints(request, user.identity);
    if (hasAppKeys(request)) assertNativeUser(user);

    return user;
  };

  const approvalRecordsOf = async (
    coin: string,
    identityID: string
  ): Promise<SourcedAppAuthorizationRecord[]> => {
    const {source} = chainOf();
    const user = {identityID, systemID: ROOT_SYSTEM_ID};
    const zaddress = ((await revisionOf(identityID)).identity as {privateaddress?: string})
      .privateaddress;
    if (!zaddress) return [];

    const keys: SelfChannelKeys = await api.native.z_get_encryption_address(coin, {
      address: zaddress,
      fromid: identityID,
      toid: identityID,
    });
    const {vdxfid: outerKey} = await api.native.get_vdxf_id(
      coin,
      IDENTITY_CREDENTIAL.vdxfid,
      {uint256: keys.ivk},
      {redactLogs: true}
    );

    const {revision} = await loadCurrentIdentityContent(source, user, outerKey);
    const stored = revision.identity.contentmultimap?.[outerKey];
    const entries = (stored == null ? [] : Array.isArray(stored) ? stored : [stored]) as Array<
      Record<string, unknown>
    >;
    if (entries.length > MAX_APPROVAL_BUCKET_ENTRIES) {
      throw new Error('The encrypted credential bucket exceeds this wallet’s supported entry count.');
    }

    const records: SourcedAppAuthorizationRecord[] = [];
    for (const entry of entries) {
      const descriptor = entry?.[DATA_DESCRIPTOR_VDXF_KEY.vdxfid];
      if (descriptor == null) continue;

      try {
        const storedValue = VdxfUniValue.fromJson(entry as never).toBuffer();
        const decrypted = await api.native.decrypt_data(coin, {
          datadescriptor: descriptor,
          evk: keys.extendedviewingkey,
        });
        const credentials = (Array.isArray(decrypted) ? decrypted : []).map(value =>
          Credential.fromJson(value[DATA_TYPE_OBJECT_CREDENTIAL.vdxfid])
        );

        records.push(
          ...decodeAppAuthorizationRecords(
            credentials.map(credential => ({
              credential,
              source: {...user, outerKey, storedValue},
            }))
          )
        );
      } catch (e) {
        throw new Error(
          `A stored app record on ${identityID} could not be read. ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }

    return records;
  };

  const currentApproval = async (coin: string, request: GenericRequest, identityID: string) => {
    const {source, delegate, signed, current} = await delegateOf(request);
    const appID = request.appOrDelegatorID!.toIAddress();
    const app = {identityID: appID, systemID: ROOT_SYSTEM_ID};

    const [delegator, records] = await Promise.all([
      assertAppDelegatorProfileSupportedV1(source, app),
      approvalRecordsOf(coin, identityID),
    ]);

    return verifyDelegatedAppAuthorization({
      user: {identityID, systemID: ROOT_SYSTEM_ID},
      delegate,
      appID,
      delegatorSystemID: app.systemID,
      rootSystemID: ROOT_SYSTEM_ID,
      records,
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
      verifyStorageControl: async () => false,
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
  };

  const assertSignedExpiry = (request: GenericRequest): void => {
    const signIn = signInOf(request);
    if (signIn == null) throw new Error('A delegated request requires a current signed expiry.');

    validateAuthenticationExpiry(signIn.data);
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
      if (await signerIsSelfControlled(coin, request)) return;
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
  ): Promise<AppAnswerers> => {
    if (!request.hasAppOrDelegatorID()) return 'any';

    const handshake = hasAppAuthorizationRequest(request);
    if (handshake) await assertHandshakeAdmitted(request);
    else if (await signerIsSelfControlled(coin, request)) return 'any';
    else assertSignedExpiry(request);

    const answerers: string[] = [];
    for (const identityID of [...new Set(candidates)]) {
      try {
        if (handshake) await assertUserMayAct(coin, request, identityID);
        else if ((await currentApproval(coin, request, identityID)) == null) continue;

        answerers.push(identityID);
      } catch (e) {
        if (e instanceof UnsupportedDelegatorProfileError) throw e;
      }
    }

    if (answerers.length === 0) throw new Error(handshake ? NO_APPROVER : NO_LINKED_APP_APPROVAL);

    return answerers;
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
  };
};
