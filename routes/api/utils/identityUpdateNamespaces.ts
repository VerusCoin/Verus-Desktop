import {
  DATA_TYPE_DEFINEDKEY,
  DefinedKey,
  GenericRequest,
  getDataKey,
  IdentityUpdateRequestDetails,
  IdentityUpdateRequestOrdinalVDXFObject,
  NULL_I_ADDR,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from './appAuthorization';
import {isKnownVdxfKey} from './knownVdxfKeys';

const HEX = /^(?:[\da-f]{2})+$/i;

const namespaceOf = (uri: string): {id: string; nsid: string} => {
  const separator = uri.indexOf(':');
  if (separator <= 0 || !uri.startsWith('::', separator) || separator + 2 === uri.length) {
    throw new Error('Invalid fully qualified VDXF key.');
  }

  const {id, namespace} = getDataKey(uri);
  if (id === NULL_I_ADDR) throw new Error('Invalid VDXF key name.');

  return {id, nsid: namespace};
};

const signedNames = (request: GenericRequest): Map<string, string> =>
  new Map(
    request.details
      .filter(
        (item): item is IdentityUpdateRequestOrdinalVDXFObject =>
          item instanceof IdentityUpdateRequestOrdinalVDXFObject
      )
      .flatMap(item => item.data.getContentMultiMapKeys())
      .filter(key => key.includes('::'))
      .map(key => [namespaceOf(key).id, key])
  );

const declaredKeys = (
  identity: {identityaddress?: string; contentmultimap?: Record<string, unknown>} | undefined,
  owner: string
): Map<string, string> => {
  const found = new Map<string, string>();
  if (identity?.identityaddress !== owner) return found;

  const values = identity.contentmultimap?.[DATA_TYPE_DEFINEDKEY.vdxfid] ?? [];
  for (const raw of Array.isArray(values) ? values : [values]) {
    if (typeof raw !== 'string' || !HEX.test(raw)) continue;

    try {
      const bytes = Buffer.from(raw, 'hex');
      const definition = new DefinedKey();
      if (
        definition.fromBuffer(bytes) !== bytes.length ||
        !definition.version.eq(DefinedKey.DEFINEDKEY_VERSION_CURRENT) ||
        !definition.flags.isZero() ||
        !definition.toBuffer().equals(bytes)
      ) {
        continue;
      }

      const {id, nsid} = namespaceOf(definition.vdxfuri);
      if (nsid === owner) found.set(id, nsid);
    } catch {
      continue;
    }
  }

  return found;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const identityUpdateNamespaces = (api: any) => {
  const currentDeclarations = async (coin: string, owner: string): Promise<Map<string, string>> => {
    const content = await api.native.get_identity_content(coin, owner, {
      vdxfkey: DATA_TYPE_DEFINEDKEY.vdxfid,
    });
    if (content?.status !== 'active') {
      throw new Error('The namespace identity is no longer active.');
    }

    return declaredKeys(content.identity, owner);
  };

  const assertNamespaceKeys = async (
    coin: string,
    request: GenericRequest,
    detail: IdentityUpdateRequestDetails,
    identityID: string
  ): Promise<Set<string>> => {
    if (!request.isSigned()) throw new Error('An identity update request must be signed.');

    const signer = request.signature!.identityID.toIAddress();
    const app = request.hasAppOrDelegatorID() ? request.appOrDelegatorID!.toIAddress() : null;
    let signerKeys: Map<string, string> | undefined;
    let appKeys: Map<string, string> | undefined;
    let needsGrant = false;
    const resolved = new Set<string>();
    const names = signedNames(request);

    for (const listed of new Set(detail.getContentMultiMapKeys())) {
      const key = names.get(listed) ?? listed;
      let nsid: string | undefined;

      if (key.includes('::')) {
        const named = namespaceOf(key);
        resolved.add(named.id);
        if (isKnownVdxfKey(named.id)) continue;
        nsid = named.nsid;
      } else {
        resolved.add(key);
        if (isKnownVdxfKey(key)) continue;

        signerKeys ??= await currentDeclarations(coin, signer);
        nsid = signerKeys.get(key);
        if (nsid == null && app != null && app !== signer) {
          appKeys ??= await currentDeclarations(coin, app);
          nsid = appKeys.get(key);
        }
        if (nsid == null) throw new Error(`Cannot update with unknown key ${key}`);
      }

      if (nsid === signer) continue;
      if (nsid !== app) {
        throw new Error(
          'Cannot update with a key outside the signer or authorized delegator namespace.'
        );
      }

      needsGrant = true;
    }

    if (needsGrant) {
      await appAuthorizationChecks(api).assertDelegatorGrant(coin, request, identityID);
    }

    return resolved;
  };

  return {assertNamespaceKeys};
};
