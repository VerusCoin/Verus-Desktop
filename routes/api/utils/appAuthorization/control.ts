import {
  AppEncryptionRequestOrdinalVDXFObject,
  AuthorizationStorageBindingCredential,
  GenericRequest,
  IDENTITY_FLAG_REVOKED,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  toIAddress,
} from 'verus-typescript-primitives';
import {
  IdentityRevision,
  normalizeIdentityKeyID,
  verifyAppAuthorizationStorageState,
} from 'verusid-ts-client';

import {assertAnswerer} from '../genericRequest';

import {IdentityChecks} from './identities';
import {NoPrivateAddressError, PrivateKeyMissingError} from './messages';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../constants/dev_options');

const MAX_AUTHORITY_IDENTITIES = 32;

export const hasPrivateAddress = (user: IdentityRevision): boolean =>
  !!(user.identity as {privateaddress?: string}).privateaddress;

const sameRevision = (left: IdentityRevision, right: IdentityRevision): boolean =>
  left.txid === right.txid && left.vout === right.vout && left.blockheight === right.blockheight;

interface NamedIdentity {
  fullyqualifiedname?: string;
  identity: {systemid?: string; identityaddress?: string};
}

export const hasAppKeys = (request: GenericRequest): boolean =>
  request.details.some(detail => detail instanceof AppEncryptionRequestOrdinalVDXFObject);

export const assertNativeUser = (user: NamedIdentity): void => {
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
export const controlChecks = (api: any, {revisionOf, delegateOf}: IdentityChecks) => {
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

  const holdsPrivateKey = async (coin: string, user: IdentityRevision): Promise<boolean> => {
    const address = (user.identity as {privateaddress?: string}).privateaddress;

    return (await api.native.validate_address(coin, address))?.ismine === true;
  };

  const signerIsSelfControlled = async (coin: string, request: GenericRequest): Promise<boolean> => {
    const {signed, current} = await delegateOf(request);

    return (await controls(coin, current, false)) && (await controls(coin, signed, true));
  };

  const assertMayAct = async (
    coin: string,
    request: GenericRequest,
    user: IdentityRevision
  ): Promise<IdentityRevision> => {
    if (!hasPrivateAddress(user)) throw new NoPrivateAddressError();
    if (!(await holdsPrivateKey(coin, user))) throw new PrivateKeyMissingError();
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

  return {
    walletKeysOf,
    controls,
    authorityControlled,
    storageControlled,
    holdsPrivateKey,
    signerIsSelfControlled,
    assertMayAct,
    assertUserMayAct,
  };
};

export type ControlChecks = ReturnType<typeof controlChecks>;
