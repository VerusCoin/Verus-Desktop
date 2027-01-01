const version = require("../version.json");
const { IS_TESTNET } = require("./api/utils/constants/dev_options");

module.exports = {
  APP_NAME: IS_TESTNET ? "Verus Desktop Testnet" : "Verus Desktop",
  APP_MODE: "standard",
  APP_VERSION: version.version,
};
