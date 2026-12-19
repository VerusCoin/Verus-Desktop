const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const {execFile} = require('child_process');
const util = require('util');
const {IS_TESTNET} = require('../utils/constants/dev_options');
const execFileAsync = util.promisify(execFile);
const {APP_NAME} = require('../../appBasicInfo');

// Increase maxBuffer to handle large outputs (e.g., AppImage extraction).
const MAX_BUFFER_SIZE = 10 * 1024 * 1024; // 10MB

function xdgDataHome() {
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

async function extractAppImage(appImage, tmpDir) {
  await execFileAsync(appImage, ['--appimage-extract'], {
    cwd: tmpDir,
    maxBuffer: MAX_BUFFER_SIZE,
  });
  const extractedPath = path.join(tmpDir, 'squashfs-root');
  return extractedPath;
}

async function installIcons(squashRoot) {
  const hicolorBase = path.join(xdgDataHome(), 'icons', 'hicolor');
  const sourceHicolorBase = path.join(squashRoot, 'usr', 'share', 'icons', 'hicolor');

  // Check if hicolor directory exists in AppImage.
  if (!(await fs.pathExists(sourceHicolorBase))) {
    return;
  }

  let iconsCopied = 0;

  // Copy all available icon sizes from the hicolor structure.
  const sizeDirs = await fs.readdir(sourceHicolorBase).catch(() => []);

  for (const sizeDir of sizeDirs) {
    const sourceSizeDir = path.join(sourceHicolorBase, sizeDir, 'apps');
    const destSizeDir = path.join(hicolorBase, sizeDir, 'apps');

    if (await fs.pathExists(sourceSizeDir)) {
      const iconFiles = await fs.readdir(sourceSizeDir).catch(() => []);
      const pngFiles = iconFiles.filter(f => f.toLowerCase().endsWith('.png'));

      if (pngFiles.length > 0) {
        await fs.mkdirp(destSizeDir);

        for (const pngFile of pngFiles) {
          const sourceIcon = path.join(sourceSizeDir, pngFile);
          const destIcon = path.join(destSizeDir, pngFile);

          await fs.copyFile(sourceIcon, destIcon);
          iconsCopied++;
        }
      }
    }
  }

  if (iconsCopied > 0) {
    // Update icon caches if possible.
    const iconCacheCommands = [
      ['gtk-update-icon-cache-3.0', ['-t', hicolorBase]],
      ['gtk-update-icon-cache', ['-f', hicolorBase]],
      ['update-icon-caches', [path.dirname(hicolorBase)]],
    ];

    for (const [cmd, args] of iconCacheCommands) {
      try {
        await execFileAsync(cmd, args, {maxBuffer: MAX_BUFFER_SIZE});
      } catch (e) {
        console.warn(`${cmd} ${args.join(' ')} failed:`, e);
      }
    }
  }
}

// Moves the desktop file from the extracted AppImage, modifies the execution so
// that it works for electron, and returns the contents and path of the file.
async function installDesktopFile(squashRoot, appImage) {
  const appsDir = path.join(xdgDataHome(), 'applications');
  await fs.mkdirp(appsDir);

  // Find the desktop file in the extracted AppImage dynamically.
  const files = await fs.readdir(squashRoot);
  const desktopFileName = files.find(file => file.endsWith('.desktop'));

  if (!desktopFileName) {
    throw new Error('No desktop file found in AppImage');
  }

  const sourceDesktopFile = path.join(squashRoot, desktopFileName);

  if (!(await fs.pathExists(sourceDesktopFile))) {
    throw new Error(`Desktop file not found in AppImage at ${sourceDesktopFile}`);
  }

  let desktopFileContent = await fs.readFile(sourceDesktopFile, 'utf8');
  let adjustedDesktopFileName = desktopFileName;

  const desktopFileBaseName = desktopFileName.replace(/\.desktop$/, '');

  // Extract X-AppImage-Version and append to Name in parentheses.
  const versionMatch = desktopFileContent.match(/^X-AppImage-Version=(.+)$/m);
  if (versionMatch) {
    const version = versionMatch[1].trim();

    desktopFileContent = desktopFileContent.replace(/^Name=(.+)$/m, (match, name) => {
      const trimmedName = name.trim();
      if (!trimmedName.includes(`(${version})`)) {
        return `Name=${trimmedName} (${version})`;
      }
      return match;
    });

    // Add the version if possible to the desktop file name.
    const versionSuffix = `-${version}`;
    const desktopFileNameWithId = `${desktopFileBaseName}${versionSuffix}.desktop`;
    adjustedDesktopFileName = desktopFileNameWithId;
  }

  const desktopFile = path.join(appsDir, adjustedDesktopFileName);

  // Remove stale desktop files to clean up the cache.
  for (const filename of await fs.readdir(appsDir)) {
    if (filename.startsWith(desktopFileBaseName) && filename.endsWith('.desktop')) {
      // Don't delete testnet files if not installing testnet and vice versa.
      if (IS_TESTNET === filename.includes('testnet')) {
        await fs.remove(path.join(appsDir, filename)).catch(() => {});
      }
    }
  }

  // Replace AppRun with the actual AppImage path and append --no-sandbox %U
  // Need to have --no-sandbox for Electron otherwise the deeplinks fail.
  desktopFileContent = desktopFileContent.replace(/^Exec=.*$/m, `Exec=${appImage} --no-sandbox %U`);

  // Update the StartupWMClass to properly associate the running app with the desktop icon.
  // The name used by electron doesn't match the one used by electron builder, so we need to set it here.
  const wmClass = APP_NAME;
  desktopFileContent = desktopFileContent.replace(
    /^StartupWMClass=.*$/m,
    `StartupWMClass=${wmClass}`
  );

  await fs.writeFile(desktopFile, desktopFileContent, {mode: 0o644});

  return {content: desktopFileContent, path: desktopFile};
}

// The AppImage the integration was last made for: its path, size and modification time, which
// change when it moves or a new version replaces it, plus the network and the desktop file made.
async function appImageIdentity(appImage) {
  const {size, mtimeMs} = await fs.stat(appImage);
  return {appImage, size, mtimeMs, testnet: IS_TESTNET};
}

const sameAppImage = (a, b) =>
  a != null &&
  a.appImage === b.appImage &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.testnet === b.testnet;

async function registerDesktopFile(desktopFileName, desktopFileContent) {
  const appsDir = path.dirname(desktopFileName);

  // Extract MimeType from the provided desktop file.
  let mimeTypes = [];
  const mimeTypeMatch = desktopFileContent.match(/^MimeType=(.+)$/m);
  if (mimeTypeMatch) {
    mimeTypes = mimeTypeMatch[1]
      .split(';')
      .map(m => m.trim())
      .filter(m => m.length > 0);
  }

  // Skip registration if no MIME types found in desktop file
  if (mimeTypes.length === 0) {
    return;
  }

  // Create the desktop integration.
  await execFileAsync('update-desktop-database', [appsDir], {maxBuffer: MAX_BUFFER_SIZE});

  // Force update desktop menu.
  try {
    await execFileAsync('xdg-desktop-menu', ['forceupdate'], {maxBuffer: MAX_BUFFER_SIZE});
  } catch (e) {
    console.warn(`xdg-desktop-menu forceupdate failed:`, e);
  }

  for (const mimeType of mimeTypes) {
    try {
      await execFileAsync('xdg-mime', ['default', path.basename(desktopFileName), mimeType], {
        maxBuffer: MAX_BUFFER_SIZE,
      });
    } catch (e) {
      console.warn(`xdg-mime default ${path.basename(desktopFileName)} ${mimeType} failed:`, e);
    }
  }

  // Update MIME database.
  const mimeDir = path.join(xdgDataHome(), 'mime');
  try {
    await execFileAsync('update-mime-database', [mimeDir], {maxBuffer: MAX_BUFFER_SIZE});
  } catch (e) {
    console.warn(`update-mime-database with ${mimeDir} failed:`, e);
  }
}

module.exports = api => {
  api.installLinuxDeeplinkIntegration = async () => {
    if (process.platform !== 'linux') return;
    
    // Always run the integration so that if the appimage moves or a new version is being used,
    // the user will always have a working integration.
    const appImage = process.env.APPIMAGE;

    // Skip it if not running from an AppImage.
    if (!appImage || !(await fs.pathExists(appImage))) {
      return;
    }

    // redone when the AppImage moved or changed, or its desktop file is gone. That still gives
    // the user a working integration after a move or a new version.
    const markerFile = path.join(api.paths.agamaDir, 'deeplinkIntegration.json');
    const current = await appImageIdentity(appImage);
    const previous = await fs.readJson(markerFile).catch(() => null);

    if (
      sameAppImage(previous, current) &&
      typeof previous.desktopFile === 'string' &&
      (await fs.pathExists(previous.desktopFile))
    ) {
      return;
    }

    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'verus-appimage-'));

    try {
      const squashRoot = await extractAppImage(appImage, tmpBase);
      await installIcons(squashRoot);
      const desktopFileResult = await installDesktopFile(squashRoot, appImage);
      await registerDesktopFile(desktopFileResult.path, desktopFileResult.content);
      await fs.writeJson(
        markerFile,
        {...current, desktopFile: desktopFileResult.path},
        {mode: 0o600}
      );
    } finally {
      await fs.remove(tmpBase);
    }
  };

  return api;
};
