import {GenericRequest, IDENTITY_FLAG_TOKENIZED_CONTROL} from 'verus-typescript-primitives';
import {
  getIdentityPrimaryKeyIDs,
  IdentityRevision,
  ResolvedAppAuthorizationIdentities,
  verifyAppDelegatorState,
} from 'verusid-ts-client';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {assertAuthorizationCredentialsComplete} from '../../../../utils/credentials/sealedCredentials';

export interface StorageContext {
  userID: string;
  appKeys: string[];
  shared: string[];
  reserved: Set<string>;
  instances: Map<string, ResolvedAppAuthorizationIdentities[]>;
}

export const grantIDOf = (entry: {record: {data: {grantID: string}}}): string =>
  entry.record.data.grantID.toLowerCase();

export const keyIDsOf = ({identity}: IdentityRevision): string[] => [
  ...getIdentityPrimaryKeyIDs(identity.primaryaddresses, identity.minimumsignatures),
];

export const authoritiesOf = ({identity}: IdentityRevision): string[] => [
  identity.revocationauthority,
  identity.recoveryauthority,
];

export const tokenized = (flags: number): boolean =>
  (flags & IDENTITY_FLAG_TOKENIZED_CONTROL.toNumber()) !== 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const storageContext = (api: any) => {
  const {revisionOf, delegateOf, connectionsOf} = appAuthorizationChecks(api);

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

  return {contextOf, instanceKeysOf};
};
