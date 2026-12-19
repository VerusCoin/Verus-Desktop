"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");
const {
  AUTHORIZATION_SCOPES,
  createNativeAuthorizationService,
} = require("../routes/api/native/nativeAuthorization");

const interactiveWindow = (overrides = {}) => Object.assign(new EventEmitter(), {
  isDestroyed: () => false,
  isVisible: () => true,
  isFocused: () => true,
  webContents: { isDestroyed: () => false },
  ...overrides,
});

const authorizationRequest = (scope, overrides = {}) => ({
  scope,
  actionId: `/test/${scope}`,
  title: "Authorize Test Action",
  message: "A protected test action is ready.",
  detail: "Review this action before approving it.",
  confirmLabel: "Authorize Once",
  ...overrides,
});

const createService = (overrides = {}) => {
  const parentWindow = overrides.parentWindow || interactiveWindow();
  return createNativeAuthorizationService({
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getParentWindow: () => parentWindow,
    minPromptIntervalMs: 0,
    ...overrides,
  });
};

describe("central native authorization", function () {
  it("uses the packaged Verus logo for neutral native confirmations", function () {
    const root = path.resolve(__dirname, "..");
    const mainSource = fs.readFileSync(path.join(root, "main.js"), "utf8");
    const iconPath = path.join(root, "assets", "icons", "vrsc_256x256x32.png");

    assert.strictEqual(fs.existsSync(iconPath), true);
    assert.match(
      mainSource,
      /authorizationIcon:\s*path\.join\([\s\S]{0,160}"vrsc_256x256x32\.png"/
    );
  });

  it("defaults irreversible-action authorization on and skips it only for literal false", async function () {
    const parentWindow = interactiveWindow();
    const authorizationIcon = "/trusted/verus-logo.png";
    const dialogs = [];
    const defaultOn = createNativeAuthorizationService({
      dialog: {
        showMessageBox: async (parent, options) => {
          dialogs.push({ parent, options });
          return { response: 1 };
        },
      },
      getParentWindow: () => parentWindow,
      authorizationIcon,
      minPromptIntervalMs: 0,
      createOperationId: () => "default-on-operation",
    });

    assert.deepStrictEqual(
      await defaultOn.authorize(
        authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION)
      ),
      { status: "approved", operationId: "default-on-operation" }
    );
    assert.strictEqual(dialogs.length, 1);
    assert.strictEqual(dialogs[0].parent, parentWindow);
    assert.strictEqual(dialogs[0].options.type, "none");
    assert.strictEqual(dialogs[0].options.icon, authorizationIcon);
    assert.deepStrictEqual(dialogs[0].options.buttons, ["Cancel", "Authorize Once"]);
    assert.strictEqual(dialogs[0].options.defaultId, 0);
    assert.strictEqual(dialogs[0].options.cancelId, 0);
    assert.strictEqual(dialogs[0].options.noLink, true);

    let disabledDialogCount = 0;
    const disabled = createService({
      dialog: {
        showMessageBox: async () => {
          disabledDialogCount += 1;
          return { response: 1 };
        },
      },
      isIrreversibleAuthorizationEnabled: () => false,
    });

    assert.deepStrictEqual(
      await disabled.authorize(
        authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION)
      ),
      { status: "not-required" }
    );
    assert.strictEqual(disabledDialogCount, 0);

    const undefinedSetting = createService({
      isIrreversibleAuthorizationEnabled: () => undefined,
      createOperationId: () => "undefined-setting-operation",
    });
    assert.deepStrictEqual(
      await undefinedSetting.authorize(
        authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION)
      ),
      { status: "approved", operationId: "undefined-setting-operation" }
    );
  });

  it("keeps every non-configurable security scope protected when irreversible prompts are off", async function () {
    const scopes = Object.values(AUTHORIZATION_SCOPES).filter(
      (scope) => scope !== AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION
    );
    const promptedScopes = [];
    let focused = true;
    const service = createService({
      parentWindow: interactiveWindow({ isFocused: () => focused }),
      dialog: {
        showMessageBox: async (parent, options) => {
          promptedScopes.push(options.detail);
          focused = false;
          return { response: 0 };
        },
      },
      isIrreversibleAuthorizationEnabled: () => false,
    });

    for (const scope of scopes) {
      focused = true;
      const outcome = await service.authorize(
        authorizationRequest(scope, { detail: `scope:${scope}` })
      );
      assert.deepStrictEqual(outcome, { status: "cancelled" }, scope);
    }

    assert.deepStrictEqual(
      promptedScopes,
      scopes.map((scope) => `scope:${scope}`)
    );
  });

  it("requires a live, visible, focused trusted parent before showing a prompt", async function () {
    const unavailableWindows = [
      null,
      interactiveWindow({ isDestroyed: () => true }),
      interactiveWindow({ webContents: { isDestroyed: () => true } }),
      interactiveWindow({ isVisible: () => false }),
      interactiveWindow({ isFocused: () => false }),
    ];

    for (const parentWindow of unavailableWindows) {
      let promptCount = 0;
      const service = createNativeAuthorizationService({
        dialog: {
          showMessageBox: async () => {
            promptCount += 1;
            return { response: 1 };
          },
        },
        getParentWindow: () => parentWindow,
      });
      const outcome = await service.authorize(
        authorizationRequest(AUTHORIZATION_SCOPES.SENSITIVE_DATA)
      );
      assert.strictEqual(outcome.status, "error");
      assert.strictEqual(outcome.code, "WINDOW_UNAVAILABLE");
      assert.strictEqual(promptCount, 0);
    }

    const firstWindow = interactiveWindow();
    const secondWindow = interactiveWindow();
    let currentWindow = firstWindow;
    const changedParent = createService({
      getParentWindow: () => currentWindow,
      dialog: {
        showMessageBox: async () => {
          currentWindow = secondWindow;
          return { response: 1 };
        },
      },
    });
    const changedOutcome = await changedParent.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.WALLET_AUTHORITY)
    );
    assert.strictEqual(changedOutcome.status, "error");
    assert.strictEqual(changedOutcome.code, "WINDOW_UNAVAILABLE");
  });

  it("passes the caller selector to a focused consent-plugin parent resolver", async function () {
    const mainWindow = interactiveWindow();
    const focusedConsentWindow = interactiveWindow();
    let consentWindow = null;
    let promptParent = null;
    const service = createNativeAuthorizationService({
      dialog: {
        showMessageBox: async (parent) => {
          promptParent = parent;
          return { response: 1 };
        },
      },
      getParentWindow(request) {
        if (!request.callerAppId || request.callerAppId === "VERUS_DESKTOP_MAIN") {
          return mainWindow;
        }
        if (request.callerAppId === "VERUS_LOGIN_CONSENT_UI") return consentWindow;
        return null;
      },
      minPromptIntervalMs: 0,
    });
    const consentRequest = authorizationRequest(
      AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION,
      { callerAppId: "VERUS_LOGIN_CONSENT_UI" }
    );

    assert.strictEqual((await service.authorize(consentRequest)).code, "WINDOW_UNAVAILABLE");
    consentWindow = interactiveWindow({ isFocused: () => false });
    assert.strictEqual((await service.authorize(consentRequest)).code, "WINDOW_UNAVAILABLE");
    consentWindow = focusedConsentWindow;
    assert.strictEqual((await service.authorize(consentRequest)).status, "approved");
    assert.strictEqual(promptParent, focusedConsentWindow);

    assert.strictEqual((await service.authorize({
      ...consentRequest,
      callerAppId: "VERUS_PBAAS_VISUALIZER",
    })).code, "WINDOW_UNAVAILABLE");
  });

  it("uses one confirmation when the original window regains focus after the dialog closes", async function () {
    for (const callerAppId of ["VERUS_DESKTOP_MAIN", "VERUS_LOGIN_CONSENT_UI"]) {
      let focused = true;
      let prompts = 0;
      const parent = interactiveWindow({ isFocused: () => focused });
      const service = createService({
        getParentWindow: () => callerAppId === "VERUS_LOGIN_CONSENT_UI" && !focused ? null : parent,
        dialog: {
          showMessageBox: async () => {
            prompts += 1;
            focused = false;
            return { response: 1 };
          },
        },
      });
      const request = authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION, { callerAppId });
      const result = service.authorize(request);
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(service.isBusy(), true, callerAppId);
      assert.strictEqual((await service.authorize(request)).code, "BUSY", callerAppId);

      focused = true;
      parent.emit("focus");
      assert.strictEqual((await result).status, "approved", callerAppId);
      assert.strictEqual(prompts, 1);
      assert.deepStrictEqual(parent.eventNames(), []);
      assert.strictEqual(service.isBusy(), false);
    }
  });

  it("rejects a confirmed operation when focus never returns and ignores a late focus event", async function () {
    let focused = true;
    const parent = interactiveWindow({ isFocused: () => focused });
    const outcomes = [];
    const service = createService({
      parentWindow: parent,
      audit: (entry) => outcomes.push(entry.outcome),
      dialog: {
        showMessageBox: async () => {
          focused = false;
          return { response: 1 };
        },
      },
    });
    const result = await service.authorize(authorizationRequest(AUTHORIZATION_SCOPES.WALLET_AUTHORITY));
    assert.deepStrictEqual(result, {
      status: "error", code: "WINDOW_UNAVAILABLE", message: "Focus Verus Desktop and try again.",
    });
    focused = true;
    parent.emit("focus");
    assert.strictEqual(outcomes.includes("approved"), false);
    assert.deepStrictEqual(parent.eventNames(), []);
    assert.strictEqual(service.isBusy(), false);
  });

  it("rejects a window lost or replaced while waiting for focus to return", async function () {
    for (const change of ["hide", "closed", "destroyed web contents", "different consent window"]) {
      let focused = true;
      const parent = interactiveWindow({ isFocused: () => focused });
      let selected = parent;
      const service = createService({
        getParentWindow: () => selected,
        dialog: {
          showMessageBox: async () => {
            focused = false;
            selected = null;
            return { response: 1 };
          },
        },
      });
      const request = authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION, {
        callerAppId: "VERUS_LOGIN_CONSENT_UI",
      });
      const result = service.authorize(request);
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(service.isBusy(), true, change);
      selected = change === "different consent window" ? interactiveWindow() : parent;
      if (change === "hide") parent.isVisible = () => false;
      if (change === "closed") parent.isDestroyed = () => true;
      if (change === "destroyed web contents") parent.webContents.isDestroyed = () => true;
      focused = true;
      parent.emit(change === "hide" || change === "closed" ? change : "focus");
      assert.strictEqual((await result).code, "WINDOW_UNAVAILABLE", change);
      assert.deepStrictEqual(parent.eventNames(), [], change);
    }
  });

  it("coordinates concurrency and prompt rate limits globally across scopes", async function () {
    const parentWindow = interactiveWindow();
    let releaseFirstPrompt;
    let now = 10_000;
    let promptCount = 0;
    const service = createNativeAuthorizationService({
      dialog: {
        showMessageBox: async () => {
          promptCount += 1;
          if (promptCount === 1) {
            await new Promise((resolve) => {
              releaseFirstPrompt = resolve;
            });
          }
          return { response: 0 };
        },
      },
      getParentWindow: () => parentWindow,
      now: () => now,
      wait: async () => {},
      minPromptIntervalMs: 750,
      maxPromptsPerWindow: 2,
      promptWindowMs: 60_000,
    });

    const first = service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION)
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(service.isBusy(), true);

    const overlapping = await service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.SENSITIVE_DATA)
    );
    assert.strictEqual(overlapping.status, "error");
    assert.strictEqual(overlapping.code, "BUSY");
    assert.strictEqual(promptCount, 1);

    releaseFirstPrompt();
    assert.deepStrictEqual(await first, { status: "cancelled" });
    assert.strictEqual(service.isBusy(), false);

    now += 100;
    const tooSoon = await service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.TERMINAL_RPC)
    );
    assert.strictEqual(tooSoon.status, "error");
    assert.strictEqual(tooSoon.code, "RATE_LIMITED");
    assert.strictEqual(promptCount, 1);

    now += 750;
    assert.deepStrictEqual(
      await service.authorize(
        authorizationRequest(AUTHORIZATION_SCOPES.SECURITY_SETTING)
      ),
      { status: "cancelled" }
    );
    assert.strictEqual(promptCount, 2);

    now += 750;
    const windowLimit = await service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.SECURITY_DECISION)
    );
    assert.strictEqual(windowLimit.status, "error");
    assert.strictEqual(windowLimit.code, "RATE_LIMITED");
    assert.strictEqual(promptCount, 2);
  });
  it("stays busy while waiting out the gap after a quick answer", async function () {
    const parentWindow = interactiveWindow();
    let now = 10_000;
    let promptCount = 0;
    let releaseWait;
    const waits = [];
    const service = createNativeAuthorizationService({
      dialog: {
        showMessageBox: async () => {
          promptCount += 1;
          return { response: 1 };
        },
      },
      getParentWindow: () => parentWindow,
      now: () => now,
      wait: (ms) => {
        waits.push(ms);
        return new Promise((resolve) => {
          releaseWait = () => {
            now += ms;
            resolve();
          };
        });
      },
      minPromptIntervalMs: 750,
    });

    const first = await service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION)
    );
    assert.strictEqual(first.status, "approved");

    now += 100;
    const waiting = service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.IRREVERSIBLE_ACTION)
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(waits, [650]);
    assert.strictEqual(service.isBusy(), true);
    assert.strictEqual(promptCount, 1);

    const overlapping = await service.authorize(
      authorizationRequest(AUTHORIZATION_SCOPES.SENSITIVE_DATA)
    );
    assert.strictEqual(overlapping.status, "error");
    assert.strictEqual(overlapping.code, "BUSY");
    assert.strictEqual(promptCount, 1);

    releaseWait();
    assert.strictEqual((await waiting).status, "approved");
    assert.strictEqual(promptCount, 2);
    assert.strictEqual(service.isBusy(), false);
  });
});