import {
  ContentMultiMapRemove,
  ContentMultiMapRemoveKey,
  IdentityUpdateRequestDetails,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {mainRoute} from '../../../../utils/consentRoute';
import {assertWalletCanSign} from '../../../../utils/genericRequest';
import {identityUpdateFeeSats, summarizeNetworkFees} from '../networkFees';

interface WalletIdentity {
  identity: {identityaddress: string; name: string; privateaddress?: string};
}

interface ConnectedApp {
  appID: string;
  appName: string;
  delegateID: string;
  delegateName: string;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const nameOf = (revision: unknown, identityID: string): string =>
  (revision as {fullyqualifiedname?: string} | null)?.fullyqualifiedname ?? identityID;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  const {connectionsOf, pendingChangesOf} = appAuthorizationChecks(api);

  const connectedAppsOf = async (coin: string, identityID: string) => {
    const {grants, unreadable} = await connectionsOf(coin, identityID);
    const apps = new Map<string, ConnectedApp>();
    const problems: string[] = [];

    if (unreadable.length) {
      const one = unreadable.length === 1;
      problems.push(
        `${unreadable.length} stored app record${one ? '' : 's'} could not be read and ` +
          `${one ? 'is' : 'are'} not shown. The approvals listed here can still be removed.`
      );
    }

    for (const {identities} of grants) {
      if (identities == null) {
        problems.push(
          'An app approval’s identity history could not be loaded. ' +
            'Refresh to identify its app and instance.'
        );
        continue;
      }

      apps.set(`${identities.appID}:${identities.delegateID}`, {
        appID: identities.appID,
        appName: nameOf(identities.delegator, identities.appID),
        delegateID: identities.delegateID,
        delegateName: nameOf(identities.delegate, identities.delegateID),
      });
    }

    return {apps: Array.from(apps.values()), problems: Array.from(new Set(problems))};
  };

  const removalOf = async (
    coin: string,
    identityID: unknown,
    appID: unknown,
    delegateID: unknown
  ) => {
    if ([identityID, appID, delegateID].some(value => typeof value !== 'string')) {
      throw new Error('Choose the app to remove.');
    }

    const identity = await api.native.get_identity(coin, identityID);
    if (!identity) throw new Error(`No identity found for ${identityID}.`);
    assertWalletCanSign(identity);

    const userID = identity.identity.identityaddress;
    if ((await pendingChangesOf(coin, userID, appID as string, delegateID as string)).removed) {
      throw new Error('Removing this app is already waiting for confirmation.');
    }

    const {grants} = await connectionsOf(coin, userID);
    const removals = new Map<string, ContentMultiMapRemove>();

    for (const {entry, identities} of grants) {
      if (identities?.appID !== appID || identities.delegateID !== delegateID) continue;

      const {outerKey, storedValue} = entry.source;
      removals.set(
        `${outerKey}:${storedValue.toString('hex')}`,
        ContentMultiMapRemove.removeStoredValue(outerKey, storedValue)
      );
    }

    if (removals.size === 0) return null;

    const detail = IdentityUpdateRequestDetails.fromCLIJson({
      name: identity.identity.name,
      parent: identity.identity.parent,
      contentmultimap: {
        [ContentMultiMapRemoveKey.vdxfid]: Array.from(removals.values()).map(removal => ({
          [ContentMultiMapRemoveKey.vdxfid]: removal.toJson(),
        })),
      },
    } as Parameters<typeof IdentityUpdateRequestDetails.fromCLIJson>[0]);
    detail.identity.name = detail.identity.name + '@';

    return detail.toCLIJson();
  };

  const networkFeeOf = async (coin: string, jsonidentity: object) => {
    const feeSats = await identityUpdateFeeSats(api, coin, jsonidentity);
    const summary = await summarizeNetworkFees(api, coin, feeSats);
    const feeOffer = feeSats == null ? undefined : summary.fees?.[0]?.amount;

    return {summary, feeOffer: feeOffer == null ? undefined : Number(feeOffer)};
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
          ({apps, problems}) => apps.length > 0 || problems.length > 0
        ),
      };
    }
  );

  mainRoute(
    api,
    '/native/verusid/generic/preview_remove_connected_app',
    {subject: 'connected app', encrypted: true},
    async ({chainTicker, identity, appID, delegateID}) => {
      const jsonidentity = await removalOf(chainTicker, identity, appID, delegateID);
      if (jsonidentity == null) return {removed: true};

      return {removed: false, ...(await networkFeeOf(chainTicker, jsonidentity)).summary};
    }
  );

  mainRoute(
    api,
    '/native/verusid/generic/remove_connected_app',
    {subject: 'connected app', encrypted: true},
    async ({chainTicker, identity, appID, delegateID, networkFee}) => {
      const jsonidentity = await removalOf(chainTicker, identity, appID, delegateID);
      if (jsonidentity == null) return {txid: null};

      const {summary, feeOffer} = await networkFeeOf(chainTicker, jsonidentity);
      if (networkFee !== summary.label) {
        throw new Error('The network fee changed. Review the removal again.');
      }

      return {
        txid: await api.native.update_identity(
          chainTicker,
          jsonidentity,
          false,
          false,
          feeOffer,
          undefined,
          {redactLogs: true}
        ),
      };
    }
  );

  return api;
};
