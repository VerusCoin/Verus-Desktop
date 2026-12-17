const { dialog } = require('electron')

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

module.exports = openurlhandler