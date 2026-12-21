import {
  GenericRequest,
  IDENTITY_FLAG_TOKENIZED_CONTROL,
  IdentityUpdateRequestDetails,
  R_ADDR_VERSION,
  toBase58Check,
} from 'verus-typescript-primitives';
import {
  getIdentityPrimaryKeyIDs,
  IdentityRevision,
  MAX_IDENTITY_PRIMARY_AUTHORITIES,
  normalizeIdentityKeyID,
  ResolvedAppAuthorizationIdentities,
  verifyAppDelegatorState,
} from 'verusid-ts-client';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {messageOf} from '../../../../utils/consentRoute';
import {
  assertAuthorizationCredentialsComplete,
} from '../../../../utils/credentials/sealedCredentials';
import {requiresSharedStorage} from '../../../../utils/requestRules';

const NOT_USABLE = 'Authorization requires confirmed, active identities without tokenized control.';
const NOT_INDEPENDENT =
  'Shared storage needs an independent wallet key and single-signature control.';
const UNKNOWN_KEY =
  'This storage identity has an unrecognized signing key. Reclaim it or choose another identity.';
const AUTHORITIES =
  'Its revocation and recovery authorities must be other identities this wallet fully controls.';
const RESERVED =
  'This storage identity is reserved for another or unidentified app. Choose a different storage identity or reclaim it in Connected apps.';
const KEEP_SELECTION =
  'This app already uses shared storage with this identity. Keep the existing storage selection when adding an instance.';
const STORAGE_REQUIRED = 'This app requires at least one shared storage identity.';
const STORAGE_NOT_ASKED = 'This request does not ask for shared storage.';
const STORAGE_ROLES =
  'Each storage identity must be distinct from the independent user and recovery authorities.';
const STORAGE_AS_AUTHORITY =
  'A shared storage identity cannot be an independent authority for another storage identity.';
const TOO_MANY_KEYS = 'The shared storage arrangement has too many primary authorities.';
const USER_NOT_INDEPENDENT = 'The user identity must remain independent of the app signing keys.';
const FUNDS_UNKNOWN = 'Unable to check whether the storage identity holds funds.';

export interface StorageCandidate {
  identityID: string;
  name: string;
  problem: string | null;
}

interface StorageContext {
  userID: string;
  appKeys: string[];
  shared: string[];
  reserved: Set<string>;
  instances: Map<string, ResolvedAppAuthorizationIdentities[]>;
}

export const grantIDOf = (entry: {record: {data: {grantID: string}}}): string =>
  entry.record.data.grantID.toLowerCase();

export const updateOf = (identity: {name: string; parent: string}, changes: object): object => {
  const detail = IdentityUpdateRequestDetails.fromCLIJson({
    name: identity.name,
    parent: identity.parent,
    ...changes,
  } as Parameters<typeof IdentityUpdateRequestDetails.fromCLIJson>[0]);
  detail.identity.name = detail.identity.name + '@';

  return detail.toCLIJson();
};

const keyIDsOf = ({identity}: IdentityRevision): string[] => [
  ...getIdentityPrimaryKeyIDs(identity.primaryaddresses, identity.minimumsignatures),
];

const authoritiesOf = ({identity}: IdentityRevision): string[] => [
  identity.revocationauthority,
  identity.recoveryauthority,
];

const tokenized = (flags: number): boolean =>
  (flags & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()) !== 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const storageApproval = (api: any) => {
  const {revisionOf, walletKeysOf, authorityControlled, delegateOf, connectionsOf} =
    appAuthorizationChecks(api);

  const contextOf = async (
    coin: string,
    request: GenericRequest,
    userID: string
  ): Promise<StorageContext> => {
    const appID = request.appOrDelegatorID!.toIAddress();
    const [{current: delegate}, {grants, bindings, unreadable}] = await Promise.all([
      delegateOf(request),
      connectionsOf(coin, userID),
    ]);
    assertAuthorizationCredentialsComplete(userID, unreadable);

    const ownGrants = new Map<string, ResolvedAppAuthorizationIdentities>();
    for (const {entry, identities} of grants) {
      if (identities?.appID === appID) ownGrants.set(grantIDOf(entry), identities);
    }

    const shared: string[] = [];
    const reserved = new Set<string>();
    const instances = new Map<string, ResolvedAppAuthorizationIdentities[]>();
    for (const binding of bindings) {
      const storageID = binding.record.data.storageID;
      const identities = ownGrants.get(grantIDOf(binding));
      if (identities == null) {
        reserved.add(storageID);
        continue;
      }

      if (!shared.includes(storageID)) shared.push(storageID);
      instances.set(storageID, [...(instances.get(storageID) ?? []), identities]);
    }

    return {userID, appKeys: keyIDsOf(delegate), shared, reserved, instances};
  };

  const instanceKeysOf = async (context: StorageContext, storageID: string): Promise<string[]> => {
    const keys: string[] = [];

    for (const {delegate, delegator} of context.instances.get(storageID) ?? []) {
      const valid = await Promise.all(
        [delegate, delegator].map(async original => {
          const current = await revisionOf(original.identity.identityaddress);

          return (
            !tokenized(original.identity.flags | current.identity.flags) &&
            verifyAppDelegatorState(original, current)
          );
        })
      );
      if (valid.every(Boolean)) keys.push(...keyIDsOf(delegate));
    }

    return keys;
  };

  const hasFunds = async (coin: string, storageID: string): Promise<boolean> => {
    const balances = await api.native.callDaemon(coin, 'getcurrencybalance', [
      storageID,
      0,
      false,
      true,
    ]);
    if (balances == null || typeof balances !== 'object') throw new Error(FUNDS_UNKNOWN);

    return Object.values(balances).some(amount => Number(amount) !== 0);
  };

  const problemOf = async (
    coin: string,
    context: StorageContext,
    current: IdentityRevision
  ): Promise<string | null> => {
    const storageID = current.identity.identityaddress;
    if (storageID === context.userID) return STORAGE_ROLES;
    if (
      current.status !== 'active' ||
      current.blockheight < 1 ||
      tokenized(current.identity.flags)
    ) {
      return NOT_USABLE;
    }
    if (context.reserved.has(storageID)) return RESERVED;

    const keys = keyIDsOf(current);
    const walletKeys = [...(await walletKeysOf(coin, current))].map(key =>
      normalizeIdentityKeyID(key)
    );
    if (
      current.identity.minimumsignatures !== 1 ||
      !walletKeys.some(key => !context.appKeys.includes(key))
    ) {
      return NOT_INDEPENDENT;
    }

    const instanceKeys = await instanceKeysOf(context, storageID);
    const known = new Set([...walletKeys, ...context.appKeys, ...instanceKeys]);
    if (keys.some(key => !known.has(key))) return UNKNOWN_KEY;

    for (const authorityID of new Set(authoritiesOf(current))) {
      if (authorityID === storageID || !(await authorityControlled(coin, authorityID))) {
        return AUTHORITIES;
      }
    }

    const alreadyShared =
      context.shared.includes(storageID) && instanceKeys.some(key => keys.includes(key));
    if (!alreadyShared && (await hasFunds(coin, storageID))) {
      return `Choose an empty storage identity. ${storageID} has funds.`;
    }

    return null;
  };

  const candidateOf = async (
    coin: string,
    context: StorageContext,
    identityID: string
  ): Promise<StorageCandidate> => {
    try {
      const current = await revisionOf(identityID);

      return {
        identityID,
        name: (current as {fullyqualifiedname?: string}).fullyqualifiedname ?? identityID,
        problem: await problemOf(coin, context, current),
      };
    } catch (e) {
      return {identityID, name: identityID, problem: messageOf(e)};
    }
  };

  const candidatesOf = async (coin: string, request: GenericRequest, userID: string) => {
    if (!requiresSharedStorage(request)) throw new Error(STORAGE_NOT_ASKED);

    const context = await contextOf(coin, request, userID);
    const listed: Array<{identity: {identityaddress: string}}> =
      (await api.native.callDaemon(coin, 'listidentities', [true, false, false])) ?? [];
    const identityIDs = new Set([
      ...context.shared,
      ...listed.map(({identity}) => identity.identityaddress),
    ]);
    identityIDs.delete(userID);

    const candidates: StorageCandidate[] = [];
    for (const identityID of identityIDs) {
      candidates.push(await candidateOf(coin, context, identityID));
    }

    return {candidates, selected: context.shared, locked: context.shared.length > 0};
  };

  const planOf = async (
    coin: string,
    request: GenericRequest,
    user: IdentityRevision,
    selected: string[]
  ): Promise<{storageIDs: string[]; updates: object[]}> => {
    if (!requiresSharedStorage(request)) {
      if (selected.length > 0) throw new Error(STORAGE_NOT_ASKED);
      return {storageIDs: [], updates: []};
    }
    if (selected.length === 0) throw new Error(STORAGE_REQUIRED);
    if (new Set(selected).size !== selected.length) throw new Error(STORAGE_ROLES);

    const context = await contextOf(coin, request, user.identity.identityaddress);
    if (keyIDsOf(user).some(key => context.appKeys.includes(key))) {
      throw new Error(USER_NOT_INDEPENDENT);
    }
    if (authoritiesOf(user).some(authorityID => selected.includes(authorityID))) {
      throw new Error(STORAGE_ROLES);
    }
    if (
      context.shared.length > 0 &&
      (context.shared.length !== selected.length ||
        selected.some(storageID => !context.shared.includes(storageID)))
    ) {
      throw new Error(KEEP_SELECTION);
    }

    const storageIDs = context.shared.length > 0 ? context.shared : selected;
    const updates: object[] = [];
    for (const storageID of storageIDs) {
      const current = await revisionOf(storageID);
      const problem = await problemOf(coin, context, current);
      if (problem != null) throw new Error(problem);
      if (authoritiesOf(current).some(authorityID => storageIDs.includes(authorityID))) {
        throw new Error(STORAGE_AS_AUTHORITY);
      }

      const pending = await api.native.callDaemon(coin, 'getidentity', [storageID, -1]);
      if (!pending?.identity) throw new Error(`No identity found for ${storageID}.`);

      const held = keyIDsOf(pending);
      const missing = context.appKeys.filter(key => !held.includes(key));
      if (missing.length === 0) continue;
      if (held.length + missing.length > MAX_IDENTITY_PRIMARY_AUTHORITIES) {
        throw new Error(TOO_MANY_KEYS);
      }

      updates.push(
        updateOf(pending.identity, {
          primaryaddresses: [
            ...pending.identity.primaryaddresses,
            ...missing.map(key => toBase58Check(Buffer.from(key, 'hex'), R_ADDR_VERSION)),
          ],
        })
      );
    }

    return {storageIDs, updates};
  };

  return {candidatesOf, planOf};
};
