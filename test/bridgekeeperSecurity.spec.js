const assert = require("assert");
const { describe, it } = require("node:test");
const http = require("http");
const { ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

describe("Bridgekeeper network boundary", () => {
  it("returns only the public ethnode setting through the Desktop API", async () => {
    const confFile = require("verus_bridgekeeper/confFile");
    const originalLoadConfFile = confFile.loadConfFile;
    let getConfRoute;
    let forceEncryption;

    try {
      confFile.loadConfFile = () => ({
        ethnode: "https://ethereum.example.invalid/project-id",
        privatekey: "bridgekeeper-private-key",
        rpcuser: "rpc-user",
        rpcpassword: "rpc-password",
        ethcontract: "0x1234",
      });

      const api = {
        native: {},
        setPost(route, handler, encrypted) {
          if (route === "/native/bridgekeeper_getconf") {
            getConfRoute = handler;
            forceEncryption = encrypted;
          }
        },
      };
      require("../routes/api/native/verusbridge/verusbridge")(api);

      assert.deepStrictEqual(await api.native.bridgekeeper_getconf(ROOT_SYSTEM_NAME), {
        ethnode: "https://ethereum.example.invalid/project-id",
      });
      assert.strictEqual(forceEncryption, true);

      let response;
      await getConfRoute(
        { body: { chainTicker: ROOT_SYSTEM_NAME } },
        { send(value) { response = JSON.parse(value); } },
        () => {}
      );
      assert.deepStrictEqual(response, {
        msg: "success",
        result: { ethnode: "https://ethereum.example.invalid/project-id" },
      });
      assert.deepStrictEqual(Object.keys(response.result), ["ethnode"]);
      assert.doesNotMatch(JSON.stringify(response), /private-key|rpc-user|rpc-password|ethcontract/);
    } finally {
      confFile.loadConfFile = originalLoadConfFile;
    }
  });

  function loadKeeper(t) {
    const bridgekeeperPath = require.resolve("verus_bridgekeeper");
    const previousModule = require.cache[bridgekeeperPath];
    const interactor = require("verus_bridgekeeper/ethInteractor");
    const previousDetails = interactor.InteractorConfig;
    interactor.InteractorConfig = {
      _userpass: "rpc-user:rpc-password", _rpchost: "0.0.0.0", _rpcallowip: "127.0.0.1",
    };
    t.mock.method(interactor, "init", async () => 0);
    t.mock.method(interactor, "end", async () => {});
    t.mock.method(interactor, "web3status", async () => true);

    const createServer = http.createServer;
    let listener;
    t.mock.method(http, "createServer", (handleRequest) => {
      listener = createServer(handleRequest);
      const listen = listener.listen;
      t.mock.method(listener, "listen", function (port, host, callback) {
        assert.equal(host, "127.0.0.1");
        return listen.call(this, port, host, callback);
      });
      return listener;
    });
    delete require.cache[bridgekeeperPath];
    const bridgekeeper = require(bridgekeeperPath);
    t.after(async () => {
      await bridgekeeper.stop();
      interactor.InteractorConfig = previousDetails;
      if (previousModule) require.cache[bridgekeeperPath] = previousModule;
      else delete require.cache[bridgekeeperPath];
    });

    const authorization = `Basic ${Buffer.from(interactor.InteractorConfig._userpass).toString("base64")}`;
    return { interactor, bridgekeeper, listener, authorization, createServer };
  }

  const config = { ticker: ROOT_SYSTEM_NAME, embedded: true };

  it("binds the TCP listener to IPv4 loopback and stops only the keeper over RPC", async (t) => {
    const { interactor, bridgekeeper, listener, authorization } = loadKeeper(t);
    t.mock.method(interactor, "stop", () => { throw new Error("Standalone stop called"); });
    assert.deepEqual(await Promise.all([bridgekeeper.start(config), bridgekeeper.start(config)]), [true, true]);
    assert.equal(interactor.init.mock.callCount(), 1);
    const { address, port } = listener.address();
    assert.equal(address, "127.0.0.1");
    assert.equal((await bridgekeeper.status()).serverrunning, 1);

    // Check peer filtering without sending a request from another interface.
    const handler = listener.listeners("request")[0];
    const response = {
      writeHead(status) { this.status = status; },
      end(body) { this.body = body; },
    };
    handler({
      headers: {
        authorization,
        "x-forwarded-for": "127.0.0.1",
      },
      socket: { remoteAddress: "192.0.2.10" },
      method: "GET",
    }, response);
    assert.equal(response.status, 401);

    const stopped = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { authorization },
      body: JSON.stringify({ method: "stop", params: [] }),
    });
    assert.equal(stopped.status, 200);
    assert.deepEqual(await stopped.json(), { result: "Bridgekeeper server stopping" });
    assert.equal((await bridgekeeper.status()).serverrunning, 0);
    assert.equal(await bridgekeeper.stop(), true);
    assert.equal(interactor.end.mock.callCount(), 1);
    assert.equal(interactor.stop.mock.callCount(), 0);
  });

  it("releases the provider and allows a retry after a failed bind", async (t) => {
    const { interactor, bridgekeeper, createServer } = loadKeeper(t);
    const occupied = createServer();
    try {
      await new Promise((resolve, reject) => {
        occupied.once("error", reject);
        occupied.listen(0, "127.0.0.1", resolve);
      });
      interactor.init.mock.mockImplementation(async () => occupied.address().port);
      await assert.rejects(bridgekeeper.start(config), { code: "EADDRINUSE" });
      assert.equal(interactor.end.mock.callCount(), 1);
    } finally {
      await new Promise(resolve => occupied.close(resolve));
    }
    interactor.init.mock.mockImplementation(async () => 0);
    assert.equal(await bridgekeeper.start(config), true);
    assert.equal(await bridgekeeper.stop(), true);
    assert.equal(interactor.end.mock.callCount(), 2);
  });

  it("discards a pending provider check when the keeper restarts", async (t) => {
    const { interactor, bridgekeeper, authorization, listener } = loadKeeper(t);
    const entered = Promise.withResolvers();
    const online = Promise.withResolvers();
    t.mock.method(interactor, "checkProvider", () => {
      entered.resolve();
      return online.promise;
    });
    const readInfo = t.mock.method(interactor, "getInfo", async () => ({ result: {} }));

    await bridgekeeper.start(config);
    const cancelled = new AbortController();
    const request = fetch(`http://127.0.0.1:${listener.address().port}/`, {
      method: "POST",
      headers: { authorization },
      body: JSON.stringify({ method: "getinfo", params: [] }),
      signal: cancelled.signal,
    });
    await entered.promise;
    cancelled.abort();
    await assert.rejects(request, { name: "AbortError" });
    await bridgekeeper.stop();
    await bridgekeeper.start(config);
    online.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(readInfo.mock.callCount(), 0);
  });
});
