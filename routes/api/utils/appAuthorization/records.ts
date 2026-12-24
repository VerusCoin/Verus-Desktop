import {
  AuthorizationCredential,
  AuthorizationStorageBindingCredential,
} from 'verus-typescript-primitives';
import {
  decodeAppAuthorizationRecords,
  loadCurrentIdentityContent,
  resolveAppAuthorizationIdentities,
  SourcedAppAuthorizationRecord,
} from 'verusid-ts-client';

import {credentialBucketOf} from '../credentials/credentialBucket';
import {
  assertAuthorizationCredentialsComplete,
  decryptAuthorizationCredentialValue,
  MAX_CREDENTIAL_BUCKET_BYTES,
  MAX_CREDENTIAL_BUCKET_ENTRIES,
  storedBytesOf,
} from '../credentials/sealedCredentials';

import {IdentityChecks} from './identities';
import {NoPrivateAddressError} from './messages';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('../constants/dev_options');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const recordChecks = (api: any, {chainOf, revisionOf}: IdentityChecks) => {
  const approvalViewOf = async (coin: string, identityID: string, mempool = false) => {
    const {source} = chainOf();
    const user = {identityID, systemID: ROOT_SYSTEM_ID};
    const zaddress = ((await revisionOf(identityID)).identity as {privateaddress?: string})
      .privateaddress;
    if (!zaddress) throw new NoPrivateAddressError();

    const {outerKey, extendedViewingKey} = await credentialBucketOf(api, coin, identityID, zaddress);

    const content = mempool
      ? await api.native.get_identity_content(coin, identityID, {heightend: -1, vdxfkey: outerKey})
      : (await loadCurrentIdentityContent(source, user, outerKey)).revision;
    const stored = content.identity.contentmultimap?.[outerKey];
    const entries = stored == null ? [] : Array.isArray(stored) ? stored : [stored];
    if (entries.length > MAX_CREDENTIAL_BUCKET_ENTRIES) {
      throw new Error('The encrypted credential bucket exceeds this wallet’s supported entry count.');
    }

    const unreadable: string[] = [];
    const members: Buffer[] = [];
    let size = 0;

    for (const entry of entries) {
      let bytes: Buffer;
      try {
        bytes = storedBytesOf(entry);
      } catch (e) {
        unreadable.push(e instanceof Error ? e.message : String(e));
        continue;
      }

      size += bytes.length;
      if (size > MAX_CREDENTIAL_BUCKET_BYTES) {
        throw new Error('The encrypted credential bucket exceeds this wallet’s supported size.');
      }
      members.push(bytes);
    }

    const decrypted = new Map<string, Buffer[]>();
    for (const storedValue of members) {
      const hex = storedValue.toString('hex');
      if (decrypted.has(hex)) continue;

      try {
        const credentials = await decryptAuthorizationCredentialValue(
          api,
          coin,
          storedValue,
          extendedViewingKey
        );
        decrypted.set(hex, credentials.map(credential => credential.toBuffer()));
      } catch (e) {
        unreadable.push(
          (e instanceof Error && e.message) || 'The stored value could not be decrypted.'
        );
      }
    }

    const records: SourcedAppAuthorizationRecord[] = [];
    for (const [hex, credentials] of decrypted) {
      try {
        records.push(
          ...decodeAppAuthorizationRecords(
            credentials.map(credential => ({
              credential,
              source: {...user, outerKey, storedValue: Buffer.from(hex, 'hex')},
            }))
          )
        );
      } catch (e) {
        unreadable.push((e instanceof Error && e.message) || 'The stored record is malformed.');
      }
    }

    return {outerKey, records, unreadable};
  };

  const approvalRecordsOf = async (
    coin: string,
    identityID: string
  ): Promise<SourcedAppAuthorizationRecord[]> => {
    const {records, unreadable} = await approvalViewOf(coin, identityID);
    assertAuthorizationCredentialsComplete(identityID, unreadable);

    return records;
  };

  const connectionsOf = async (coin: string, identityID: string, mempool = false) => {
    const {source} = chainOf();
    const {records, unreadable} = await approvalViewOf(coin, identityID, mempool);
    const grants = await Promise.all(
      records
        .filter(
          (entry): entry is SourcedAppAuthorizationRecord<AuthorizationCredential> =>
            entry.record instanceof AuthorizationCredential
        )
        .map(async entry => {
          try {
            return {
              entry,
              identities: await resolveAppAuthorizationIdentities(source, entry.record, source),
            };
          } catch {
            return {entry, identities: null};
          }
        })
    );

    const bindings = records.filter(
      (entry): entry is SourcedAppAuthorizationRecord<AuthorizationStorageBindingCredential> =>
        entry.record instanceof AuthorizationStorageBindingCredential
    );

    return {grants, bindings, unreadable};
  };

  const pendingChangesOf = async (
    coin: string,
    identityID: string,
    appID: string,
    delegateID: string
  ) => {
    const keysOf = async (mempool: boolean) => {
      const {grants} = await connectionsOf(coin, identityID, mempool);
      return new Set(
        grants
          .filter(
            ({identities}) => identities?.appID === appID && identities.delegateID === delegateID
          )
          .map(({entry}) => `${entry.source.outerKey}:${entry.source.storedValue.toString('hex')}`)
      );
    };
    const [confirmed, withMempool] = await Promise.all([keysOf(false), keysOf(true)]);

    return {
      added: Array.from(withMempool).some(key => !confirmed.has(key)),
      removed: Array.from(confirmed).some(key => !withMempool.has(key)),
    };
  };

  return {approvalViewOf, approvalRecordsOf, connectionsOf, pendingChangesOf};
};

export type RecordChecks = ReturnType<typeof recordChecks>;
