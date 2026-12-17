import {
  DataDescriptor,
  DataDescriptorOrdinalVDXFObject,
  GenericRequest,
  GenericResponse,
  VerifiableSignatureData,
} from 'verus-typescript-primitives';

import {
  assertConsentCallerOnRootSystem,
  assertSignInConstraints,
  hasSignInConstraints,
} from '../../../utils/genericRequest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.sign_response = async (coin: string, response: GenericResponse) => {
    
    if (!response.signature.version.eq(VerifiableSignatureData.DEFAULT_VERSION)) {
      throw new Error('Unsupported response signature version');
    }

    const identity = response.signature.identityID.toIAddress();
    const dataHash = response.getRawDataSha256().toString('hex');
    const signdataResult = await api.native.sign_data(coin, {
      address: identity,
      datahash: dataHash,
    });

    if (!signdataResult || !signdataResult.signature) {
      throw new Error('No signature returned from signdata.');
    }

    if (!(await api.native.verify_hash(coin, identity, dataHash, signdataResult.signature))) {
      throw new Error(
        'Response failed verification, ensure the identity you selected is still under your control.'
      );
    }

    response.signature.signatureAsVch = Buffer.from(signdataResult.signature, 'base64');

    return response;
  };

  const encryptResponseDetails = async (
    coin: string,
    request: GenericRequest,
    response: GenericResponse
  ): Promise<void> => {
    if (!request.hasEncryptResponseToAddress() || response.details.length === 0) return;

    const hadMultiDetails = response.hasMultiDetails() || response.details.length > 1;
    response.setFlags();

    const encrypted = DataDescriptor.fromJson(
      await api.native.verusid.generic.encrypt_generic_response_details(
        coin,
        response.getDetailsBuffer().toString('hex'),
        response.signature.identityID.toIAddress(),
        request.encryptResponseToAddress.toAddressString()
      )
    );

    response.details = [new DataDescriptorOrdinalVDXFObject({data: encrypted})];
    response.flags = response.flags.or(GenericResponse.FLAG_DETAILS_ARE_ENCRYPTED);
    if (hadMultiDetails) response.flags = response.flags.or(GenericResponse.FLAG_MULTI_DETAILS);
    response.setFlags();
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.setPost('/native/verusid/generic/sign_generic_response', async (req: any, res: any) => {
    const {chainTicker, response} = req.body;
    let pendingClaim = null;

    try {
      // Same rule as the v1 sign_response: the consent window can only sign the answer to the
      // focused request it was opened for, once.
      assertConsentCallerOnRootSystem(req, chainTicker, 'response');
      pendingClaim = api.loginConsentUi.beginPendingGenericResponse(response);

      // The response comes in as a hex string of the buffer representation.
      const genericResponse = new GenericResponse();
      genericResponse.fromBuffer(Buffer.from(response, 'hex'));

      if (pendingClaim.request != null) {
        if (hasSignInConstraints(pendingClaim.request)) {
          const signer = await api.native.get_identity(
            chainTicker,
            genericResponse.signature.identityID.toIAddress()
          );
          assertSignInConstraints(pendingClaim.request, signer?.identity ?? {});
        }
        await encryptResponseDetails(chainTicker, pendingClaim.request, genericResponse);
      }

      const signedResponse = await api.native.verusid.generic.sign_response(
        chainTicker,
        genericResponse
      );
      const signedHex = signedResponse.toBuffer().toString('hex');
      pendingClaim.consume(signedHex);
      res.send(
        JSON.stringify({
          msg: 'success',
          result: signedHex,
        })
      );
    } catch (e) {
      if (pendingClaim != null) pendingClaim.release();
      const message = e instanceof Error ? e.message : String(e);
      res.send(
        JSON.stringify({
          msg: 'error',
          result: message,
        })
      );
    }
  }, true);

  return api;
};
