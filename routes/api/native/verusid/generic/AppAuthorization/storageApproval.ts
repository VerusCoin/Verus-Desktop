import {GenericRequest, R_ADDR_VERSION, toBase58Check} from 'verus-typescript-primitives';
import {IdentityRevision, MAX_IDENTITY_PRIMARY_AUTHORITIES} from 'verusid-ts-client';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {allowsSharedStorage, requiresSharedStorage} from '../../../../utils/requestRules';
import {updateOf} from '../../identity/identityUpdateHelpers';
import {identityWithPending} from '../daemonHelpers';

import {
  AuthorityChange,
  STORAGE_ROLES,
  storageAuthorities,
  StorageChoice,
} from './storageAuthorities';
import {STORAGE_NOT_ASKED, storageCandidates} from './storageCandidates';
import {authoritiesOf, keyIDsOf, storageContext} from './storageContext';

const KEEP_SELECTION =
  'This app already uses shared storage with this identity. Keep the existing storage selection when adding an instance.';
// What the user is told when picks would change the authorities of storage the app already uses.
const KEEP_AUTHORITIES =
  'This app already uses this shared storage. Its revocation and recovery identities stay as they are.';
const STORAGE_REQUIRED = 'This app requires at least one shared storage identity.';
const TOO_MANY_KEYS = 'The shared storage arrangement has too many primary authorities.';
const USER_NOT_INDEPENDENT = 'The user identity must remain independent of the app signing keys.';

// What an approval does to storage: the identities shared, their updates and replaced authorities.
interface StoragePlan {
  storageIDs: string[];
  updates: object[];
  changes: AuthorityChange[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const storageApproval = (api: any) => {
  const {revisionOf} = appAuthorizationChecks(api);
  const {contextOf} = storageContext(api);
  const {problemOf, candidatesOf} = storageCandidates(api);
  // Who revokes and recovers each storage identity is worked out in storageAuthorities.
  const {picksOf, changesOf} = storageAuthorities(api);

  // The storage this app already shares with the identity through another instance.
  const sharedOf = async (coin: string, request: GenericRequest, userID: string) =>
    (await contextOf(coin, request, userID)).shared;

  const planOf = async (
    coin: string,
    request: GenericRequest,
    user: IdentityRevision,
    choices: StorageChoice[]
  ): Promise<StoragePlan> => {
    // The plan of an approval that shares no storage.
    const noStorage: StoragePlan = {storageIDs: [], updates: [], changes: []};
    const selected = choices.map(({storageID}) => storageID);

    if (!allowsSharedStorage(request)) {
      if (selected.length > 0) throw new Error(STORAGE_NOT_ASKED);
      return noStorage;
    }
    if (selected.length === 0 && requiresSharedStorage(request)) {
      throw new Error(STORAGE_REQUIRED);
    }
    if (new Set(selected).size !== selected.length) throw new Error(STORAGE_ROLES);

    const context = await contextOf(coin, request, user.identity.identityaddress);
    // Optional storage can be left out, unless the app already shares storage with this identity.
    if (selected.length === 0 && context.shared.length === 0) return noStorage;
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

    // Fresh: the app shares no storage with this identity yet, so the user's selection is used.
    const fresh = context.shared.length === 0;
    const storageIDs = fresh ? selected : context.shared;
    const updates: object[] = [];
    const changes: AuthorityChange[] = [];
    for (const storageID of storageIDs) {
      const current = await revisionOf(storageID);
      const problem = await problemOf(coin, context, current);
      if (problem != null) throw new Error(problem);

      const pending = await identityWithPending(api, coin, storageID);
      const choice = choices.find(item => item.storageID === storageID) ?? {storageID};
      const picks = await picksOf(coin, choice, pending, storageIDs);
      const replaced = await changesOf(pending, picks);
      // Storage the app already shares keeps its authorities, so picks that replace them fail.
      if (!fresh && replaced.length > 0) throw new Error(KEEP_AUTHORITIES);

      const held = keyIDsOf(pending);
      const missing = context.appKeys.filter(key => !held.includes(key));
      if (missing.length === 0 && replaced.length === 0) continue;
      if (held.length + missing.length > MAX_IDENTITY_PRIMARY_AUTHORITIES) {
        throw new Error(TOO_MANY_KEYS);
      }

      // One update adds the app's keys and, like Verus Mobile, sets who revokes and recovers.
      updates.push(
        updateOf(pending.identity, {
          ...(missing.length > 0
            ? {
                primaryaddresses: [
                  ...pending.identity.primaryaddresses,
                  ...missing.map(key => toBase58Check(Buffer.from(key, 'hex'), R_ADDR_VERSION)),
                ],
              }
            : {}),
          ...(replaced.length > 0
            ? {revocationauthority: picks.revocationID, recoveryauthority: picks.recoveryID}
            : {}),
        })
      );
      changes.push(...replaced);
    }

    return {storageIDs, updates, changes};
  };

  return {candidatesOf, planOf, sharedOf};
};
