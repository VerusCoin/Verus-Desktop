import {AppEncryptionResponseDetails, DataDescriptor} from 'verus-typescript-primitives';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  // requests own encryptResponseToAddress, so app keys never leave Desktop unencrypted.
  api.native.verusid.generic.encrypt_app_encryption_response = async (
    coin: string,
    detail: AppEncryptionResponseDetails,
    identity: string,
    zaddress: string
  ) => {
    // messagehex is the app's keys, so keep the call out of the logs.
    const signdataResult = await api.native.sign_data(
      coin,
      {
        address: identity,
        messagehex: detail.toBuffer().toString('hex'),
        encrypttoaddress: zaddress,
      },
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

    return dataDescriptor.toJson();
  };

  return api;
};
