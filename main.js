const electron = require('electron');
const {Menu} = require('electron');
const {userAgreesToTerms} = require('./routes/children/userAgreement/window');
const app = electron.app;
const {
  hardenPackagedDebugging,
  isDevToolsShortcut,
  resolveDevelopmentMode,
} = require("./routes/security/runtimeMode");
hardenPackagedDebugging(app, require("inspector"));
const hasLock = app.requestSingleInstanceLock()

if (!hasLock) {
  app.quit();
} else {
  let api = require('./routes/api');

  Object.freeze(Object.prototype);
  Object.freeze(Object);

  const BrowserWindow = electron.BrowserWindow;
  const path = require('path');
  const os = require('os');
  const portscanner = require('portscanner');
  const osPlatform = os.platform();
  const express = require("express");
  const bodyParser = require("body-parser");
  const {
    DEVELOPMENT_ORIGINS,
    HTTP_SERVER_TIMEOUT_MS,
    createDevCorsMiddleware,
    createHostValidationMiddleware,
    isLoopbackAddress,
    isAllowedSocketOrigin,
    requireJsonPost,
  } = require("./routes/security/http");
  const {
    createContentSecurityPolicyMiddleware,
  } = require("./routes/security/csp");
  const { formatBytes } = require("agama-wallet-lib/src/utils");
  const { dialog } = require("electron");
  const { createHash } = require("crypto");
  const { normalizeRpcPort } = require("./routes/api/utils/rpcPort");
  const {
    createTerminalRpcApprovalService,
  } = require("./routes/api/native/terminalRpcApproval");
  const {
    createSensitiveDataApprovalService,
  } = require("./routes/api/sensitiveDataApproval");
  const {
    createNativeAuthorizationService,
    isInteractiveWindow,
  } = require("./routes/api/native/nativeAuthorization");
  require("@electron/remote/main").initialize();

  global.USB_HOME_DIR = path.resolve(__dirname, './usb_home');
  global.HOME = os.platform() === 'win32' ? process.env.APPDATA : process.env.HOME;

  // Config loading itself validates the persisted dev flag. Establish the
  // command-line/package decision first so an unpackaged `devmode` launch can
  // migrate an older config containing dev:true, while a packaged app can
  // never use that persisted value to enable development behavior.
  api.isDevMode = resolveDevelopmentMode({
    isPackaged: app.isPackaged,
    configDev: false,
    argv: process.argv,
  });
  api.construct();

  const openurlhandler = require('./routes/deeplink/openurlhandler');
  const openLink = openurlhandler.openWhenSignedIn(api);

  api.clearWriteLog();
  const {MasterSecret, BuiltinSecret} = require('./routes/preloads/keys');
  const setuplink = require('./routes/deeplink/setuplink');
  const removelink = require('./routes/deeplink/removelink');
  const {APP_NAME, APP_MODE, APP_VERSION} = require('./routes/appBasicInfo');

  // Project root directory (parent of 'out' when compiled, or current dir in dev)
  const PROJECT_ROOT = path.resolve(__dirname, '..');

  const guiapp = express();

  //TODO: add more things here
  const { appConfig } = api;
  const isDevMode = resolveDevelopmentMode({
    isPackaged: app.isPackaged,
    configDev: appConfig.general.main.dev,
    argv: process.argv,
  });
  api.isDevMode = isDevMode;

  const appBasicInfo = {
    name: APP_NAME,
    mode: APP_MODE,
    version: APP_VERSION,
  };

  app.setName(appBasicInfo.name);
  app.setVersion(appBasicInfo.version);

  // parse argv
  let _argv = {};

  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i].indexOf('nogui') > -1) {
      _argv.nogui = true;
      api.log('enable nogui mode', 'init');
    }

    if (process.argv[i].indexOf('=') > -1) {
      const _argvSplit = process.argv[i].split('=');
      _argv[_argvSplit[0]] = _argvSplit[1];
    }

    if (!_argv.nogui) {
      _argv = {};
    } else {
      api.log('arguments', 'init');
      api.log(_argv, 'init');
      api.argv = _argv;
    }
  }

  api.log(`app info: ${appBasicInfo.name} ${appBasicInfo.version}`, 'init');
  api.log('sys info:', 'init');
  api.log(`totalmem_readable: ${formatBytes(os.totalmem())}`, 'init');
  api.log(`arch: ${os.arch()}`, 'init');
  api.log(`cpu: ${os.cpus()[0].model}`, 'init');
  api.log(`cpu_cores: ${os.cpus().length}`, 'init');
  api.log(`platform: ${osPlatform}`, 'init');
  api.log(`os_release: ${os.release()}`, 'init');
  api.log(`os_type: ${os.type()}`, 'init');
  api.log(
    `app started in ${isDevMode ? "dev mode" : "user mode"}`,
    "init"
  );

  //api.setConfKMD();

  guiapp.use(createHostValidationMiddleware(appConfig.general.main.agamaPort));
  guiapp.use(createDevCorsMiddleware(isDevMode));

  // preload js
  const _setImmediate = setImmediate;
  const _clearImmediate = clearImmediate;

  process.once('loaded', () => {
    global.setImmediate = _setImmediate;
    global.clearImmediate = _clearImmediate;

    if (osPlatform === 'darwin') {
      process.setFdLimit(appConfig.general.main.maxDescriptors.darwin);
      app.setAboutPanelOptions({
        applicationName: app.getName(),
        applicationVersion: `${app.getVersion()}`,
        copyright: 'Released under the MIT license',
      });
    } else if (osPlatform === 'linux') {
      process.setFdLimit(appConfig.general.main.maxDescriptors.linux);
    }
  });

  // silent errors
  if (!isDevMode) {
    process.on("uncaughtException", (err) => {
      api.log(`${new Date().toUTCString()} uncaughtException: ${err.message}`, "exception");
      api.log(err.stack, "exception");
    });
  }

  guiapp.get("/", (req, res) => {
    res.send("Verus app server");
  });

  const guipath = path.join(PROJECT_ROOT, "gui");
  const builtinPluginPath = path.join(__dirname, "assets", "plugins", "builtin");
  if (!isDevMode) {
    require("./routes/api/plugin/start").canonicalBuiltinRoot(builtinPluginPath);
  }
  guiapp.use(
    "/gui",
    createContentSecurityPolicyMiddleware(appConfig.general.main.agamaPort, !isDevMode)
  );
  guiapp.use("/gui", express.static(guipath));
  // Packaged built-ins share the authenticated loopback backend origin.
  // Loading them from file:// gives them an opaque `null` origin, which
  // Chromium blocks from calling the API while webSecurity is enabled.
  guiapp.use(
    "/builtin",
    createContentSecurityPolicyMiddleware(appConfig.general.main.agamaPort, !isDevMode),
    (req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      next();
    },
    express.static(builtinPluginPath, {
      dotfiles: "deny",
      fallthrough: false,
      index: false,
      redirect: false,
    })
  );
  guiapp.use("/api", requireJsonPost, bodyParser.json({ limit: "10mb" }), api);

  const server = require("http").createServer(guiapp);
  const socketOptions = {
    allowRequest: (request, callback) => callback(
      null,
      isAllowedSocketOrigin(
        request.headers.origin,
        appConfig.general.main.agamaPort,
        isDevMode
      )
    ),
    ...(isDevMode
      ? {
        cors: {
          origin: DEVELOPMENT_ORIGINS,
          methods: ["GET", "POST"],
          credentials: true,
        },
      }
      : {}),
  };
  let io = require("socket.io")(server, socketOptions);

  // Native confirmations intentionally remain open while the user reviews
  // them. Keep the underlying local request alive long enough to read the
  // details without removing the finite stale-request bound.
  io.httpServer.timeout = HTTP_SERVER_TIMEOUT_MS;

  let mainWindow;
  let appCloseWindow;
  let closeAppAfterLoading = false;
  let forceQuitApp = false;

  const enforceDevToolsPolicy = (window) => {
    if (isDevMode || !window || !window.webContents) return;
    window.webContents.on("devtools-opened", () => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.closeDevTools();
      }
      api.log("Blocked a production DevTools open attempt", "security.devtools");
    });
    window.webContents.on("before-input-event", (event, input) => {
      if (isDevToolsShortcut(input)) event.preventDefault();
    });
  };

  const captureTerminalRpcTarget = (request) => {
    if (!api.rpcConf[request.chainTicker] && typeof api.getConf === "function") {
      api.getConf(request.chainTicker);
    }
    const rpcConfig = api.rpcConf[request.chainTicker];
    const rpcPort = rpcConfig && normalizeRpcPort(rpcConfig.port);
    if (
      !rpcConfig ||
      rpcPort == null ||
      typeof rpcConfig.user !== "string" ||
      typeof rpcConfig.pass !== "string"
    ) {
      throw new Error("Daemon RPC target is unavailable");
    }
    const fingerprint = createHash("sha256");
    for (const value of [
      request.chainTicker,
      api.confFileIndex[request.chainTicker],
      rpcPort,
      rpcConfig && rpcConfig.user,
      rpcConfig && rpcConfig.pass,
    ]) {
      fingerprint.update(value == null ? "[absent]" : String(value));
      fingerprint.update("\0");
    }
    return Object.freeze({
      fingerprint: fingerprint.digest("hex"),
      rpcTarget: Object.freeze({
        chain: request.chainTicker,
        port: rpcPort,
        user: rpcConfig.user,
        pass: rpcConfig.pass,
      }),
    });
  };

  const getNativeAuthorizationParent = (request) => {
    const callerAppId = request && request.callerAppId;
    if (callerAppId == null || callerAppId === "VERUS_DESKTOP_MAIN") {
      return mainWindow;
    }
    if (callerAppId !== "VERUS_LOGIN_CONSENT_UI") return null;

    const registeredWindows =
      api.pluginWindows && api.pluginWindows.builtin &&
      api.pluginWindows.builtin.VERUS_LOGIN_CONSENT_UI;
    if (registeredWindows == null || typeof registeredWindows !== "object") return null;
    const focusedWindows = Object.values(registeredWindows).filter(isInteractiveWindow);
    return focusedWindows.length === 1 ? focusedWindows[0] : null;
  };

  api.nativeAuthorization = createNativeAuthorizationService({
    dialog,
    getParentWindow: getNativeAuthorizationParent,
    authorizationIcon: path.join(
      __dirname,
      "assets",
      "icons",
      "vrsc_256x256x32.png"
    ),
    isIrreversibleAuthorizationEnabled: () =>
      typeof api.isIrreversibleAuthorizationEnabled === "function"
        ? api.isIrreversibleAuthorizationEnabled()
        : true,
    audit: ({ operationId, scope, actionId, outcome }) => {
      api.log(
        `operation: ${operationId || "none"}, scope: ${scope}, action: ${actionId}, outcome: ${outcome}`,
        "native.authorization"
      );
    },
  });

  api.terminalRpcApproval = createTerminalRpcApprovalService({
    dialog,
    getParentWindow: () => mainWindow,
    nativeAuthorization: api.nativeAuthorization,
    executeRpc: (request, executionTarget) => api.native.callDaemon(
      request.chainTicker,
      request.method,
      request.params,
      { redactLogs: true, rpcTarget: executionTarget.rpcTarget }
    ),
    captureExecutionTarget: captureTerminalRpcTarget,
    executionTargetMatches: (request, capturedTarget) =>
      captureTerminalRpcTarget(request).fingerprint === capturedTarget.fingerprint,
    audit: ({ operationId, chain, method, outcome, bytes }) => {
      const byteDetail = Number.isSafeInteger(bytes) ? `, bytes: ${bytes}` : "";
      api.log(
        `operation: ${operationId}, chain: ${chain}, method: ${method}, outcome: ${outcome}${byteDetail}`,
        "native.terminal.rpc"
      );
    },
  });

  api.sensitiveDataApproval = createSensitiveDataApprovalService({
    dialog,
    getParentWindow: () => mainWindow,
    nativeAuthorization: api.nativeAuthorization,
    captureExecutionTarget: (request) => request.source === "native"
      ? captureTerminalRpcTarget(request)
      : null,
    executionTargetMatches: (request, capturedTarget) => request.source !== "native" ||
      captureTerminalRpcTarget(request).fingerprint === capturedTarget.fingerprint,
    audit: ({ operationId, kind, source, outcome }) => {
      api.log(
        `operation: ${operationId}, kind: ${kind}, source: ${source}, outcome: ${outcome}`,
        "sensitive.data.reveal"
      );
    },
  });

  module.exports = guiapp;
  let agamaIcon;

  if (os.platform() === 'linux') {
    agamaIcon = path.join(__dirname, '/assets/icons/vrsc_512x512x32.png');
  }
  if (os.platform() === 'win32') {
    agamaIcon = path.join(__dirname, '/assets/icons/vrsc.ico');
  }

  // close app
  function forceCloseApp() {
    forceQuitApp = true;
    app.quit();
  }

  app.whenReady().then(() => {
    if (process.platform == 'win32' || process.platform == 'linux') {
      const deeplink = process.argv.find(arg => arg.includes('://'));
      if (deeplink) openLink(deeplink);
    }

    if (!_argv.nogui) {
      startApp()
        .then(() => createMainWindow())
        .catch(e => api.log(e, 'init'));
    } else startApp();
  });

  function createAppCloseWindow() {
    // initialise window
    appCloseWindow = new BrowserWindow({
      // dirty hack to prevent main window flash on quit
      width: 500,
      height: 320,
      frame: false,
      icon: agamaIcon,
      show: false,
      webPreferences: {
        allowRunningInsecureContent: false,
        contextIsolation: true,
        devTools: isDevMode,
        enableRemoteModule: false,
        nativeWindowOpen: false,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        safeDialogs: true,
        webSecurity: true,
        webviewTag: false,
        sandbox: true,
      },
    });

    appCloseWindow.setResizable(false);

    appCloseWindow.loadURL(
      isDevMode
        ? `http://127.0.0.1:${appConfig.general.main.agamaPort}/gui/startup/app-closing.html`
        : `file://${PROJECT_ROOT}/gui/startup/app-closing.html`
    );

    enforceDevToolsPolicy(appCloseWindow);

    appCloseWindow.webContents.on("did-finish-load", () => {
      setTimeout(() => {
        appCloseWindow.show();
      }, 40);
    });

  }

  function appExit() {
    const CloseDaemons = () => {
      return new Promise((resolve, reject) => {
        api.log('Closing Main Window...', 'quit');

        api.quitKomodod(appConfig.general.native.cliStopTimeout);

        const result = 'Closing daemons: done';

        api.log(result, 'quit');
        resolve(result);
      });
    };

    const HideMainWindow = () => {
      return new Promise((resolve, reject) => {
        const result = 'Hiding Main Window: done';

        api.log('Exiting App...', 'quit');
        mainWindow = null;
        api.log(result, 'quit');
        resolve(result);
      });
    };

    const HideAppClosingWindow = () => {
      return new Promise((resolve, reject) => {
        appCloseWindow = null;
        resolve(true);
      });
    };

    const QuitApp = () => {
      return new Promise((resolve, reject) => {
        const result = 'Quiting App: done';

        forceQuitApp = true;
        app.quit();
        api.log(result, 'quit');
        resolve(result);
      });
    };

    const closeApp = () => {
      CloseDaemons().then(HideMainWindow).then(HideAppClosingWindow).then(QuitApp);
    };

    if (
      !Object.keys(api.startedDaemonRegistry).length ||
      !appConfig.general.native.stopNativeDaemonsOnQuit
    ) {
      closeApp();
    } else {
      createAppCloseWindow();
      api.quitKomodod(appConfig.general.native.cliStopTimeout);

      setInterval(async () => {
        if (!Object.keys(api.startedDaemonRegistry).length && !(await api.isAnyDaemonRunning())) {
          closeApp();
        }
      }, 1000);
    }
  }

  function startApp() {
    return new Promise(async (resolve, reject) => {
      // check if agama is already running
      portscanner.checkPortStatus(
        appConfig.general.main.agamaPort,
        '127.0.0.1',
        async (error, status) => {
          // Status is 'open' if currently in use or 'closed' if available
          if (status === 'closed') {
            let termsAgreed = appConfig.general.main.agreedToTerms;

            if (!termsAgreed && (await userAgreesToTerms())) {
              api.agreeToTerms();
              termsAgreed = true;
            }

            if (termsAgreed) {
              api.log('user agreed to terms of use', 'init');

              try {
                await new Promise((listenResolve, listenReject) => {
                  const onListenError = (listenError) => listenReject(listenError);
                  server.once("error", onListenError);
                  server.listen(appConfig.general.main.agamaPort, "127.0.0.1", () => {
                    server.removeListener("error", onListenError);
                    const boundAddress = server.address();
                    if (!boundAddress || !isLoopbackAddress(boundAddress.address)) {
                      server.close();
                      return listenReject(
                        new Error("Refusing to run the API server on a non-loopback address")
                      );
                    }

                    api.log(
                      `guiapp and sockets.io are listening on port ${appConfig.general.main.agamaPort}`,
                      "init"
                    );
                    return listenResolve();
                  });
                });
              } catch (listenError) {
                reject(listenError);
                return;
              }

              api.setIO(io); // pass sockets object to api router
              api.setVar('appBasicInfo', appBasicInfo);
              api.setVar('MasterSecret', MasterSecret);
              api.setVar('BuiltinSecret', BuiltinSecret);

              api.log('saving plugin builtin secret...', 'init');
              try {
                await api.saveBuiltinSecret({
                  BuiltinSecret,
                });
              } catch (e) {
                api.log('error plugin builtin secret!', 'init');
                api.log(e, 'init');
              }
            } else {
              app.quit();
            }
          } else {
            openAlreadyRunningWindow();
            reject('another api instance is already running');
          }

          if (error) reject(error);
          resolve();
        }
      );
    });
  }

  function openAlreadyRunningWindow() {
    const alreadyRunningWindow = new BrowserWindow({
      width: 500,
      height: 355,
      frame: false,
      icon: agamaIcon,
      show: false,
      webPreferences: {
        allowRunningInsecureContent: false,
        contextIsolation: true,
        devTools: isDevMode,
        enableRemoteModule: false,
        nativeWindowOpen: false,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        safeDialogs: true,
        webSecurity: true,
        webviewTag: false,
        sandbox: true,
      },
    });

    alreadyRunningWindow.setResizable(false);
    alreadyRunningWindow.forceCloseApp = forceCloseApp;

    willQuitApp = true;
    alreadyRunningWindow.loadURL(
      isDevMode
        ? `http://127.0.0.1:${appConfig.general.main.agamaPort}/gui/startup/agama-instance-error.html`
        : `file://${PROJECT_ROOT}/gui/startup/agama-instance-error.html`
    );

    enforceDevToolsPolicy(alreadyRunningWindow);

    alreadyRunningWindow.webContents.on("did-finish-load", () => {
      alreadyRunningWindow.show();
    });

    api.log('another agama app is already running', 'init');
  }

  function createMainWindow() {
    require(path.join(__dirname, 'private/mainmenu'));

    if (closeAppAfterLoading) {
      mainWindow = null;
      loadingWindow = null;
    }

    const staticMenu = Menu.buildFromTemplate([
      // if static
      {role: 'copy'},
      {type: 'separator'},
      {role: 'selectall'},
    ]);

    const editMenu = Menu.buildFromTemplate([
      // if editable
      {role: 'undo'},
      {role: 'redo'},
      {type: 'separator'},
      {role: 'cut'},
      {role: 'copy'},
      {role: 'paste'},
      {type: 'separator'},
      {role: 'selectall'},
    ]);

    // initialise window
    mainWindow = new BrowserWindow({
      width: closeAppAfterLoading ? 1 : 1280,
      height: closeAppAfterLoading ? 1 : 850,
      icon: agamaIcon,
      show: false,
      webPreferences: {
        allowRunningInsecureContent: false,
        contextIsolation: true,
        devTools: isDevMode,
        enableRemoteModule: false,
        nativeWindowOpen: false,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        safeDialogs: true,
        webSecurity: true,
        webviewTag: false,
        sandbox: false,

        preload: path.resolve(__dirname, 'routes', 'preloads', 'plugin', 'preload-builtin.js'),
      },
    });

    mainWindow.loadURL(
      isDevMode
        ? "http://localhost:3000"
        : `http://127.0.0.1:${appConfig.general.main.agamaPort}/gui/Verus-Desktop-GUI/react/build/`
    );

    enforceDevToolsPolicy(mainWindow);

    mainWindow.webContents.on('did-start-loading', () => api.signOut());

    mainWindow.webContents.on('did-finish-load', () => {
      setTimeout(() => {
        mainWindow.show();

        api.promptUpdate(mainWindow);
      }, 40);
    });

    mainWindow.webContents.on('context-menu', (e, params) => {
      // context-menu returns params
      const {selectionText, isEditable} = params; // params obj

      if (isEditable) {
        editMenu.popup(mainWindow);
      } else if (selectionText && selectionText.trim() !== '') {
        staticMenu.popup(mainWindow);
      }
    });

    // close app
    mainWindow.on('close', event => {
      if (_argv.nogui && mainWindow.isVisible()) {
        event.preventDefault();
        mainWindow.hide();
      }
    });

    api = require('./routes/api/utility_apis/alert')(api, mainWindow);

    return mainWindow;
  }

  app.on('web-contents-created', (event, contents) => {
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      // Strip away preload scripts if unused or verify their location is legitimate
      delete webPreferences.preload;
      delete webPreferences.preloadURL;

      // Disable Node.js integration
      webPreferences.nodeIntegration = false;

      event.preventDefault();
    });

    contents.on('will-navigate', (event, url) => {
      console.log(`[will-navigate] ${url}`);
      console.log(event);
      event.preventDefault();
    });

    contents.on('will-redirect', (event, url) => {
      console.log(`[will-redirect] ${url}`);
      console.log(event);
      event.preventDefault();
    });

    contents.on('new-window', async (event, navigationUrl) => {
      // In this example, we'll ask the operating system
      // to open this event's url in the default browser.
      event.preventDefault();
    });

    contents.setWindowOpenHandler(() => {
      return {action: 'deny'};
    });
  });

  function focusMain() {
    if (mainWindow == null) {
      createMainWindow();
    } else {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  }

  function minimizeMain() {
    if (!mainWindow) {
      createMainWindow();
    } else {
      if (!mainWindow.isMinimized()) {
        mainWindow.minimize();
      }
    }
  }

  function handleSecondInstance(event, argv, cwd) {
    focusMain();

    if (process.platform == 'win32' || process.platform == 'linux') {
      const deeplink = argv.find(arg => arg.includes('://'));
      if (deeplink) openLink(deeplink);
    }
  }

  api.setupFocusApis(focusMain);
  api.setupMinimizeApis(minimizeMain);

  app.on('activate', focusMain);
  app.on('second-instance', handleSecondInstance);

  // Deep linking
  if (!appConfig.general.main.disableDeeplink) {
    api.log('setting up deeplink', 'init');
    try {
      api
        .installLinuxDeeplinkIntegration()
        .then(() => {
          api.log('deeplink integration created', 'init');
        })
        .catch(e => {
          api.log('deeplink integration failed', 'init');
          api.log(e, 'init');
        });
    } catch (e) {
      api.log('deeplink integration failed', 'init');
      api.log(e, 'init');
    }
    setuplink(app);
  } else {
    api.log('removing deeplink', 'init');
    removelink(app);
  }

  app.on('open-url', (event, url) => openLink(url));

  // Emitted when all windows have been closed and the application will quit.
  // Calling event.preventDefault() will prevent the default behaviour, which is terminating the application.
  app.on('will-quit', event => {
    if (!forceQuitApp && mainWindow != null) {
      // loading window is still open
      api.log('will-quit while loading window active', 'quit');
      event.preventDefault();

      appExit();
    }
  });
}