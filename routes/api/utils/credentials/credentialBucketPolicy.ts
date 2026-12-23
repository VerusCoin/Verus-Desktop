import {
  AuthorizationCredential,
  AuthorizationStorageBindingCredential,
  ContentMultiMapRemove,
  ContentMultiMapRemoveKey,
  Credential,
  DataDescriptor,
  DataDescriptorKey,
  FqnVdxfUniValue,
  fromBase58Check,
  getDataKey,
  I_ADDR_VERSION,
  IdentityUpdateRequestDetails,
  toBase58Check,
  VdxfUniValue,
} from 'verus-typescript-primitives';

import {isIAddress} from '../addresses';
import {isKnownVdxfKey} from '../knownVdxfKeys';
import {credentialBucketOf} from './credentialBucket';

export interface Removal {
  action: number;
  clearMap?: boolean;
  entryKey?: string;
}

interface BucketOwner {
  identityaddress: string;
  privateaddress?: string;
}

interface MapKey {
  toAddress(): string;
  toString(): string;
  isFQN?(): boolean;
}

const AUTHORIZATION_CREDENTIAL_KEYS = new Set<unknown>([
  AuthorizationCredential.CREDENTIAL_KEY,
  AuthorizationStorageBindingCredential.CREDENTIAL_KEY,
]);
const MAX_REVIEW_DEPTH = 32;
const HEX = /^(?:[\da-f]{2})+$/i;
const REMOVE_KEY = ContentMultiMapRemoveKey.vdxfid;
const AUTHORIZATION_REMOVAL_ERROR = 'Removing app authorization records requires Connected apps.';

const unverifiableRemoval = (): Error =>
  new Error(
    `This identity update contains a content removal that cannot be verified. ${AUTHORIZATION_REMOVAL_ERROR}`
  );

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value);

const credentialKeyOf = (value: object): unknown => {
  const record = value as {credentialKey?: unknown; credentialkey?: unknown};
  return record.credentialKey || record.credentialkey;
};

export const assertNoAppAuthorizationCredentials = (input: unknown): void => {
  const ancestors = new Set<object>();

  const visit = (value: unknown, depth = 0): void => {
    if (depth > MAX_REVIEW_DEPTH) throw new Error('Credential data is nested too deeply.');
    if (value == null) return;

    if (typeof value === 'object' && AUTHORIZATION_CREDENTIAL_KEYS.has(credentialKeyOf(value))) {
      throw new Error(
        'App approvals and storage-management records require the dedicated app authorization review.'
      );
    }

    if (value instanceof Credential) return;

    if (Buffer.isBuffer(value) || (typeof value === 'string' && HEX.test(value))) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'hex');
      const decoded = new VdxfUniValue();
      try {
        if (decoded.fromBuffer(bytes) !== bytes.length || !decoded.toBuffer().equals(bytes)) return;
      } catch {
        return;
      }
      for (const entry of decoded.values) {
        for (const [key, child] of Object.entries(entry)) {
          if (key) visit(child, depth + 1);
        }
      }
      return;
    }

    if (typeof value !== 'object' || ancestors.has(value)) return;
    ancestors.add(value);
    try {
      if (value instanceof DataDescriptor) {
        if (!value.hasEncryptedData()) visit(value.objectdata, depth + 1);
      } else if (value instanceof FqnVdxfUniValue) {
        for (const [, child] of value.entries()) visit(child, depth + 1);
      } else if (value instanceof VdxfUniValue) {
        visit(value.values, depth + 1);
      } else if (value instanceof Map) {
        for (const child of value.values()) visit(child, depth + 1);
      } else {
        for (const child of Object.values(value)) visit(child, depth + 1);
      }
    } finally {
      ancestors.delete(value);
    }
  };

  visit(input);
};

export const isRemovalKey = (key: string): boolean => {
  if (key === REMOVE_KEY) return true;
  if (!key.includes('::')) return false;

  try {
    return getDataKey(key).id === REMOVE_KEY;
  } catch {
    return false;
  }
};

export const toRemoval = (value: unknown, depth = 0): Removal => {
  if (depth > MAX_REVIEW_DEPTH) throw unverifiableRemoval();
  let removal: ContentMultiMapRemove;

  if (value instanceof ContentMultiMapRemove) {
    removal = value;
  } else {
    if (!isPlainObject(value)) throw unverifiableRemoval();
    if (isPlainObject(value[REMOVE_KEY])) return toRemoval(value[REMOVE_KEY], depth + 1);
    try {
      removal = ContentMultiMapRemove.fromJson(
        value as unknown as Parameters<typeof ContentMultiMapRemove.fromJson>[0]
      );
    } catch {
      throw unverifiableRemoval();
    }
  }

  let action: number;
  try {
    action = removal.action.toNumber();
    if (
      !removal.version.gte(ContentMultiMapRemove.VERSION_FIRST) ||
      !removal.version.lte(ContentMultiMapRemove.VERSION_LAST)
    ) {
      throw unverifiableRemoval();
    }
  } catch {
    throw unverifiableRemoval();
  }

  if (action === ContentMultiMapRemove.ACTION_CLEAR_MAP.toNumber()) {
    return {action, clearMap: true};
  }
  if (
    action !== ContentMultiMapRemove.ACTION_REMOVE_ONE_KEYVALUE.toNumber() &&
    action !== ContentMultiMapRemove.ACTION_REMOVE_ALL_KEYVALUE.toNumber() &&
    action !== ContentMultiMapRemove.ACTION_REMOVE_ALL_KEY.toNumber()
  ) {
    throw unverifiableRemoval();
  }

  if (!isIAddress(removal.entryKey)) throw unverifiableRemoval();

  return {
    action,
    entryKey: toBase58Check(fromBase58Check(removal.entryKey as string).hash, I_ADDR_VERSION),
  };
};

const wrapperEntries = (value: VdxfUniValue): [string, unknown][] =>
  value instanceof FqnVdxfUniValue
    ? Array.from(value.entries()).map(([key, child]): [string, unknown] => [key.toAddress(), child])
    : (value.values ?? []).flatMap(entry => Object.entries(entry));

const decodeRemovalBytes = (bytes: Buffer): VdxfUniValue => {
  for (const decoded of [new FqnVdxfUniValue(), new VdxfUniValue()]) {
    try {
      if (decoded.fromBuffer(bytes) !== bytes.length || !decoded.toBuffer().equals(bytes)) continue;
    } catch {
      continue;
    }
    if (wrapperEntries(decoded).length) return decoded;
  }
  throw unverifiableRemoval();
};

const collectRemovals = (value: unknown, removals: Removal[], depth = 0): void => {
  if (depth > MAX_REVIEW_DEPTH || value == null) throw unverifiableRemoval();

  if (Array.isArray(value)) {
    if (!value.length) throw unverifiableRemoval();
    value.forEach(child => collectRemovals(child, removals, depth + 1));
    return;
  }

  if (Buffer.isBuffer(value) || (typeof value === 'string' && HEX.test(value))) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'hex');
    collectRemovals(decodeRemovalBytes(bytes), removals, depth + 1);
    return;
  }

  if (value instanceof ContentMultiMapRemove) {
    removals.push(toRemoval(value));
    return;
  }

  if (value instanceof DataDescriptor) {
    if (value.hasEncryptedData() || !value.objectdata) throw unverifiableRemoval();
    collectRemovals(value.objectdata, removals, depth + 1);
    return;
  }

  if (value instanceof VdxfUniValue) {
    const entries = wrapperEntries(value);
    if (!entries.length) throw unverifiableRemoval();
    for (const [key, child] of entries) {
      if (key === REMOVE_KEY) {
        removals.push(toRemoval(child));
      } else if (key === DataDescriptorKey.vdxfid) {
        collectRemovals(
          child instanceof DataDescriptor
            ? child
            : new DataDescriptor(child as ConstructorParameters<typeof DataDescriptor>[0]),
          removals,
          depth + 1
        );
      } else {
        throw unverifiableRemoval();
      }
    }
    return;
  }

  if (isPlainObject(value) && isPlainObject(value[REMOVE_KEY])) {
    removals.push(toRemoval(value));
    return;
  }

  throw unverifiableRemoval();
};

const isNamedKey = (key: MapKey, address: string): boolean => {
  if (typeof key.isFQN !== 'function' || !key.isFQN()) return false;
  const name = key.toString();
  return name.includes('::') && getDataKey(name).id === address;
};

export const assertNoDirectBucketUpdates = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  detail: IdentityUpdateRequestDetails,
  owner: BucketOwner,
  namedKeys: ReadonlySet<string>
): Promise<void> => {
  const isOpaque = (address: string): boolean =>
    !isKnownVdxfKey(address) && !namedKeys.has(address);
  const contentEntries = Array.from(
    detail.identity?.contentMultiMap?.kvContent.entries() ?? []
  ) as unknown as [MapKey, unknown[]][];
  const uploadKeys = Array.from(detail.signDataMap?.entries() ?? []).map(
    ([key]) => key as unknown as MapKey
  );
  const writes = [
    ...contentEntries.filter(([, values]) => values.length).map(([key]) => key),
    ...uploadKeys,
  ];

  const opaqueKeys = new Set(
    writes
      .filter(key => isOpaque(key.toAddress()) && !isNamedKey(key, key.toAddress()))
      .map(key => key.toAddress())
  );
  const removalValues = contentEntries
    .filter(([key, values]) => key.toAddress() === REMOVE_KEY && values.length)
    .flatMap(([, values]) => values);
  const uploadsRemoval = uploadKeys.some(key => key.toAddress() === REMOVE_KEY);

  if (!opaqueKeys.size && !removalValues.length && !uploadsRemoval) return;

  const requestedAddress = detail.identity?.privateAddresses?.[0]?.toAddressString?.();
  const privateAddresses = [...new Set([owner.privateaddress, requestedAddress])].filter(
    (address): address is string => typeof address === 'string' && address.length > 0
  );
  if (!privateAddresses.length) return;
  if (uploadsRemoval) throw unverifiableRemoval();

  const removals: Removal[] = [];
  for (const value of removalValues) collectRemovals(value, removals);
  if (removals.some(removal => removal.clearMap)) {
    throw new Error(
      `Clearing all identity content would also remove app authorization records. ${AUTHORIZATION_REMOVAL_ERROR}`
    );
  }

  const opaqueRemovals = new Set(
    removals
      .map(removal => removal.entryKey)
      .filter((key): key is string => key != null && isOpaque(key))
  );
  if (!opaqueKeys.size && !opaqueRemovals.size) return;

  for (const privateAddress of privateAddresses) {
    const {outerKey} = await credentialBucketOf(api, coin, owner.identityaddress, privateAddress);
    if (opaqueRemovals.has(outerKey)) throw new Error(AUTHORIZATION_REMOVAL_ERROR);
    if (opaqueKeys.has(outerKey)) {
      throw new Error(
        'Direct writes to the self-encrypted credential bucket require dedicated app authorization review.'
      );
    }
  }
};
