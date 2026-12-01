const server = require("verus_bridgekeeper");
const confFile = require("verus_bridgekeeper/confFile");
const { ROOT_SYSTEM_NAME } = require("../../utils/constants/dev_options");
const { normalizeRpcPort } = require("../../utils/rpcPort");

function requireBridgekeeperChain(chainTicker) {
  if (chainTicker !== ROOT_SYSTEM_NAME) {
    throw new Error(`Bridgekeeper is only supported on ${ROOT_SYSTEM_NAME}`);
  }
}

function respond(operation, successMessage = "success") {
  return async ({ body }, res) => {
    try {
      const result = await operation(body);
      res.send(JSON.stringify({ msg: successMessage, result }));
    } catch (error) {
      res.send(JSON.stringify({ msg: "error", result: error.message }));
    }
  };
}

module.exports = (api) => {
  api.native.start_bridgekeeper = async (chainTicker) => {
    requireBridgekeeperChain(chainTicker);
    const settings = confFile.loadConfFile(chainTicker);
    if (!settings.ethnode || !settings.delegatorcontractaddress) {
      throw new Error("Please complete the Bridge setup using the gear icon");
    }
    if (!settings.rpcuser?.trim() || !settings.rpcpassword?.trim()) {
      throw new Error("Set both rpcuser and rpcpassword in the Bridgekeeper configuration");
    }
    const rpcport = normalizeRpcPort(settings.rpcport);
    if (rpcport == null) {
      throw new Error("Bridgekeeper rpcport must be a TCP port between 1 and 65535");
    }

    // verusd reads its bridge RPC destination from this same file.
    if (settings.rpchost !== "127.0.0.1") {
      confFile.set_conf_values(chainTicker, { rpchost: "127.0.0.1" });
      api.log("Set the vETH RPC host to 127.0.0.1. Restart the native daemon if it cached the previous host.", "bridgekeeper");
    }

    return server.start({
      embedded: true,
      ticker: chainTicker,
      debug: false,
      debugsubmit: false,
      debugnotarization: false,
      noimports: false,
      checkhash: false,
      runtimeSettings: { ...settings, rpcport, rpchost: "127.0.0.1", rpcallowip: "127.0.0.1" },
    });
  };

  api.native.stop_bridgekeeper = async (chainTicker) => {
    requireBridgekeeperChain(chainTicker);
    return server.stop();
  };

  api.native.bridgekeeper_status = async (chainTicker) => {
    requireBridgekeeperChain(chainTicker);
    return server.status();
  };

  api.native.bridgekeeper_setconf = async (chainTicker, key, infuraLink, ethContract) => {
    requireBridgekeeperChain(chainTicker);
    if (ethContract == null) {
      const veth = await api.native.get_currency(chainTicker, "VETH");
      ethContract = veth.nativecurrencyid.address;
    }

    const result = server.set_conf(key, infuraLink, ethContract, chainTicker);
    if (result instanceof Error) throw result;
    return result;
  };

  api.native.bridgekeeper_getconf = async (chainTicker) => {
    requireBridgekeeperChain(chainTicker);
    const settings = confFile.loadConfFile(chainTicker);
    return { ethnode: typeof settings.ethnode === "string" ? settings.ethnode : "" };
  };

  api.setPost("/native/start_bridgekeeper", respond(({ chainTicker }) =>
    api.native.start_bridgekeeper(chainTicker)));
  api.setPost("/native/stop_bridgekeeper", respond(({ chainTicker }) =>
    api.native.stop_bridgekeeper(chainTicker), "BridgeKeeper Stopped"));
  api.setPost("/native/bridgekeeper_status", respond(({ chainTicker }) =>
    api.native.bridgekeeper_status(chainTicker)));
  api.setPost("/native/bridgekeeper_setconf", respond(({ chainTicker, key, infuraLink, ethContract }) =>
    api.native.bridgekeeper_setconf(chainTicker, key, infuraLink, ethContract)), true);
  api.setPost("/native/bridgekeeper_getconf", respond(({ chainTicker }) =>
    api.native.bridgekeeper_getconf(chainTicker)), true);

  return api;
};
