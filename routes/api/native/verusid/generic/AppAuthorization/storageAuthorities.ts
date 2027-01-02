import {GenericRequest} from 'verus-typescript-primitives';

import {appAuthorizationChecks, fullNameOf} from '../../../../utils/appAuthorization';
import {offeredFor} from '../../../../utils/requestRules';

// What the user is told when a storage identity or one of its authorities breaks a rule.
export const STORAGE_ROLES =
  'Each storage identity must be distinct from the independent user and recovery authorities.';
const STORAGE_AS_AUTHORITY =
  'A shared storage identity cannot be an independent authority for another storage identity.';
const AUTHORITY_PICKS =
  'The revocation and recovery identities must be identities this wallet fully controls.';

// One storage identity the user shares. Without picks it keeps the authorities it has now.
export interface StorageChoice {
  storageID: string;
  revocationID?: string;
  recoveryID?: string;
}

// The identities that revoke and recover one storage identity once the app holds a key to it.
interface StorageAuthorities {
  revocationID: string;
  recoveryID: string;
}

// An identity the user can pick to revoke or recover a storage identity.
export interface AuthorityChoice {
  identityID: string;
  name: string;
}

// One authority of a storage identity that the approval replaces, with names for the review.
export interface AuthorityChange {
  storageID: string;
  name: string;
  role: 'revocation' | 'recovery';
  from: string;
  to: string;
}

// The part of the daemon's identity answer, waiting updates included, that names its authorities.
interface PendingIdentity {
  fullyqualifiedname?: string;
  identity: {identityaddress: string; revocationauthority: string; recoveryauthority: string};
}

// Works out who revokes and recovers shared storage, for the daemon this Desktop runs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const storageAuthorities = (api: any) => {
  const {nameOf, authorityControlled} = appAuthorizationChecks(api);

  // Lists who can revoke or recover storage: the user, offers and wallet IDs this wallet controls.
  const choicesOf = async (
    coin: string,
    request: GenericRequest,
    userID: string,
    walletIDs: string[]
  ): Promise<AuthorityChoice[]> => {
    const offered = (['revocation', 'recovery', 'authority'] as const).flatMap(role =>
      offeredFor(request, role)
    );
    const choices: AuthorityChoice[] = [];

    for (const identityID of new Set([userID, ...offered, ...walletIDs])) {
      try {
        if (await authorityControlled(coin, identityID)) {
          choices.push({identityID, name: await nameOf(identityID)});
        }
      } catch {
        continue;
      }
    }

    return choices;
  };

  // Verus Mobile's default for a role: the only offer, the user when none, no default for several.
  const proposedFor = (offered: string[], userID: string): string | null =>
    offered.length === 0 ? userID : offered.length === 1 ? offered[0] : null;

  // Proposes who revokes and recovers a new storage identity, or nothing when the user must choose.
  const proposalsOf = (request: GenericRequest, userID: string, choices: AuthorityChoice[]) => {
    // A default only stands when it is not the storage itself and is one of the choices.
    const usable = (identityID: string | null, storageID: string): string | null =>
      identityID != null &&
      identityID !== storageID &&
      choices.some(choice => choice.identityID === identityID)
        ? identityID
        : null;

    return (storageID: string): {revocationID: string | null; recoveryID: string | null} => ({
      revocationID: usable(proposedFor(offeredFor(request, 'revocation'), userID), storageID),
      recoveryID: usable(proposedFor(offeredFor(request, 'recovery'), userID), storageID),
    });
  };

  // Settles one storage's authorities and refuses picks the app could control through a shared key.
  const picksOf = async (
    coin: string,
    choice: StorageChoice,
    pending: PendingIdentity,
    storageIDs: string[]
  ): Promise<StorageAuthorities> => {
    // A role without a pick keeps the authority the identity has now.
    const picks = {
      revocationID: choice.revocationID ?? pending.identity.revocationauthority,
      recoveryID: choice.recoveryID ?? pending.identity.recoveryauthority,
    };

    for (const identityID of new Set([picks.revocationID, picks.recoveryID])) {
      if (identityID === choice.storageID) throw new Error(STORAGE_ROLES);
      if (storageIDs.includes(identityID)) throw new Error(STORAGE_AS_AUTHORITY);

      // authorityControlled fills this with the pick and every identity its control rests on.
      const dependsOn = new Set<string>();
      if (!(await authorityControlled(coin, identityID, dependsOn))) {
        throw new Error(AUTHORITY_PICKS);
      }
      if (storageIDs.some(storageID => dependsOn.has(storageID))) {
        throw new Error(STORAGE_AS_AUTHORITY);
      }
    }

    return picks;
  };

  // Lists the authorities an update would replace on a storage identity, by name.
  const changesOf = async (
    pending: PendingIdentity,
    picks: StorageAuthorities
  ): Promise<AuthorityChange[]> => {
    const storageID = pending.identity.identityaddress;
    const roles = [
      ['revocation', pending.identity.revocationauthority, picks.revocationID],
      ['recovery', pending.identity.recoveryauthority, picks.recoveryID],
    ] as const;
    const changes: AuthorityChange[] = [];

    for (const [role, from, to] of roles) {
      if (from === to) continue;
      changes.push({
        storageID,
        name: fullNameOf(pending, storageID),
        role,
        from: await nameOf(from),
        to: await nameOf(to),
      });
    }

    return changes;
  };

  return {choicesOf, proposalsOf, picksOf, changesOf};
};
