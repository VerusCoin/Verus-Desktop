import {
  DataDescriptor,
  DataPacketRequestDetails,
  DataPacketRequestOrdinalVDXFObject,
  GenericRequest,
} from 'verus-typescript-primitives';

import {
  assertConsentCallerOnRootSystem,
  assertIndex,
  parseGenericRequestHex,
} from '../../../utils/genericRequest';

export const assertDataPacketIsForSigning = (details: DataPacketRequestDetails): void => {
  const hasFlag = (flag: typeof details.flags) => details.flags.and(flag).eq(flag);

  if (hasFlag(DataPacketRequestDetails.FLAG_FOR_TRANSMITTAL_TO_USER)) {
    throw new Error('Data packet transmittal to the user is not supported.');
  }
  if (!hasFlag(DataPacketRequestDetails.FLAG_FOR_USERS_SIGNATURE)) {
    throw new Error("Only data packet requests for the user's signature are supported.");
  }
  if (!Array.isArray(details.signableObjects) || details.signableObjects.length === 0) {
    throw new Error('Data packet request must contain at least one signable object.');
  }
};

/* getDataPacketDetails finds the data packet the request asks to sign. */
export const getDataPacketDetails = (
  request: GenericRequest,
  detailIndex: number
): DataPacketRequestDetails => {
  assertIndex(detailIndex, 'request details');
  const detail = request.details[detailIndex];

  if (detail == null) throw new Error('Invalid index for request details');
  if (!(detail instanceof DataPacketRequestOrdinalVDXFObject)) {
    throw new Error('Data packet details not found at specified index');
  }
  if (!detail.data.isValid()) throw new Error('DataPacketRequestDetails is not valid.');
  assertDataPacketIsForSigning(detail.data);

  return detail.data;
};

// The bytes Verus Mobile hashes (signDataPacket.js): text as UTF-8, a descriptor as serialized.
export const getSignableObjectBuffer = (signableObject: DataDescriptor | string): Buffer =>
  typeof signableObject === 'string'
    ? Buffer.from(signableObject, 'utf8')
    : signableObject.toBuffer();

// The signable objects, then the statements, one signature each, like Verus Mobile.
export const getDataPacketObjects = (details: DataPacketRequestDetails): Buffer[] =>
  [...details.signableObjects, ...(details.statements ?? [])].map(getSignableObjectBuffer);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default (api: any) => {
  api.native.verusid.generic.sign_data_packet = async (
    chainTicker: string,
    details: DataPacketRequestDetails,
    objectIndex: number,
    address: string
  ): Promise<unknown> => {
    assertIndex(objectIndex, 'data packet item');
    const bytes = getDataPacketObjects(details)[objectIndex];
    if (bytes == null) throw new Error('Data packet item not found at specified index');

    // The item may be private, so it stays out of Desktop's log.
    const result = await api.native.sign_data(
      chainTicker,
      {address, messagehex: bytes.toString('hex')},
      {redactLogs: true}
    );
    return result.signaturedata;
  };

  api.setPost(
    '/native/verusid/generic/sign_data_packet',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (req: any, res: any) => {
      const {chainTicker, request, detailIndex, objectIndex, address} = req.body;
      let pendingDetail = null;

      try {
        assertConsentCallerOnRootSystem(req, chainTicker, 'data packet');
        const details = getDataPacketDetails(parseGenericRequestHex(request), detailIndex);
        assertIndex(objectIndex, 'data packet item');
        // The consent window may only sign each item of a packet of its focused request, once.
        pendingDetail = api.loginConsentUi.beginCallerDetail(
          req,
          'data-packet',
          {packet: details, objectIndex},
          address
        );
        const result = await api.native.verusid.generic.sign_data_packet(
          chainTicker,
          details,
          objectIndex,
          address
        );

        pendingDetail?.consume(result);
        res.send(JSON.stringify({msg: 'success', result}));
      } catch (e) {
        pendingDetail?.release();
        res.send(
          JSON.stringify({
            msg: 'error',
            result: e instanceof Error ? e.message : String(e),
          })
        );
      }
    },
    true
  );

  return api;
};
