import {GenericRequest} from 'verus-typescript-primitives';
import {IdentityRevision, normalizeIdentityKeyID} from 'verusid-ts-client';

import {appAuthorizationChecks, fullNameOf} from '../../../../utils/appAuthorization';
import {messageOf} from '../../../../utils/consentRoute';
import {
  allowsSharedStorage,
  offeredFor,
  requiresSharedStorage,
} from '../../../../utils/requestRules';
import {walletIdentities} from '../daemonHelpers';

import {AuthorityChoice, STORAGE_ROLES, storageAuthorities} from './storageAuthorities';
import {authoritiesOf, keyIDsOf, StorageContext, storageContext, tokenized} from './storageContext';

const NOT_USABLE = 'Authorization requires confirmed, active identities without tokenized control.';
const NOT_INDEPENDENT =
  'Shared storage needs an independent wallet key and single-signature control.';
const UNKNOWN_KEY =
  'This storage identity has an unrecognized signing key. Reclaim it or choose another identity.';
const AUTHORITIES =
  'Its revocation and recovery authorities must be identities this wallet fully controls.';
const RESERVED =
  'This storage identity is reserved for another or unidentified app. Choose a different storage identity or reclaim it in Connected apps.';
export const STORAGE_NOT_ASKED = 'This request does not ask for shared storage.';
const FUNDS_UNKNOWN = 'Unable to check whether the storage identity holds funds.';

export interface StorageCandidate {
  identityID: string;
  name: string;
  problem: string | null;
  // True when the request offers this identity as shared storage.
  offered: boolean;
  // Who would revoke and recover it, or null where the user has to choose.
  revocationID: string | null;
  recoveryID: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const storageCandidates = (api: any) => {
  const {revisionOf, walletKeysOf, authorityControlled} = appAuthorizationChecks(api);
  const {contextOf, instanceKeysOf} = storageContext(api);
  const {choicesOf, proposalsOf} = storageAuthorities(api);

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

    // The current authorities sign their own replacement, so this wallet must control each one.
    for (const authorityID of new Set(authoritiesOf(current))) {
      if (!(await authorityControlled(coin, authorityID))) return AUTHORITIES;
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
    identityID: string,
    offered: boolean,
    proposed: {revocationID: string | null; recoveryID: string | null}
  ): Promise<StorageCandidate> => {
    try {
      const current = await revisionOf(identityID);
      // Storage the app already shares keeps its authorities. New storage gets the proposal.
      const [revocationID, recoveryID] = context.shared.includes(identityID)
        ? authoritiesOf(current)
        : [proposed.revocationID, proposed.recoveryID];

      return {
        identityID,
        name: fullNameOf(current, identityID),
        problem: await problemOf(coin, context, current),
        offered,
        revocationID,
        recoveryID,
      };
    } catch (e) {
      return {
        identityID,
        name: identityID,
        problem: messageOf(e),
        offered,
        revocationID: null,
        recoveryID: null,
      };
    }
  };

  const candidatesOf = async (coin: string, request: GenericRequest, userID: string) => {
    if (!allowsSharedStorage(request)) throw new Error(STORAGE_NOT_ASKED);

    const context = await contextOf(coin, request, userID);
    const listed = await walletIdentities<{identity: {identityaddress: string}}>(api, coin);
    const walletIDs = listed.map(({identity}) => identity.identityaddress);
    // Offered storage is listed right after the storage the app already shares.
    const offered = offeredFor(request, 'storage');
    const identityIDs = new Set([...context.shared, ...offered, ...walletIDs]);
    identityIDs.delete(userID);

    // Who can revoke or recover storage, and the default pair for each new storage identity.
    const authorities: AuthorityChoice[] = await choicesOf(coin, request, userID, walletIDs);
    const proposedFor = proposalsOf(request, userID, authorities);
    const candidates: StorageCandidate[] = [];
    for (const identityID of identityIDs) {
      candidates.push(
        await candidateOf(
          coin,
          context,
          identityID,
          offered.includes(identityID),
          proposedFor(identityID)
        )
      );
    }

    const locked = context.shared.length > 0;
    const required = requiresSharedStorage(request);
    // Like Verus Mobile, the only offered storage starts selected when storage is required.
    const suggested =
      required && offered.length === 1
        ? candidates.filter(candidate => candidate.offered && candidate.problem == null)
        : [];

    return {
      candidates,
      selected: locked ? context.shared : suggested.map(candidate => candidate.identityID),
      locked,
      // Optional storage: the request offers a storage identity without requiring one.
      optional: !required,
      authorities,
    };
  };

  return {problemOf, candidatesOf};
};
