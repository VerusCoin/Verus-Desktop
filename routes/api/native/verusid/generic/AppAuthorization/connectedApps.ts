import {ContentMultiMapRemove, ContentMultiMapRemoveKey} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {mainRoute, messageOf} from '../../../../utils/consentRoute';
import {assertWalletCanSign} from '../../../../utils/genericRequest';
import {identityUpdatesFees, sendIdentityUpdates} from '../networkFees';

import {grantIDOf, updateOf} from './storageApproval';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../../../../utils/constants/dev_options');

interface WalletIdentity {
  identity: {identityaddress: string; name: string; privateaddress?: string};
}

interface StorageName {
  identityID: string;
  name: string;
}

interface SharedStorage extends StorageName {
  apps: string[];
}

interface RemovalTarget {
  appID?: unknown;
  delegateID?: unknown;
  storageID?: unknown;
}

interface ConnectedApp {
  appID: string;
  appName: string;
  delegateID: string;
  delegateName: string;
  storage: StorageName[];
}

const nameOf = (revision: unknown, identityID: string): string =>
  (revision as {fullyqualifiedname?: string} | null)?.fullyqualifiedname ?? identityID;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  const {connectionsOf, pendingChangesOf, revisionOf, walletKeysOf} = appAuthorizationChecks(api);

  const storageNameOf = async (identityID: string): Promise<StorageName> => {
    try {
      return {identityID, name: nameOf(await revisionOf(identityID), identityID)};
    } catch {
      return {identityID, name: identityID};
    }
  };

  const storageUpdateOf = async (
    coin: string,
    storageID: string,
    systemID?: string
  ): Promise<object | null> => {
    if ((systemID ?? ROOT_SYSTEM_ID) !== ROOT_SYSTEM_ID) {
      throw new Error(
        `${storageID} is on another chain, so Verus Desktop cannot remove app access to it. ` +
          'Take it back in Verus Mobile.'
      );
    }

    const current = await api.native.callDaemon(coin, 'getidentity', [storageID, -1]);
    if (!current?.identity) throw new Error(`No identity found for ${storageID}.`);

    const keys: string[] = current.identity.primaryaddresses ?? [];
    const held = await walletKeysOf(coin, current);
    const walletKeys = keys.filter(key => held.has(key));
    if (walletKeys.length === keys.length) return null;

    if (
      current.status !== 'active' ||
      walletKeys.length === 0 ||
      walletKeys.length < current.identity.minimumsignatures
    ) {
      throw new Error(
        `This wallet cannot update ${storageID} with its own keys, so app access to it cannot ` +
          'be removed here. Use the identity’s revoke/recover controls to restore it.'
      );
    }

    return updateOf(current.identity, {primaryaddresses: walletKeys});
  };

  const connectedAppsOf = async (coin: string, identityID: string) => {
    const {grants, bindings, unreadable} = await connectionsOf(coin, identityID);
    const apps = new Map<string, ConnectedApp>();
    const appNames = new Map<string, string>();
    const problems: string[] = [];

    if (unreadable.length) {
      const one = unreadable.length === 1;
      problems.push(
        `${unreadable.length} stored app record${one ? '' : 's'} could not be read and ` +
          `${one ? 'is' : 'are'} not shown. The approvals listed here can still be removed.`
      );
    }

    for (const {entry, identities} of grants) {
      if (identities == null) {
        problems.push(
          'An app approval’s identity history could not be loaded. ' +
            'Refresh to identify its app and instance.'
        );
        continue;
      }

      const key = `${identities.appID}:${identities.delegateID}`;
      const storage = new Map(
        (apps.get(key)?.storage ?? []).map(listed => [listed.identityID, listed])
      );
      for (const binding of bindings) {
        const storageID = binding.record.data.storageID;
        if (grantIDOf(binding) !== grantIDOf(entry) || storage.has(storageID)) continue;

        storage.set(storageID, await storageNameOf(storageID));
      }

      const appName = nameOf(identities.delegator, identities.appID);
      appNames.set(grantIDOf(entry), appName);
      apps.set(key, {
        appID: identities.appID,
        appName,
        delegateID: identities.delegateID,
        delegateName: nameOf(identities.delegate, identities.delegateID),
        storage: Array.from(storage.values()),
      });
    }

    const storage = new Map<string, SharedStorage>();
    for (const binding of bindings) {
      const storageID = binding.record.data.storageID;
      const shared = storage.get(storageID) ?? {...(await storageNameOf(storageID)), apps: []};
      const appName = appNames.get(grantIDOf(binding));
      if (appName != null && !shared.apps.includes(appName)) shared.apps.push(appName);
      storage.set(storageID, shared);
    }

    return {
      apps: Array.from(apps.values()),
      storage: Array.from(storage.values()),
      problems: Array.from(new Set(problems)),
    };
  };

  const removalOf = async (
    coin: string,
    identityID: unknown,
    {appID, delegateID, storageID}: RemovalTarget
  ) => {
    const byStorage = storageID != null;
    const named = byStorage ? [identityID, storageID] : [identityID, appID, delegateID];
    if (named.some(value => typeof value !== 'string')) {
      throw new Error(byStorage ? 'Choose the storage to take back.' : 'Choose the app to remove.');
    }

    const identity = await api.native.get_identity(coin, identityID);
    if (!identity) throw new Error(`No identity found for ${identityID}.`);
    assertWalletCanSign(identity);

    const userID = identity.identity.identityaddress;
    const {grants, bindings} = await connectionsOf(coin, userID);
    const taken = bindings.filter(binding => binding.record.data.storageID === storageID);

    const removalPending = byStorage
      ? taken.length > 0 &&
        !(await connectionsOf(coin, userID, true)).bindings.some(
          binding => binding.record.data.storageID === storageID
        )
      : (await pendingChangesOf(coin, userID, appID as string, delegateID as string)).removed;
    if (removalPending) {
      throw new Error(
        byStorage
          ? 'Removing app access to this storage is already waiting for confirmation.'
          : 'Removing this app is already waiting for confirmation.'
      );
    }

    const revoked = new Set(
      byStorage
        ? taken.map(grantIDOf)
        : grants
            .filter(
              ({identities}) => identities?.appID === appID && identities.delegateID === delegateID
            )
            .map(({entry}) => grantIDOf(entry))
    );
    const entries = [
      ...grants.map(grant => grant.entry).filter(entry => revoked.has(grantIDOf(entry))),
      ...taken,
    ];
    if (entries.length === 0) return null;

    const removals = new Map<string, ContentMultiMapRemove>();
    for (const {source} of entries) {
      removals.set(
        `${source.outerKey}:${source.storedValue.toString('hex')}`,
        ContentMultiMapRemove.removeStoredValue(source.outerKey, source.storedValue)
      );
    }

    const storageUpdate = byStorage
      ? await storageUpdateOf(coin, storageID as string, taken[0].record.data.storageSystemID)
      : null;

    return [
      ...(storageUpdate == null ? [] : [storageUpdate]),
      updateOf(identity.identity, {
        contentmultimap: {
          [ContentMultiMapRemoveKey.vdxfid]: Array.from(removals.values()).map(removal => ({
            [ContentMultiMapRemoveKey.vdxfid]: removal.toJson(),
          })),
        },
      }),
    ];
  };

  mainRoute(
    api,
    '/native/verusid/generic/list_connected_apps',
    {subject: 'connected app', encrypted: true},
    async ({chainTicker}) => {
      const wallet: WalletIdentity[] =
        (await api.native.callDaemon(chainTicker, 'listidentities', [true, false, false])) ?? [];

      const identities = await Promise.all(
        wallet
          .filter(({identity}) => identity?.privateaddress)
          .map(async ({identity}) => {
            try {
              return {
                identityID: identity.identityaddress,
                name: identity.name,
                ...(await connectedAppsOf(chainTicker, identity.identityaddress)),
              };
            } catch (e) {
              return {
                identityID: identity.identityaddress,
                name: identity.name,
                apps: [],
                storage: [],
                problems: [
                  `${messageOf(e) || 'Unable to read app access.'} Its approvals are not shown.`,
                ],
              };
            }
          })
      );

      return {
        chainTicker,
        identities: identities.filter(
          ({apps, storage, problems}) => apps.length + storage.length + problems.length > 0
        ),
      };
    }
  );

  mainRoute(
    api,
    '/native/verusid/generic/preview_remove_connected_app',
    {subject: 'connected app', encrypted: true},
    async ({chainTicker, identity, appID, delegateID, storageID}) => {
      const updates = await removalOf(chainTicker, identity, {appID, delegateID, storageID});
      if (updates == null) return {removed: true};

      return {
        removed: false,
        storageUpdates: updates.length - 1,
        ...(await identityUpdatesFees(api, chainTicker, updates)).summary,
      };
    }
  );

  mainRoute(
    api,
    '/native/verusid/generic/remove_connected_app',
    {subject: 'connected app', encrypted: true},
    async ({chainTicker, identity, appID, delegateID, storageID, networkFee}) => {
      const updates = await removalOf(chainTicker, identity, {appID, delegateID, storageID});
      if (updates == null) return {txid: null};

      return {
        txid: await sendIdentityUpdates(
          api,
          chainTicker,
          updates,
          networkFee,
          'The network fee changed. Review the removal again.'
        ),
      };
    }
  );

  return api;
};
