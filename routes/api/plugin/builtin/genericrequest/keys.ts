import {createHash} from 'crypto';

import {
  AppAuthorizationRequestOrdinalVDXFObject,
  AppEncryptionRequestDetails,
  AppEncryptionRequestOrdinalVDXFObject,
  DataPacketRequestOrdinalVDXFObject,
  GenericRequest,
  IdentityUpdateRequestDetails,
  IdentityUpdateRequestOrdinalVDXFObject,
  VerusPayInvoiceDetailsOrdinalVDXFObject,
} from 'verus-typescript-primitives';
import {hasAppAuthorizationRequest} from 'verusid-ts-client';

import {requestHashOf} from '../../../utils/genericRequest';
import {DetailKind, PendingEntry} from '../consentwindows';

// Prefixed so a generic request window can never match a v1 response in sign_response.
export const genericRequestFingerprint = (request: GenericRequest): string =>
  `v2:${createHash('sha256').update(request.toBuffer()).digest('hex')}`;

export const detailKey = (kind: DetailKind, json: unknown): string => {
  if (kind === 'app-authorization') {
    return `${kind}:${String(json)}`;
  }
  if (kind === 'invoice') {
    return `${kind}:${(json as {toBuffer(): Buffer}).toBuffer().toString('hex')}`;
  }
  if (kind === 'data-packet') {
    const {packet, objectIndex} = json as {packet: {toBuffer(): Buffer}; objectIndex: number};
    return `${kind}:${packet.toBuffer().toString('hex')}:${objectIndex}`;
  }

  const detail =
    kind === 'app-encryption'
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        AppEncryptionRequestDetails.fromJson(json as any)
      : // eslint-disable-next-line @typescript-eslint/no-explicit-any
        IdentityUpdateRequestDetails.fromJson(json as any);
  return `${kind}:${detail.toBuffer().toString('hex')}`;
};

export const boundDetailsOf = (request: GenericRequest): string[] =>
  request.details.flatMap(detail => {
    if (detail instanceof AppEncryptionRequestOrdinalVDXFObject) {
      return [detailKey('app-encryption', detail.data.toJson())];
    }
    if (detail instanceof IdentityUpdateRequestOrdinalVDXFObject) {
      return [detailKey('identity-update', detail.data.toJson())];
    }
    if (detail instanceof VerusPayInvoiceDetailsOrdinalVDXFObject) {
      return [detailKey('invoice', detail.data)];
    }
    if (detail instanceof AppAuthorizationRequestOrdinalVDXFObject) {
      return [detailKey('app-authorization', requestHashOf(request).toString('hex'))];
    }
    if (detail instanceof DataPacketRequestOrdinalVDXFObject) {
      const count = detail.data.signableObjects.length + (detail.data.statements ?? []).length;
      return Array.from({length: count}, (_, objectIndex) =>
        detailKey('data-packet', {packet: detail.data, objectIndex})
      );
    }
    return [];
  });

export const isHandshake = (request?: GenericRequest): boolean =>
  request != null && hasAppAuthorizationRequest(request);

export const approvalKey = (entry: PendingEntry): string =>
  detailKey('app-authorization', entry.requestHash);
