import {
  DataDescriptor,
  DataDescriptorOrdinalVDXFObject,
  GenericRequest,
  GenericResponse,
  VerifiableSignatureData,
} from 'verus-typescript-primitives';

import {appAuthorizationChecks} from '../../../utils/appAuthorization';
import {consentRoute, withClaim} from '../../../utils/consentRoute';
import {
  assertAnswerer,
  assertSignInNotExpired,
  assertWalletCanSign,
} from '../../../utils/genericRequest';
import {storageIdentitiesIn} from '../../../utils/genericResponseAnswers';

import {sealToAddress} from './encryptGenericResponseDetails';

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
      await sealToAddress(
        api,
        coin,
        response.signature.identityID.toIAddress(),
        response.getDetailsBuffer().toString('hex'),
        request.encryptResponseToAddress.toAddressString()
      )
    );

    response.details = [new DataDescriptorOrdinalVDXFObject({data: encrypted})];
    response.flags = response.flags.or(GenericResponse.FLAG_DETAILS_ARE_ENCRYPTED);
    if (hadMultiDetails) response.flags = response.flags.or(GenericResponse.FLAG_MULTI_DETAILS);
    response.setFlags();
  };

  consentRoute(
    api,
    '/native/verusid/generic/sign_generic_response',
    {subject: 'response'},
    ({chainTicker, response}) =>
      withClaim(
        () => api.genericRequestUi.beginPendingGenericResponse(response),
        async (claim: {request?: GenericRequest; consume(): void; release(): void}) => {
          const genericResponse = new GenericResponse();
          genericResponse.fromBuffer(Buffer.from(response, 'hex'));

          if (claim.request != null) {
            const signer = genericResponse.signature.identityID.toIAddress();
            const identity = await api.native.get_identity(chainTicker, signer);

            assertWalletCanSign(identity);
            await appAuthorizationChecks(api).assertMayAnswer(chainTicker, claim.request, signer);
            assertAnswerer(claim.request, identity?.identity ?? {});
            await appAuthorizationChecks(api).assertStorageAnswer(
              chainTicker,
              claim.request,
              signer,
              storageIdentitiesIn(genericResponse.details[0])
            );
            await encryptResponseDetails(chainTicker, claim.request, genericResponse);
            assertSignInNotExpired(claim.request);
          }

          const signedResponse = await api.native.verusid.generic.sign_response(
            chainTicker,
            genericResponse
          );

          return signedResponse.toBuffer().toString('hex');
        }
      )
  );

  return api;
};
