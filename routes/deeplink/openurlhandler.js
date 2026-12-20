const { dialog } = require('electron')
const { ROOT_SYSTEM_NAME } = require('../api/utils/constants/dev_options')

const RETRY_MS = 5000
const MAX_WAIT_MS = 30 * 60 * 1000

function showLinkError(e) {
  setTimeout(() => {
    // This avoids crashing 20 seconds after the error box has been left open.
    dialog.showErrorBox(
      "Something went wrong?",
      `Error: "${e instanceof Error ? e.message : String(e)}".`
    );
  }, 0);
}

function openurlhandler(event, urlstring, apihandler) {
  try {
    const result = apihandler(urlstring);

    if (result != null && typeof result.catch === "function") {
      result.catch((e) => {
        if (e == null || e.fromRequestWindow !== true) showLinkError(e);
      });
    }

    return result;
  } catch (e) {
    showLinkError(e);
  }
}

function openWhenSignedIn(api, { retryMs = RETRY_MS, maxWaitMs = MAX_WAIT_MS } = {}) {
  let pending = null
  let since = 0
  let waiting = false

  const walletReady = async () => {
    if (api.currentUser == null) return false

    try {
      await api.native.callDaemon(ROOT_SYSTEM_NAME, 'getinfo', [])
      return true
    } catch {
      return false
    }
  }

  const check = async () => {
    if (await walletReady()) {
      const url = pending
      pending = null
      waiting = false
      openurlhandler(null, url, api.dlhandler)
      return
    }

    if (Date.now() - since > maxWaitMs) {
      api.log('dropped a wallet link because no profile signed in in time', 'deeplink')
      pending = null
      waiting = false
      return
    }

    setTimeout(check, retryMs)
  }

  return (url) => {
    pending = url
    since = Date.now()
    if (waiting) return

    waiting = true
    check()
  }
}

module.exports = openurlhandler
module.exports.openWhenSignedIn = openWhenSignedIn