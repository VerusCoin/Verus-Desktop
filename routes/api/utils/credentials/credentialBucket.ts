import {DataDescriptor, IDENTITY_CREDENTIAL} from 'verus-typescript-primitives';

import {ZGetEncryptionAddressResult} from '../../native/zgetencryptionaddress';

export interface CredentialBucket {
  ivk: string;
  address: string;
  extendedViewingKey: string;
  outerKey: string;
}

export const credentialBucketOf = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  identityID: string,
  privateAddress: string
): Promise<CredentialBucket> => {
  const keys: ZGetEncryptionAddressResult = await api.native.z_get_encryption_address(coin, {
    address: privateAddress,
    fromid: identityID,
    toid: identityID,
  });
  const result = await api.native.get_vdxf_id(
    coin,
    IDENTITY_CREDENTIAL.vdxfid,
    {uint256: keys.ivk},
    {redactLogs: true}
  );

  if (!result?.vdxfid) {
    throw new Error('Failed to generate credential key');
  }

  return {
    ivk: keys.ivk,
    address: keys.address,
    extendedViewingKey: keys.extendedviewingkey,
    outerKey: result.vdxfid,
  };
};

export const isSealedDescriptor = (json: unknown): boolean => {
  try {
    const descriptor = DataDescriptor.fromJson(json as Parameters<typeof DataDescriptor.fromJson>[0]);
    return (
      descriptor.hasEncryptedData() &&
      !descriptor.ivk?.length &&
      !descriptor.ssk?.length &&
      descriptor.epk?.length === 32 &&
      (descriptor.objectdata?.length ?? 0) > 16
    );
  } catch {
    return false;
  }
};
