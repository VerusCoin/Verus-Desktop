import {GenericRequest} from 'verus-typescript-primitives';
import {IdentityRevision, loadIdentityRevision, VerusIdInterface} from 'verusid-ts-client';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../constants/dev_options');

// The name to show for an identity: its full name, or the given address when there is none.
export const fullNameOf = (revision: unknown, identityID: string): string =>
  (revision as {fullyqualifiedname?: string} | null)?.fullyqualifiedname ?? identityID;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const identityChecks = (api: any) => {
  const chainOf = () => {
    const verusId = new VerusIdInterface(
      ROOT_SYSTEM_ID,
      '',
      undefined,
      api.native.getRpcInterface(ROOT_SYSTEM_NAME, ROOT_SYSTEM_ID).rpcRequestOverride
    );

    return {
      verusId,
      source: {rpc: verusId.interface, systemID: ROOT_SYSTEM_ID, rootSystemID: ROOT_SYSTEM_ID},
    };
  };

  const revisionOf = (identityID: string): Promise<IdentityRevision> =>
    loadIdentityRevision(chainOf().source, {identityID, systemID: ROOT_SYSTEM_ID});

  // Names an identity for display, falling back to its address when it cannot be read.
  const nameOf = async (identityID: string): Promise<string> => {
    try {
      return fullNameOf(await revisionOf(identityID), identityID);
    } catch {
      return identityID;
    }
  };

  const delegateOf = async (request: GenericRequest) => {
    const {verusId, source} = chainOf();
    const delegate = {
      identityID: request.signature!.identityID.toIAddress(),
      systemID: ROOT_SYSTEM_ID,
    };

    const {height} = await verusId.getSignatureInfo(
      delegate.identityID,
      request.signature!.signatureAsVch.toString('base64'),
      ROOT_SYSTEM_ID
    );
    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new Error('Invalid request signature height.');
    }

    const [signed, current] = await Promise.all([
      loadIdentityRevision(source, delegate, height),
      loadIdentityRevision(source, delegate),
    ]);

    return {source, delegate, signed, current};
  };

  return {chainOf, revisionOf, nameOf, delegateOf};
};

export type IdentityChecks = ReturnType<typeof identityChecks>;
