import {Credential, GenericRequest} from 'verus-typescript-primitives';

import {assertNamedSigner, requestedCredentialKeys} from '../../../utils/genericRequest';
import {consentWindowsOf, PendingEntry} from '../consentwindows';

export const requestCredentials = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  windows: ReturnType<typeof consentWindowsOf>
): void => {
  const {matchingEntries, assertSameIdentity} = windows;

  api.genericRequestUi.hasPendingCredentialScope = (scope: string): boolean =>
    typeof scope === 'string' &&
    matchingEntries(
      entry =>
        entry.credentialScope != null &&
        entry.credentialScope === scope &&
        entry.requestHash != null &&
        entry.requiresEncryptedDetails === true
    ).length > 0;

  const credentialEntries = (scope: string): [number, PendingEntry][] =>
    matchingEntries(
      entry => entry.credentialScope === scope && entry.requiresEncryptedDetails === true
    );

  api.genericRequestUi.pendingCredentialKeys = (scope: string): string[] => {
    const [match] = credentialEntries(scope);
    return match?.[1].request == null ? [] : requestedCredentialKeys(match[1].request);
  };

  api.genericRequestUi.pendingCredentialRequest = (scope: string): GenericRequest => {
    const [match] = credentialEntries(scope);
    if (match?.[1].request == null) {
      throw new Error('No focused login-consent request is pending for this scope');
    }

    return match[1].request;
  };

  api.genericRequestUi.recordCredentials = (
    scope: string,
    identity: string,
    credentials: Array<Record<string, unknown>>
  ): void => {
    const matches = credentialEntries(scope);
    if (matches.length !== 1) {
      throw new Error('No focused login-consent request is pending for this scope');
    }

    const [, entry] = matches[0];
    assertSameIdentity(entry, identity);
    assertNamedSigner(entry.request, identity);
    entry.credentials?.set(
      identity,
      credentials.map(credential =>
        new Credential(JSON.parse(JSON.stringify(credential))).toBuffer().toString('hex')
      )
    );
  };
};
