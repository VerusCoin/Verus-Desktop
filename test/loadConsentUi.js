const {GENERIC_REQUEST_DEEPLINK_VDXF_KEY} = require("verus-typescript-primitives");

module.exports = (api, dependencies) => {
  if (!("currentUser" in api)) api.currentUser = "test-user";
  require("../routes/api/plugin/builtin/loginconsentui")(api, dependencies);
  require("../routes/api/plugin/builtin/genericrequestui")(api, dependencies);
  api.openDeeplink = (deeplink, originInfo) =>
    (deeplink?.id === GENERIC_REQUEST_DEEPLINK_VDXF_KEY.vdxfid
      ? api.genericRequestUi
      : api.loginConsentUi
    ).deeplink(deeplink, originInfo);
  return api;
};
