'use strict';

const assert = require('node:assert/strict');
const {describe, it} = require('node:test');
const BN = require('bn.js');
const prim = require('verus-typescript-primitives');
const real = require('verusid-ts-client');
const {VerusdRpcInterface} = require('verusd-rpc-ts-client');
const {ROOT_SYSTEM_ID} = require('../routes/api/utils/constants/dev_options');
const {
  CompactIAddressObject,
  GenericRequest,
  AuthenticationRequestDetails,
  AuthenticationRequestOrdinalVDXFObject,
  AppAuthorizationRequestDetails,
  AppAuthorizationRequestOrdinalVDXFObject,
  VerifiableSignatureData,
  AuthorizationCredential,
  Credential,
  IDENTITY_CREDENTIAL,
  DATA_TYPE_OBJECT_CREDENTIAL,
} = prim;

const req = m => require(`../${m}`);

const addr = byte => prim.toBase58Check(Buffer.alloc(20, byte), 60);
const iaddr = byte => prim.toBase58Check(Buffer.alloc(20, byte), 102);
const W = addr(1),
  W2 = addr(2),
  K = addr(3),
  K2 = addr(4),
  KA = addr(5),
  X = addr(6);
const USER = iaddr(11),
  S = iaddr(12),
  SELF = iaddr(13),
  FUNDED = iaddr(14),
  FOREIGN = iaddr(15),
  TWOSIG = iaddr(16);
const APP = iaddr(21),
  DELEGATE = iaddr(22),
  DELEGATE2 = iaddr(23),
  BUCKET = iaddr(31);
const names = {
  [USER]: 'alice',
  [S]: 'namesbond',
  [SELF]: 'selfauthority',
  [FUNDED]: 'funded',
  [FOREIGN]: 'foreignkey',
  [TWOSIG]: 'twosig',
  [APP]: 'app',
  [DELEGATE]: 'd1',
  [DELEGATE2]: 'd2',
};

let txCounter = 1;
const nextTxid = () => (txCounter++).toString(16).padStart(64, '0');
const id = (address, {keys, min = 1, revoker = address, recoverer = revoker, z}) => ({
  fullyqualifiedname: names[address] + '.VRSCTEST@',
  identity: {
    version: 3,
    flags: 0,
    primaryaddresses: keys,
    minimumsignatures: min,
    name: names[address],
    identityaddress: address,
    parent: ROOT_SYSTEM_ID,
    systemid: ROOT_SYSTEM_ID,
    contentmap: {},
    contentmultimap: {},
    revocationauthority: revoker,
    recoveryauthority: recoverer,
    timelock: 0,
    ...(z ? {privateaddress: z} : {}),
  },
  status: 'active',
  canspendfor: true,
  cansignfor: true,
  blockheight: 100,
  txid: nextTxid(),
  vout: 0,
});
const chain = {
  [USER]: id(USER, {keys: [W], z: 'zs1alice'}),
  [S]: id(S, {keys: [W2], revoker: USER}),
  [SELF]: id(SELF, {keys: [W2]}),
  [FUNDED]: id(FUNDED, {keys: [W2], revoker: USER}),
  [FOREIGN]: id(FOREIGN, {keys: [W2, X], revoker: USER}),
  [TWOSIG]: id(TWOSIG, {keys: [W2, W], min: 2, revoker: USER}),
  [APP]: id(APP, {keys: [KA]}),
  [DELEGATE]: id(DELEGATE, {keys: [K]}),
  [DELEGATE2]: id(DELEGATE2, {keys: [K2]}),
};
const mempool = {};
const mine = new Set([W, W2]);
const bucket = [];
let mempoolBucket = null;
const sent = [];
let prepared = null;

const stub = (request, exports) => {
  const resolved = require.resolve(request);
  require.cache[resolved] = {id: resolved, filename: resolved, loaded: true, exports};
};
const content = entries => ({identity: {contentmultimap: {[BUCKET]: entries.map(e => e.hex)}}});
stub('verusid-ts-client', {
  ...real,
  VerusIdInterface: class extends real.VerusIdInterface {
    constructor(...args) {
      super(...args);
      this.getSignatureInfo = async () => ({height: 100});
      this.verifyGenericRequest = async () => true;
    }
  },
  assertAppDelegatorProfileSupportedV1: async () => ({...chain[APP], systemID: ROOT_SYSTEM_ID}),
  verifyAppDelegatorState: () => true,
  inspectAuthorizationSigners: () => ({valid: true}),
  loadCurrentIdentityContent: async () => ({revision: content(bucket)}),
  resolveAppAuthorizationIdentities: async (source, credential) => {
    const delegateID = [DELEGATE, DELEGATE2].find(d => chain[d].txid === credential.data.delegateRevision.txid);
    if (!delegateID) throw new Error('unknown delegate revision');
    return {
      appID: APP,
      delegateID,
      delegate: {...chain[delegateID], systemID: ROOT_SYSTEM_ID},
      delegator: {...chain[APP], systemID: ROOT_SYSTEM_ID},
    };
  },
});
stub('../routes/api/utils/credentials/credentialBucket', {
  credentialBucketOf: async () => ({outerKey: BUCKET, extendedViewingKey: 'zxviews', address: 'zs1bucket'}),
});
const sealed = req('routes/api/utils/credentials/sealedCredentials');
stub('../routes/api/utils/credentials/sealedCredentials', {
  ...sealed,
  storedBytesOf: entry => Buffer.from(entry, 'hex'),
  decryptAuthorizationCredentialValue: async (api, coin, storedValue) =>
    [...bucket, ...(mempoolBucket || [])].find(e => e.hex === storedValue.toString('hex')).credentials,
});

let balances = {[FUNDED]: {[ROOT_SYSTEM_ID]: 1.5}};
const api = {
  native: {
    verusid: {generic: {}, identity: {}},
    getRpcInterface: () =>
      new VerusdRpcInterface(ROOT_SYSTEM_ID, '', undefined, async r => {
        if (r.method !== 'getidentity')
          return {id: r.id, result: null, error: {code: -1, message: 'unexpected ' + r.method}};
        const found = chain[r.params[0]];
        return found
          ? {id: r.id, result: found, error: null}
          : {id: r.id, result: null, error: {code: -5, message: 'Identity not found'}};
      }),
    validate_address: async (coin, key) => ({ismine: mine.has(key)}),
    get_identity: async (coin, identityID) => chain[identityID],
    get_identity_content: async () => content(mempoolBucket ? [...bucket, ...mempoolBucket] : bucket),
    callDaemon: async (coin, method, params) => {
      if (method === 'getidentity') return mempool[params[0]] || chain[params[0]];
      if (method === 'listidentities') return [USER, S, SELF, FUNDED, FOREIGN, TWOSIG].map(a => chain[a]);
      if (method === 'getcurrencybalance') return balances[params[0]] || {};
      if (method === 'decoderawtransaction') return {vout: []};
      return null;
    },
    update_identity: async (coin, json, returnTx) => {
      if (returnTx) return '00';
      sent.push(json);
      const target = Object.keys(chain).find(a => names[a] + '@' === json.name);
      if (json.primaryaddresses)
        mempool[target] = {
          ...chain[target],
          identity: {...chain[target].identity, primaryaddresses: json.primaryaddresses},
          txid: nextTxid(),
          blockheight: 0,
        };
      if (json.__records) mempoolBucket = [...(mempoolBucket || []), ...json.__records];
      return nextTxid();
    },
  },
  genericRequestUi: {},
  setPost() {},
};
api.native.verusid.identity.prepare_identity_update_request = async (coin, detail, approvalRecords) => {
  const json = detail.toCLIJson();
  const records = json.contentmultimap[IDENTITY_CREDENTIAL.vdxfid].map((entry, index) => {
    const credential = Credential.fromJson(entry[DATA_TYPE_OBJECT_CREDENTIAL.vdxfid]);
    return {hex: Buffer.from(`${txCounter}-${index}-${Date.now()}`).toString('hex'), credentials: [credential]};
  });
  prepared = {approvalRecords, count: records.length};
  return {name: json.name + '@', parent: json.parent, __records: records};
};
const confirm = () => {
  for (const [a, rev] of Object.entries(mempool)) {
    chain[a] = {...rev, blockheight: 101};
    delete mempool[a];
  }
  if (mempoolBucket) {
    bucket.push(...mempoolBucket);
    mempoolBucket = null;
  }
};

const checks = req('routes/api/utils/appAuthorization').appAuthorizationChecks(api);
req('routes/api/native/verusid/generic/AppAuthorization/appAuthorization').default(api);
const {storageApproval} = req('routes/api/native/verusid/generic/AppAuthorization/storageApproval');
const storage = storageApproval(api);
const answers = req('routes/api/utils/genericResponseAnswers');
const generic = api.native.verusid.generic;

const signature = delegate =>
  new VerifiableSignatureData({
    version: VerifiableSignatureData.DEFAULT_VERSION,
    systemID: CompactIAddressObject.fromAddress(ROOT_SYSTEM_ID),
    identityID: CompactIAddressObject.fromAddress(delegate),
    signatureAsVch: Buffer.alloc(65, 1),
  });
const requestOf = (delegate, details) => {
  const request = new GenericRequest({
    details,
    appOrDelegatorID: CompactIAddressObject.fromAddress(APP),
    signature: signature(delegate),
  });
  request.setIsTestnet();
  return request;
};
const signIn = flags =>
  new AuthenticationRequestOrdinalVDXFObject({
    data: new AuthenticationRequestDetails({
      requestID: CompactIAddressObject.fromAddress(APP),
      expiryTime: new BN(Math.floor(Date.now() / 1000) + 300),
      ...(flags ? {flags} : {}),
    }),
  });
const handshake = (delegate, shared = true) =>
  requestOf(delegate, [
    signIn(),
    new AppAuthorizationRequestOrdinalVDXFObject({
      data: new AppAuthorizationRequestDetails(
        shared ? {flags: AppAuthorizationRequestDetails.FLAG_REQUIRES_SHARED_STORAGE} : {}
      ),
    }),
  ]);

const CHAIN = 'VRSCTEST';
const FEE_SET_BY_DAEMON = 'Set by the daemon when sent';
const STORAGE_CHANGED = /The authorized storage identities changed\. Reopen the sign-in request\./;
const reply = ids =>
  new prim.AppAuthorizationResponseOrdinalVDXFObject({
    data: new prim.AppAuthorizationResponseDetails({
      outcome: 0,
      ...(ids.length ? {storageIDs: ids.map(i => ({storageID: CompactIAddressObject.fromAddress(i)}))} : {}),
    }),
  });

describe('approving an app with shared storage', function () {
  const shared = handshake(DELEGATE);
  const plain = handshake(DELEGATE, false);
  const second = handshake(DELEGATE2);
  let preview;

  it('does not count an approval without storage for a request that requires storage', async function () {
    const plainGrant = new AuthorizationCredential({
      version: AuthorizationCredential.VERSION_CURRENT,
      flags: AuthorizationCredential.FLAGS_NONE,
      grantID: 'aa'.repeat(32),
      delegateRevision: {txid: chain[DELEGATE].txid, vout: 0},
      delegatorRevision: {txid: chain[APP].txid, vout: 0},
    });
    bucket.push({hex: '01', credentials: [plainGrant.toCredential()]});

    assert.notEqual(await checks.currentApproval(CHAIN, plain, USER), null);
    assert.equal(await checks.currentApproval(CHAIN, shared, USER), undefined);
  });

  it("lists the wallet's identities with what stops each from being storage", async function () {
    const list = await storage.candidatesOf(CHAIN, shared, USER);
    const problemOf = identityID => list.candidates.find(c => c.identityID === identityID).problem;

    assert.deepStrictEqual(list.candidates.map(c => c.identityID).sort(), [S, SELF, FUNDED, FOREIGN, TWOSIG].sort());
    assert.equal(list.candidates.find(c => c.identityID === S).name, 'namesbond.VRSCTEST@');
    assert.equal(problemOf(S), null);
    assert.match(
      problemOf(SELF),
      /revocation and recovery authorities must be other identities this wallet fully controls/
    );
    assert.match(problemOf(FUNDED), /^Choose an empty storage identity\. \S+ has funds\.$/);
    assert.match(problemOf(FOREIGN), /unrecognized signing key/);
    assert.match(problemOf(TWOSIG), /independent wallet key and single-signature control/);
    assert.deepStrictEqual(list.selected, []);
    assert.equal(list.locked, false);
  });

  it('refuses a storage list for a request that does not ask for storage', async function () {
    await assert.rejects(storage.candidatesOf(CHAIN, plain, USER));
  });

  it('previews one storage update once storage is chosen', async function () {
    assert.deepStrictEqual(await generic.preview_app_authorization(CHAIN, shared, USER), {approved: false});

    preview = await generic.preview_app_authorization(CHAIN, shared, USER, [S]);
    assert.deepStrictEqual(preview, {
      approved: false,
      storageUpdates: 1,
      fees: null,
      label: FEE_SET_BY_DAEMON,
    });
  });

  it('sends nothing for missing or unusable storage, or another fee', async function () {
    const approve = (fee, storageIDs) => generic.approve_app_authorization(CHAIN, shared, USER, fee, storageIDs);

    await assert.rejects(approve(preview.label, []), /requires at least one shared storage identity/);
    await assert.rejects(
      approve(preview.label, [SELF]),
      /authorities must be other identities this wallet fully controls/
    );
    await assert.rejects(
      approve(preview.label, [USER]),
      /must be distinct from the independent user and recovery authorities/
    );
    await assert.rejects(approve(preview.label, [FUNDED]), /has funds/);
    await assert.rejects(approve(preview.label, [FOREIGN]), /unrecognized signing key/);
    await assert.rejects(approve(preview.label, [TWOSIG]), /single-signature control/);
    await assert.rejects(approve(preview.label, [S, S]));
    await assert.rejects(approve('0.1 VRSCTEST', [S]), /The network fee changed\. Review the update again\./);
    await assert.rejects(approve(undefined, [S]), /The network fee changed/);
    assert.deepStrictEqual(sent, []);
  });

  it('leaves storage out of a request that does not ask for it', async function () {
    assert.deepStrictEqual(await generic.preview_app_authorization(CHAIN, plain, USER, [S]), {
      approved: true,
    });
    assert.deepStrictEqual(sent, []);
  });

  it('adds the app key to the storage, then writes the approval with its storage record', async function () {
    const approved = await generic.approve_app_authorization(CHAIN, shared, USER, preview.label, [S]);

    assert.deepStrictEqual(approved.storageIDs, [S]);
    assert.equal(typeof approved.txid, 'string');
    assert.match(approved.grantID, /^[0-9a-f]{64}$/);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].name, 'namesbond@');
    assert.deepStrictEqual(sent[0].primaryaddresses, [W2, K]);
    assert.deepStrictEqual(Object.keys(sent[0]), ['name', 'parent', 'primaryaddresses', 'identityaddress']);
    assert.equal(sent[1].name, 'alice@');
    assert.equal(sent[1].__records.length, 2);
    assert.deepStrictEqual(prepared, {approvalRecords: true, count: 2});
  });

  it('waits for the next block before it counts or repeats the approval', async function () {
    assert.equal(await checks.currentApproval(CHAIN, shared, USER), undefined);
    await assert.rejects(
      generic.preview_app_authorization(CHAIN, shared, USER, [S]),
      /This approval is waiting for confirmation\. Try again after the next block\./
    );
    assert.equal(sent.length, 2);
  });

  it('counts the confirmed approval with its storage and never writes it twice', async function () {
    confirm();
    const grant = await checks.currentApproval(CHAIN, shared, USER);

    assert.deepStrictEqual(
      grant.storageIdentities.map(s => s.identityID),
      [S]
    );
    assert.deepStrictEqual(await generic.preview_app_authorization(CHAIN, shared, USER), {approved: true});

    const again = await generic.approve_app_authorization(CHAIN, shared, USER, null, []);
    assert.equal(again.txid, null);
    assert.deepStrictEqual(again.storageIDs, [S]);
    assert.equal(sent.length, 2);
  });

  it('releases a reply only with exactly the approved storage', async function () {
    const named = ids => answers.storageIdentitiesIn(reply(ids));

    assert.deepStrictEqual(named([S]), [{identityID: S, systemID: ROOT_SYSTEM_ID}]);
    await assert.doesNotReject(checks.assertStorageAnswer(CHAIN, shared, USER, named([S])));
    await assert.rejects(checks.assertStorageAnswer(CHAIN, shared, USER, named([FUNDED])), STORAGE_CHANGED);
    await assert.rejects(checks.assertStorageAnswer(CHAIN, shared, USER, named([S, FUNDED])), STORAGE_CHANGED);
    await assert.rejects(checks.assertStorageAnswer(CHAIN, shared, USER, named([])), STORAGE_CHANGED);
    await assert.rejects(checks.assertStorageAnswer(CHAIN, shared, USER, undefined), STORAGE_CHANGED);
  });

  it('answers a storage sign-in from the approval that has storage', async function () {
    const storageSignIn = requestOf(DELEGATE, [signIn(AuthenticationRequestDetails.FLAG_RETURN_STORAGE_IDENTITIES)]);

    assert.deepStrictEqual(await checks.storageIdentitiesOf(CHAIN, storageSignIn, USER), [
      {identityID: S, systemID: ROOT_SYSTEM_ID},
    ]);
  });

  it('keeps a second instance of the app on the same storage and adds its key', async function () {
    const list = await storage.candidatesOf(CHAIN, second, USER);

    assert.equal(list.locked, true);
    assert.deepStrictEqual(list.selected, [S]);
    assert.equal(list.candidates.find(c => c.identityID === S).problem, null);
    await assert.rejects(
      generic.preview_app_authorization(CHAIN, second, USER, [FUNDED]),
      /already uses shared storage with this identity\. Keep the existing storage selection/
    );

    const secondPreview = await generic.preview_app_authorization(CHAIN, second, USER, [S]);
    const before = sent.length;
    await generic.approve_app_authorization(CHAIN, second, USER, secondPreview.label, [S]);

    assert.equal(sent.length - before, 2);
    assert.deepStrictEqual(sent[before].primaryaddresses, [W2, K, K2]);
    assert.equal(sent[before + 1].__records.length, 2);
  });

  it('writes only the records when the storage update is already waiting', async function () {
    for (const key of Object.keys(mempool)) delete mempool[key];
    mempoolBucket = null;
    mempool[S] = {
      ...chain[S],
      identity: {...chain[S].identity, primaryaddresses: [W2, K, K2]},
      blockheight: 0,
    };
    const secondPreview = await generic.preview_app_authorization(CHAIN, second, USER, [S]);
    const before = sent.length;
    await generic.approve_app_authorization(CHAIN, second, USER, secondPreview.label, [S]);

    assert.equal(sent.length - before, 1);
    assert.equal(sent[before].name, 'alice@');
    assert.equal(sent[before].primaryaddresses, undefined);
  });
});
