const assert = require("node:assert/strict");
const { it } = require("node:test");
const server = require("verus_bridgekeeper");
const confFile = require("verus_bridgekeeper/confFile");
const registerBridgekeeper = require("../routes/api/native/verusbridge/verusbridge");
const { ROOT_SYSTEM_NAME } = require("../routes/api/utils/constants/dev_options");

function desktopApi() {
  const routes = new Map();
  const api = registerBridgekeeper({
    native: {},
    log() {},
    setPost(path, handler) { routes.set(path, handler); },
  });
  return {
    native: api.native,
    async request(route, params = {}) {
      let response;
      await routes.get(`/native/${route}`)(
        { body: { chainTicker: ROOT_SYSTEM_NAME, ...params } },
        { send: (value) => { response = JSON.parse(value); } }
      );
      return response;
    },
  };
}

const settings = Object.freeze({
  ethnode: "wss://ethereum.example.invalid",
  delegatorcontractaddress: "0x0000000000000000000000000000000000000001",
  rpcuser: "bridge",
  rpcpassword: "secret",
  rpcport: "8002",
  rpchost: "127.0.0.1",
  rpcallowip: "192.0.2.1",
  nowitnesssubmissions: "true",
  submitimportmaxgas: "5000000",
});

it("starts the keeper with the Desktop network, loopback and existing witness settings", async (t) => {
  const existing = { ...settings, rpchost: "0.0.0.0" };
  const read = t.mock.method(confFile, "loadConfFile", () => existing);
  const save = t.mock.method(confFile, "set_conf_values", () => {});
  const start = t.mock.method(server, "start", async () => true);
  assert.equal(await desktopApi().native.start_bridgekeeper(ROOT_SYSTEM_NAME), true);
  assert.deepEqual(read.mock.calls[0].arguments, [ROOT_SYSTEM_NAME]);
  assert.deepEqual(save.mock.calls[0].arguments, [ROOT_SYSTEM_NAME, { rpchost: "127.0.0.1" }]);
  assert.deepEqual(start.mock.calls[0].arguments, [{
    embedded: true,
    ticker: ROOT_SYSTEM_NAME,
    debug: false,
    debugsubmit: false,
    debugnotarization: false,
    noimports: false,
    checkhash: false,
    runtimeSettings: { ...settings, rpchost: "127.0.0.1", rpcallowip: "127.0.0.1", rpcport: 8002 },
  }]);
});

it("rejects incomplete credentials, non-TCP ports, and first-run configuration before startup", async (t) => {
  let config;
  t.mock.method(confFile, "loadConfFile", () => config);
  const start = t.mock.method(server, "start", async () => true);
  const { request } = desktopApi();
  for (const [invalid, message] of [
    [{ rpcuser: "" }, /rpcuser/],
    [{ rpcpassword: " " }, /rpcpassword/],
    [{ rpcport: "/tmp/keeper.sock" }, /rpcport/],
    [{ rpcport: "65536" }, /rpcport/],
    [{ delegatorcontractaddress: "" }, /complete the Bridge setup/],
  ]) {
    config = { ...settings, ...invalid };
    const response = await request("start_bridgekeeper");
    assert.equal(response.msg, "error");
    assert.match(response.result, message);
  }
  assert.equal(start.mock.callCount(), 0);
});

it("rejects other chains before any keeper, daemon, or configuration access", async (t) => {
  const calls = ["start", "stop", "status", "set_conf"].map((method) =>
    t.mock.method(server, method, () => true));
  calls.push(t.mock.method(confFile, "loadConfFile", () => settings));
  const { native, request } = desktopApi();
  native.get_currency = t.mock.fn();
  const wrongChain = ROOT_SYSTEM_NAME === "VRSC" ? "VRSCTEST" : "VRSC";
  for (const route of [
    "start_bridgekeeper", "stop_bridgekeeper", "bridgekeeper_status",
    "bridgekeeper_getconf", "bridgekeeper_setconf",
  ]) {
    const response = await request(route, { chainTicker: wrongChain });
    assert.equal(response.msg, "error");
    assert.match(response.result, new RegExp(ROOT_SYSTEM_NAME));
  }
  assert.equal(native.get_currency.mock.callCount(), 0);
  for (const method of calls) assert.equal(method.mock.callCount(), 0);
});

it("returns upstream and daemon failures to the caller, including configuration errors returned as values", async (t) => {
  t.mock.method(confFile, "loadConfFile", () => settings);
  t.mock.method(server, "start", async () => { throw new Error("Ethereum provider is not ready"); });
  t.mock.method(server, "status", async () => { throw new Error("Status unavailable"); });
  t.mock.method(server, "set_conf", () => new Error("No data set"));
  const { native, request } = desktopApi();
  native.get_currency = async () => { throw new Error("Daemon offline"); };
  for (const [route, params, reason] of [
    ["start_bridgekeeper", {}, "Ethereum provider is not ready"],
    ["bridgekeeper_status", {}, "Status unavailable"],
    ["bridgekeeper_setconf", {}, "Daemon offline"],
    ["bridgekeeper_setconf", { ethContract: "" }, "No data set"],
  ]) {
    assert.deepEqual(await request(route, params), { msg: "error", result: reason });
  }
});
