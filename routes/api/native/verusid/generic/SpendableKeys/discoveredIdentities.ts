import {VerusdRpcInterface} from 'verusd-rpc-ts-client';

import {IdentityDefinition, IdentityResult, unwrapRpc} from '../daemonHelpers';
import {IdentityClaim, validateLookupBinding} from './spendableKeyHelpers';

export const getIdentityFromResult = (result: IdentityResult): IdentityDefinition =>
  result.identity ?? result;

export const getIdentityDisplayName = (
  result: IdentityResult,
  identity: IdentityDefinition,
  systemId: string
): string | undefined => {
  if (result.fullyqualifiedname || result.friendlyname) {
    return result.fullyqualifiedname || result.friendlyname;
  }

  if (identity.fullyqualifiedname || identity.friendlyname) {
    return identity.fullyqualifiedname || identity.friendlyname;
  }

  if (identity.name && (identity.parent == null || identity.parent === systemId)) {
    return `${identity.name}@`;
  }

  return undefined;
};

export const normalizeIdentityResults = (result?: IdentityResult | IdentityResult[] | null) => {
  if (result == null) return [];

  return (Array.isArray(result) ? result : [result])
    .filter(identityResult => identityResult != null)
    .map(identityResult => ({
      ...identityResult,
      txid: identityResult.txout?.txid || identityResult.txid,
      vout:
        identityResult.txout?.voutnum == null ? identityResult.vout : identityResult.txout.voutnum,
    }));
};

const enrichIdentityResult = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  identityResult: IdentityResult
): Promise<IdentityResult | null> => {
  const identityAddress = getIdentityFromResult(identityResult)?.identityaddress;

  if (!identityAddress) return null;

  try {
    const directResult = (unwrapRpc(await rpc.getIdentity(identityAddress)) ??
      {}) as IdentityResult;

    validateLookupBinding(
      systemName,
      identityAddress,
      directResult.identity?.identityaddress,
      directResult.fullyqualifiedname
    );

    return {
      ...identityResult,
      ...directResult,
      identity: getIdentityFromResult(directResult),
    };
  } catch (e) {
    console.warn(e instanceof Error ? e.message : e);
    return null;
  }
};

export interface IdentityAuthorityIssue {
  label: 'Recovery ID' | 'Revocation ID';
  authority: string;
  authorityDisplay: string;
}

const getAuthorityDisplayName = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  authority: string
): Promise<string> => {
  try {
    const result = (unwrapRpc(await rpc.getIdentity(authority)) ?? {}) as IdentityResult;

    validateLookupBinding(
      systemName,
      authority,
      result.identity?.identityaddress,
      result.fullyqualifiedname
    );

    return result.fullyqualifiedname || authority;
  } catch (e) {
    console.warn(e instanceof Error ? e.message : e);
    return authority;
  }
};

// Mobile's getIdentityAuthorityIssues: another identity that can still recover or revoke this
// one after it is claimed. The claim screen names each one in a warning.
export const getIdentityAuthorityIssues = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  claim: IdentityClaim
): Promise<IdentityAuthorityIssue[]> => {
  const identity = getIdentityFromResult(claim.result);
  const authorities: [IdentityAuthorityIssue['label'], string | undefined][] = [
    ['Recovery ID', identity.recoveryauthority],
    ['Revocation ID', identity.revocationauthority],
  ];
  const issues: IdentityAuthorityIssue[] = [];

  for (const [label, authority] of authorities) {
    if (!authority || authority === claim.identityAddress) continue;

    issues.push({
      label,
      authority,
      authorityDisplay: await getAuthorityDisplayName(rpc, systemName, authority),
    });
  }

  return issues;
};

export const enrichIdentityResults = async (
  rpc: VerusdRpcInterface,
  systemName: string,
  identityResults: IdentityResult[]
): Promise<IdentityResult[]> =>
  (
    await Promise.all(identityResults.map(result => enrichIdentityResult(rpc, systemName, result)))
  ).filter((result): result is IdentityResult => result != null);
