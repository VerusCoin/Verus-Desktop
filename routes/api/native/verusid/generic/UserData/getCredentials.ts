import {
  Credential,
  fromBase58Check,
  IdentityDefinition,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../../utils/appAuthorization';
import {consentRoute} from '../../../../utils/consentRoute';
import {credentialBucketOf} from '../../../../utils/credentials/credentialBucket';
import {decryptStoredCredentials} from '../../../../utils/credentials/sealedCredentials';

interface Identity {
  identity: IdentityDefinition & {privateaddress?: string};
}

interface CredentialsMap {
  [scope: string]: Credential[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  /**
   * Extracts and decrypts the list of credentials in the given identity
   *
   * @param coin The chainTicker of the coin to make the call on
   * @param address The identity or address to get the credentials from
   */
  api.native.get_credentials_list = async (
    coin: string,
    address: string
  ): Promise<Credential[]> => {
    // Get the z-address to generate the viewing key.
    const identity: Identity = await api.native.get_identity(coin, address);

    const zaddress = identity.identity.privateaddress;

    if (!zaddress) {
      throw new Error(`No z-address found for identity ${address}`);
    }

    const {outerKey: credentialKey, extendedViewingKey: evk} = await credentialBucketOf(
      api,
      coin,
      address,
      zaddress
    );

    const identityContent: Identity = await api.native.get_identity_content(coin, address, {
      vdxfkey: credentialKey,
    });

    if (
      !identityContent.identity.contentmultimap ||
      !identityContent.identity.contentmultimap[credentialKey]
    ) {
      return [];
    }

    const stored = identityContent.identity.contentmultimap[credentialKey];
    const credentials: Credential[] = [];

    for (const entry of Array.isArray(stored) ? stored : [stored]) {
      try {
        credentials.push(
          ...(await decryptStoredCredentials(api, coin, entry, evk)).filter(credential =>
            credential.isValid()
          )
        );
      } catch (err: unknown) {
        console.error(`Failed to decrypt credential: ${err instanceof Error ? err.message : err}`);
      }
    }

    return credentials;
  };

  /**
   * Creates a map of credentials organized by scope
   *
   * @param coin The chainTicker of the coin to make the call on
   * @param address The identity or address to get the credentials from
   */
  api.native.get_credentials_map = async (
    coin: string,
    address: string
  ): Promise<CredentialsMap> => {
    // Get the list of credentials.
    const credentialsList: Credential[] = await api.native.get_credentials_list(coin, address);

    const credentialsMap: CredentialsMap = {};

    // Track seen credential keys by scope to avoid duplicates.
    const seenCredentials: Record<string, Set<string>> = {};

    // Process each credential and organize by the main scope in reverse order so
    // the newest credentials are first.
    for (let i = credentialsList.length - 1; i >= 0; i--) {
      const credential = credentialsList[i];

      // Try to convert the main scope into an i-address, if it isn't one already.
      let mainScope = credential.scopes[0] as string;
      try {
        fromBase58Check(mainScope);
      } catch {
        try {
          const scopeId = await api.native.get_identity(coin, mainScope);
          mainScope = scopeId.identity.identityaddress;
        } catch {
          // If there is an error getting the identity, then the scope is not an identity.
          // In that case, just leave the scope as is.
        }
      }

      const credentialKey = credential.credentialKey;

      if (!credentialsMap[mainScope]) {
        credentialsMap[mainScope] = [];
      }

      if (!seenCredentials[mainScope]) {
        seenCredentials[mainScope] = new Set();
      }

      // Skip duplicate credentials that come later since they are
      // the previous credentials for that scope.
      if (!seenCredentials[mainScope].has(credentialKey)) {
        credentialsMap[mainScope].push(credential);
        seenCredentials[mainScope].add(credentialKey);
      }
    }

    return credentialsMap;
  };

  /**
   * Gets credentials filtered by scope and optionally by credential keys
   *
   * @param coin The chainTicker of the coin to make the call on
   * @param address The identity or address to get the credentials from
   * @param scope The scope of the credentials to get
   * @param credentialKeys Optional list of credential keys to filter the result by
   */
  api.native.get_credentials_by_scope = async (
    coin: string,
    address: string,
    scope: string,
    credentialKeys?: string[]
  ): Promise<Credential[]> => {
    const credentialsMap = await api.native.get_credentials_map(coin, address);
    const scopeCredentials = credentialsMap[scope] || [];

    if (!credentialKeys || credentialKeys.length === 0) {
      return scopeCredentials;
    }

    return scopeCredentials.filter((cred: Credential) =>
      credentialKeys.includes(cred.credentialKey)
    );
  };

  consentRoute(
    api,
    '/native/get_credentials_by_scope',
    {subject: 'saved logins request', encrypted: true, chainKey: 'coin'},
    async ({coin, address, scope}) => {
      if (!api.genericRequestUi.hasPendingCredentialScope(scope)) {
        throw new Error('No focused login-consent request is pending for this scope');
      }

      const requestedKeys: string[] = api.genericRequestUi.pendingCredentialKeys(scope);
      if (requestedKeys.length === 0) {
        throw new Error('This request does not ask for saved logins.');
      }

      await appAuthorizationChecks(api).assertMayAnswer(
        coin,
        api.genericRequestUi.pendingCredentialRequest(scope),
        address
      );

      const result = await api.native.get_credentials_by_scope(coin, address, scope, requestedKeys);
      api.genericRequestUi.recordCredentials(scope, address, result);

      return result;
    }
  );

  return api;
};
