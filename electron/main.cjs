'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, dialog, net, protocol, shell } = require('electron');

const APP_SCHEME = 'app';
const APP_HOST = 'list.local';
const DIST_DIR = path.resolve(__dirname, '../dist');

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let mainWindow = null;

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
    const reqUrl = new URL(request.url);
    const decodedPath = decodeURIComponent(reqUrl.pathname || '/');
    const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let targetPath = path.resolve(DIST_DIR, relativePath);

    const isInsideDist =
      targetPath === DIST_DIR || targetPath.startsWith(DIST_DIR + path.sep);

    if (!isInsideDist || !fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
      targetPath = path.join(DIST_DIR, 'index.html');
    }

    return net.fetch(pathToFileURL(targetPath).toString());
  });
}

function isAuthPopupUrl(rawUrl) {
  try {
    const { hostname } = new URL(rawUrl);
    return (
      hostname === 'accounts.google.com' ||
      hostname.endsWith('.firebaseapp.com') ||
      hostname.endsWith('.web.app')
    );
  } catch {
    return false;
  }
}

function resolveWindowIcon() {
  const candidates = [
    path.join(DIST_DIR, 'pwa-512x512.png'),
    path.resolve(__dirname, '../public/pwa-512x512.png'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Лист — Доски и проекты',
    backgroundColor: '#FFFFFF',
    autoHideMenuBar: true,
    icon: resolveWindowIcon(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthPopupUrl(url)) {
      return { action: 'allow' };
    }
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.ELECTRON_DEV_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadURL(`${APP_SCHEME}://${APP_HOST}/`);
  }

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mainWindow = win;
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

let updatePromptShown = false;

function setupAutoUpdater() {
  if (!app.isPackaged) {
    return;
  }

  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('error', () => {
    // Ignore transient network or offline errors silently
  });

  autoUpdater.on('update-downloaded', async (info) => {
    if (updatePromptShown) return;
    updatePromptShown = true;

    const versionLabel = info && info.version ? ` (${info.version})` : '';
    try {
      const result = await dialog.showMessageBox(mainWindow ?? undefined, {
        type: 'info',
        title: 'Обновление «Лист»',
        message: `Доступна новая версия приложения${versionLabel}`,
        detail:
          'Обновление уже скачано. Перезапустить «Лист» сейчас для установки? Ваши проекты сохранятся.',
        buttons: ['Перезапустить и обновить', 'Позже'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });

      if (result.response === 0) {
        autoUpdater.quitAndInstall(false, true);
      }
    } catch {
      // If user closes dialog or window is unavailable, autoInstallOnAppQuit handles it on exit
    }
  });

  const checkQuietly = () => {
    void autoUpdater.checkForUpdates().catch(() => {});
  };

  setTimeout(checkQuietly, 3000);
  const intervalId = setInterval(checkQuietly, 4 * 60 * 60 * 1000);
  intervalId.unref?.();
}

app.whenReady().then(() => {
  registerAppProtocol();
  createMainWindow();
  setupAutoUpdater();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
