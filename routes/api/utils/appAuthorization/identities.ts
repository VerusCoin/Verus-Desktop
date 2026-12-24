import {GenericRequest} from 'verus-typescript-primitives';
import {IdentityRevision, loadIdentityRevision, VerusIdInterface} from 'verusid-ts-client';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {ROOT_SYSTEM_ID, ROOT_SYSTEM_NAME} = require('../constants/dev_options');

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

  return {chainOf, revisionOf, delegateOf};
};

export type IdentityChecks = ReturnType<typeof identityChecks>;
