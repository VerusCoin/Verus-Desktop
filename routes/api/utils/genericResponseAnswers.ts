import {
  AppAuthorizationOutcome,
  AppAuthorizationRequestOrdinalVDXFObject,
  AppAuthorizationResponseDetails,
  AppAuthorizationResponseOrdinalVDXFObject,
  AppEncryptionRequestOrdinalVDXFObject,
  AuthenticationRequestOrdinalVDXFObject,
  AuthenticationResponseDetails,
  AuthenticationResponseOrdinalVDXFObject,
  CompactIAddressObject,
  Credential,
  DATA_TYPE_OBJECT_CREDENTIAL,
  DataDescriptor,
  DataPacketRequestOrdinalVDXFObject,
  DataResponseDetails,
  DataResponseOrdinalVDXFObject,
  GenericRequest,
  GenericResponse,
  IdentityUpdateRequestOrdinalVDXFObject,
  IdentityUpdateResponseDetails,
  IdentityUpdateResponseOrdinalVDXFObject,
  OrdinalVDXFObject,
  SignatureData,
  SignatureDataKey,
  UserDataRequestOrdinalVDXFObject,
  VdxfUniValue,
} from 'verus-typescript-primitives';
import {hasAppAuthorizationRequest, requestsStorageIdentities} from 'verusid-ts-client';

import {namedSigners, requestHashOf} from './genericRequest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID} = require('./constants/dev_options');

export type AnswerKind = 'app-authorization' | 'app-encryption' | 'identity-update' | 'data-packet';

export interface DesktopAnswers {
  answerOf: (kind: AnswerKind, detailJSON: unknown) => unknown;
  credentialsOf: (identity: string) => readonly string[];
  identity: string | null;
}

const RESPONSE_MISMATCH = 'The response does not match what Desktop did for this request.';

const fail = (): never => {
  throw new Error(RESPONSE_MISMATCH);
};

const sameAddress = (a?: CompactIAddressObject, b?: CompactIAddressObject): boolean =>
  (a == null && b == null) ||
  (a != null && b != null && a.toBuffer().equals(b.toBuffer()));

const hexOf = (detail: OrdinalVDXFObject): string => detail.toBuffer().toString('hex');

const dataResponse = (requestID: CompactIAddressObject | undefined, data: DataDescriptor) =>
  new DataResponseOrdinalVDXFObject({data: new DataResponseDetails({requestID, data})});

const plainDescriptor = (values: Array<{[key: string]: unknown}>) =>
  new DataDescriptor({
    version: DataDescriptor.DEFAULT_VERSION,
    objectdata: new VdxfUniValue({values} as never).toBuffer(),
  });

export const storageIdentitiesIn = (given: OrdinalVDXFObject | undefined) => {
  if (given instanceof AppAuthorizationResponseOrdinalVDXFObject) {
    return given.data.storageIDs?.map(({storageID, systemID}) => ({
      identityID: storageID.toIAddress(),
      systemID: systemID?.toIAddress() ?? ROOT_SYSTEM_ID,
    }));
  }

  return given instanceof AuthenticationResponseOrdinalVDXFObject &&
    given.data.hasStorageIdentities()
    ? given.data.storageIdentities
    : undefined;
};

const approvalAnswer = (storageIDs: string[] = []) =>
  new AppAuthorizationResponseOrdinalVDXFObject({
    data: new AppAuthorizationResponseDetails({
      outcome: AppAuthorizationOutcome.SUCCESS,
      ...(storageIDs.length > 0
        ? {storageIDs: storageIDs.map(id => ({storageID: CompactIAddressObject.fromAddress(id)}))}
        : {}),
    }),
  });

const credentialAnswer = (
  given: OrdinalVDXFObject,
  detail: UserDataRequestOrdinalVDXFObject,
  credentials: readonly string[]
): boolean => {
  if (!(given instanceof DataResponseOrdinalVDXFObject)) return false;

  try {
    const values = new VdxfUniValue();
    values.fromBuffer(given.data.data.objectdata);

    const sent = values.values.map(value => {
      const credential = value[DATA_TYPE_OBJECT_CREDENTIAL.vdxfid];
      if (!(credential instanceof Credential)) fail();
      if (!credentials.includes((credential as Credential).toBuffer().toString('hex'))) fail();
      return {[DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]: credential};
    });

    return hexOf(given) === hexOf(dataResponse(detail.data.requestID, plainDescriptor(sent)));
  } catch {
    return false;
  }
};

export const assertResponseAnswersRequest = (
  request: GenericRequest,
  response: GenericResponse,
  {answerOf, credentialsOf, identity}: DesktopAnswers
): void => {
  if (response.detailsAreEncrypted()) fail();
  if (!sameAddress(response.requestID, request.requestID)) fail();
  if (response.isTestnet() !== request.isTestnet()) fail();
  if (!sameAddress(response.appOrDelegatorID, request.appOrDelegatorID)) fail();
  if (
    response.hasDelegatorSystemID() !== request.hasDelegatorSystemID() ||
    response.delegatorSystemID !== request.delegatorSystemID
  ) {
    fail();
  }
  if (response.signature?.systemID?.toIAddress() !== ROOT_SYSTEM_ID) fail();

  const signer = response.signature?.identityID?.toIAddress();
  if (signer == null || (identity != null && signer !== identity)) fail();
  if (namedSigners(request).some(named => named !== signer)) fail();
  const credentials = credentialsOf(signer as string);

  const given = response.details;
  const hasAppKeys = request.details.some(
    detail => detail instanceof AppEncryptionRequestOrdinalVDXFObject
  );
  const handshake = hasAppAuthorizationRequest(request);
  if (handshake && !response.hasCreatedAt()) fail();
  let next = 0;

  const expect = (detail: OrdinalVDXFObject): void => {
    if (next >= given.length || hexOf(given[next]) !== hexOf(detail)) fail();
    next++;
  };

  for (const detail of request.details) {
    if (detail instanceof AuthenticationRequestOrdinalVDXFObject) {
      if (hasAppKeys || handshake) continue;
      const storageIdentities = requestsStorageIdentities(request)
        ? (storageIdentitiesIn(given[next]) ?? fail())
        : undefined;
      expect(
        new AuthenticationResponseOrdinalVDXFObject({
          data: new AuthenticationResponseDetails({
            requestID: request.requestID ? request.requestID : detail.data.requestID,
            ...(storageIdentities ? {storageIdentities} : {}),
          }),
        })
      );
    } else if (detail instanceof AppAuthorizationRequestOrdinalVDXFObject) {
      const approval = answerOf('app-authorization', requestHashOf(request).toString('hex')) as
        | {storageIDs?: string[]}
        | undefined;
      if (approval == null) fail();
      expect(approvalAnswer(approval?.storageIDs));
    } else if (detail instanceof AppEncryptionRequestOrdinalVDXFObject) {
      const sealed = answerOf('app-encryption', detail.data.toJson());
      if (sealed == null) fail();
      expect(dataResponse(detail.data.requestID, DataDescriptor.fromJson(sealed as never)));
    } else if (detail instanceof DataPacketRequestOrdinalVDXFObject) {
      const count = detail.data.signableObjects.length + (detail.data.statements ?? []).length;
      const values = Array.from({length: count}, (_, objectIndex) => {
        const signature = answerOf('data-packet', {packet: detail.data, objectIndex});
        if (signature == null) fail();
        return {[SignatureDataKey.vdxfid]: SignatureData.fromJson(signature as never)};
      });
      expect(dataResponse(detail.data.requestID, plainDescriptor(values)));
    } else if (detail instanceof IdentityUpdateRequestOrdinalVDXFObject) {
      const txid = answerOf('identity-update', detail.data.toJson());
      if (typeof txid !== 'string') fail();
      expect(
        new IdentityUpdateResponseOrdinalVDXFObject({
          data: new IdentityUpdateResponseDetails({
            txid: Buffer.from(txid as string, 'hex').reverse(),
            requestID: detail.data.requestID,
          }),
        })
      );
    } else if (detail instanceof UserDataRequestOrdinalVDXFObject) {
      if (next < given.length && credentialAnswer(given[next], detail, credentials)) next++;
    }
  }

  if (next !== given.length) fail();
};
