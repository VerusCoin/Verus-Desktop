import {DataDescriptor} from 'verus-typescript-primitives';

export const sealToAddress = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  coin: string,
  identity: string,
  messagehex: string,
  zaddress: string
) => {
  const signdataResult = await api.native.sign_data(
    coin,
    {address: identity, messagehex, encrypttoaddress: zaddress},
    {redactLogs: true}
  );

  const encryptedDescriptor = signdataResult.mmrdescriptor_encrypted;

  if (
    !encryptedDescriptor ||
    !encryptedDescriptor.datadescriptors ||
    encryptedDescriptor.datadescriptors.length === 0
  ) {
    throw new Error('No encrypted data descriptor returned from signdata.');
  }

  const dataDescriptor = DataDescriptor.fromJson(encryptedDescriptor.datadescriptors[0]);

  if (!dataDescriptor.hasEncryptedData()) {
    throw new Error('signdata did not encrypt the response details.');
  }

  // Only the holder of the request's address may open the details, so no key travels with them.
  if (dataDescriptor.ivk != null || dataDescriptor.ssk != null) {
    throw new Error('signdata returned a decryption key with the response details.');
  }

  return dataDescriptor.toJson();
};
