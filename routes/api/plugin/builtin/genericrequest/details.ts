import {GenericRequest} from 'verus-typescript-primitives';

import {Reservation} from '../../../utils/delegatedOperations';
import {assertConsentCaller} from '../../../utils/genericRequest';
import {consentWindowsOf, DetailKind, PendingEntry} from '../consentwindows';

import {approvalKey, detailKey, isHandshake} from './keys';

export type ReserveOperation = (
  request: GenericRequest,
  step: string,
  user?: string,
  keepAnswer?: boolean
) => Promise<Reservation | null>;

export const requestDetails = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  windows: ReturnType<typeof consentWindowsOf>,
  reserveOperation: ReserveOperation
): void => {
  const {
    pendingRequests,
    pendingEntryIsLive,
    matchingEntries,
    assertSignatureVerified,
    assertSameIdentity,
    assertSameScope,
  } = windows;

  // The consent window may only have Desktop execute a detail of its own focused request, once.
  // release() puts it back if executing failed, so the window can try again.
  api.genericRequestUi.beginPendingDetail = (
    kind: DetailKind,
    detailJSON: unknown,
    identity?: string,
    scope?: string
  ) => {
    const key = detailKey(kind, detailJSON);
    const isBound = (entry: PendingEntry) => entry.boundDetails?.includes(key) === true;
    const [match] = matchingEntries(isBound);
    if (match == null) {
      assertSignatureVerified(isBound);
      throw new Error('This request detail is not part of the focused login-consent request');
    }

    const [, entry] = match;
    assertSameIdentity(entry, identity);
    if (kind === 'app-encryption') {
      assertSameScope(entry, scope);
      if (isHandshake(entry.request) && entry.answers?.has(approvalKey(entry)) !== true) {
        throw new Error('Approve the app before its keys are made.');
      }
    }
    const details = entry.boundDetails as string[];
    details.splice(details.indexOf(key), 1);
    let finished = false;

    return Object.freeze({
      request: entry.request,
      reserve: () => reserveOperation(entry.request as GenericRequest, key, identity),
      consume(answer?: unknown) {
        if (finished) return;
        finished = true;
        if (identity != null) entry.identity = identity;
        if (answer !== undefined) entry.answers?.set(key, answer);
      },
      release() {
        if (finished) return;
        finished = true;
        details.push(key);
      },
    });
  };

  api.genericRequestUi.pendingRequestOf = (
    kind: DetailKind,
    detailJSON: unknown
  ): GenericRequest | undefined =>
    matchingEntries(entry => entry.boundDetails?.includes(detailKey(kind, detailJSON)) === true)[0]?.[1]
      .request;

  api.genericRequestUi.pendingRequestByHash = (requestHash: unknown): GenericRequest => {
    const isRequest = (entry: PendingEntry) =>
      entry.request != null && entry.requestHash != null && entry.requestHash === requestHash;
    const [match] = matchingEntries(isRequest);
    if (match == null) {
      assertSignatureVerified(isRequest);
      throw new Error('This request is not the focused login-consent request');
    }

    return match[1].request as GenericRequest;
  };

  api.genericRequestUi.approvalOf = (
    requestHash: unknown
  ): {request: GenericRequest; identity: string} => {
    const entry = [...pendingRequests.values()].find(
      candidate =>
        pendingEntryIsLive(candidate) &&
        candidate.signatureVerified === true &&
        candidate.requestHash === requestHash &&
        candidate.identity != null &&
        candidate.answers?.has(approvalKey(candidate)) === true
    );
    if (entry == null) throw new Error('This request has no approval to check.');

    return {request: entry.request as GenericRequest, identity: entry.identity as string};
  };

  // For the execute routes: only the consent window gets a claim on its detail.
  api.genericRequestUi.beginCallerDetail = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    req: any,
    kind: DetailKind,
    detailJSON: unknown,
    identity?: string,
    scope?: string
  ) => {
    assertConsentCaller(req);
    return api.genericRequestUi.beginPendingDetail(kind, detailJSON, identity, scope);
  };
};
