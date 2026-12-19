import {
  Credential,
  CredentialKey,
  DataDescriptor,
  DataDescriptorKey,
  FqnVdxfUniValue,
  fromBase58Check,
  VdxfUniValue,
} from 'verus-typescript-primitives';

import {assertNoAppAuthorizationCredentials} from './credentialBucketPolicy';

export const MAX_CREDENTIAL_BUCKET_ENTRIES = 2048;
export const MAX_CREDENTIAL_BUCKET_BYTES = 4 * 1024 * 1024;

const HEX = /^(?:[\da-f]{2})+$/i;

const parseVdxfUniValue = (buffer: Buffer): VdxfUniValue => {
  const value = new VdxfUniValue();
  if (value.fromBuffer(buffer, 0) !== buffer.length) {
    throw new Error('Trailing encrypted credential data.');
  }
  return value;
};

const parseFqnVdxfUniValue = (buffer: Buffer): FqnVdxfUniValue => {
  const value = new FqnVdxfUniValue();
  if (value.fromBuffer(buffer, 0) !== buffer.length) {
    throw new Error('Trailing encrypted credential wrapper.');
  }
  return value;
};

const descriptorOf = (value: unknown): DataDescriptor | null => {
  if (value instanceof DataDescriptor) return value;
  if (value == null || typeof value !== 'object') return null;

  try {
    return DataDescriptor.fromJson(value as Parameters<typeof DataDescriptor.fromJson>[0]);
  } catch {
    return null;
  }
};

export const storedBytesOf = (entry: unknown): Buffer => {
  const hex =
    typeof entry === 'string' ? entry : (entry as {serializedhex?: unknown} | null)?.serializedhex;
  if (typeof hex === 'string' && hex.length <= MAX_CREDENTIAL_BUCKET_BYTES * 2 && HEX.test(hex)) {
    return Buffer.from(hex, 'hex');
  }
  if (Buffer.isBuffer(entry) && entry.length && entry.length <= MAX_CREDENTIAL_BUCKET_BYTES) {
    return Buffer.from(entry);
  }
  if (
    typeof entry === 'string' ||
    Buffer.isBuffer(entry) ||
    (JSON.stringify(entry)?.length ?? 0) > MAX_CREDENTIAL_BUCKET_BYTES * 2
  ) {
    throw new Error(
      'The encrypted credential value exceeds this wallet’s supported size or has invalid encoding.'
    );
  }

  const bytes = VdxfUniValue.fromJson(
    entry as Parameters<typeof VdxfUniValue.fromJson>[0]
  ).toBuffer();
  const parsed = new VdxfUniValue();
  if (
    !bytes.length ||
    parsed.fromBuffer(bytes) !== bytes.length ||
    !parsed.toBuffer().equals(bytes)
  ) {
    throw new Error('Unable to retain the complete stored credential value.');
  }
  return bytes;
};

const credentialOf = (entry: unknown): Credential | null => {
  const value = (entry as Record<string, unknown> | null)?.[CredentialKey.vdxfid];
  if (value == null || typeof value !== 'object') return null;

  try {
    return Credential.fromJson(value as Parameters<typeof Credential.fromJson>[0]);
  } catch {
    return null;
  }
};

const credentialsOfPlaintext = (decrypted: unknown): Credential[] =>
  (Array.isArray(decrypted) ? decrypted : [])
    .map(credentialOf)
    .filter((credential): credential is Credential => credential != null);

const descriptorOfStoredValue = (storedValue: unknown): DataDescriptor | null => {
  if (storedValue instanceof DataDescriptor) return storedValue;

  if (typeof storedValue === 'string') {
    for (const [key, data] of parseFqnVdxfUniValue(Buffer.from(storedValue, 'hex')).entries()) {
      if (key.toAddress() === DataDescriptorKey.vdxfid && data instanceof DataDescriptor) {
        return data;
      }
    }
  }

  if (storedValue != null && typeof storedValue === 'object') {
    const record = storedValue as Record<string, unknown>;
    const descriptor = descriptorOf(
      record[DataDescriptorKey.vdxfid] ?? record[DataDescriptorKey.qualifiedname.name]
    );
    if (descriptor != null) return descriptor;
    if (record.objectdata != null) return descriptorOf(record);
  }

  return null;
};

export const decryptStoredCredentials = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  storedValue: unknown,
  extendedViewingKey: string
): Promise<Credential[]> => {
  const descriptor = descriptorOfStoredValue(storedValue);
  if (descriptor == null || !descriptor.hasEncryptedData()) return [];

  const decrypted = await api.native.decrypt_data(coin, {
    datadescriptor: descriptor.toJson(),
    evk: extendedViewingKey,
  });

  return credentialsOfPlaintext(decrypted);
};

export const decryptAuthorizationCredentialValue = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  storedValue: Buffer,
  extendedViewingKey: string
): Promise<Credential[]> => {
  const nativeTypeKey = fromBase58Check(DataDescriptorKey.vdxfid).hash;
  const native = storedValue.subarray(0, nativeTypeKey.length).equals(nativeTypeKey);
  const wrapper = native ? parseVdxfUniValue(storedValue) : parseFqnVdxfUniValue(storedValue);
  const entries: [string, unknown][] = native
    ? wrapper.values.flatMap(entry => Object.entries(entry))
    : Array.from((wrapper as FqnVdxfUniValue).entries()).map(([key, value]) => [
        key.toAddress(),
        value,
      ]);
  const descriptor = entries[0]?.[1];

  if (
    entries.length !== 1 ||
    entries[0][0] !== DataDescriptorKey.vdxfid ||
    !(descriptor instanceof DataDescriptor) ||
    !descriptor.hasEncryptedData() ||
    descriptor.ivk?.length ||
    descriptor.ssk?.length ||
    descriptor.epk?.length !== 32 ||
    (descriptor.objectdata?.length ?? 0) <= 16 ||
    !wrapper.toBuffer().equals(storedValue)
  ) {
    throw new Error('Invalid self-encrypted authorization credential wrapper.');
  }

  const decrypted = await api.native.decrypt_data(coin, {
    datadescriptor: descriptor.toJson(),
    evk: extendedViewingKey,
  });

  if (
    !Array.isArray(decrypted) ||
    decrypted.length !== 1 ||
    decrypted[0] == null ||
    typeof decrypted[0] !== 'object' ||
    Object.keys(decrypted[0]).length !== 1
  ) {
    throw new Error('An encrypted credential must contain one complete record.');
  }

  const credential = credentialOf(decrypted[0]);
  if (credential == null) {
    throw new Error('The encrypted credential could not be decoded completely.');
  }

  if (!native) assertNoAppAuthorizationCredentials(credential);
  return [credential];
};

export const assertAuthorizationCredentialsComplete = (
  identityID: string,
  unreadable: string[]
): void => {
  if (unreadable.length) {
    const records = `${unreadable.length} stored app record${unreadable.length === 1 ? '' : 's'}`;
    throw new Error(`${records} on ${identityID} could not be read. ${unreadable[0]}`);
  }
};
