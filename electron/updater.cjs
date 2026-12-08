'use strict';

const UPDATE_STATUS_CHANNEL = 'list:updater-status';
const INITIAL_CHECK_DELAY_MS = 3000;
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function formatUpdaterError(error) {
  const raw =
    error instanceof Error
      ? `${error.name || ''} ${error.message || ''}`
      : typeof error === 'string'
      ? error
      : '';
  const lower = raw.toLowerCase();

  if (
    lower.includes('err_internet_disconnected') ||
    lower.includes('err_network_changed') ||
    lower.includes('err_name_not_resolved') ||
    lower.includes('err_connection') ||
    lower.includes('enotfound') ||
    lower.includes('eai_again') ||
    lower.includes('etimedout') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('network')
  ) {
    return 'Нет подключения к интернету или сервер GitHub недоступен.';
  }

  if (lower.includes('404') || lower.includes('latest.yml') || lower.includes('not found')) {
    return 'На GitHub Releases не найден опубликованный файл обновления.';
  }

  if (lower.includes('403') || lower.includes('rate limit')) {
    return 'GitHub временно ограничил число запросов. Попробуйте позже.';
  }

  if (
    lower.includes('500') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504')
  ) {
    return 'Сервер GitHub временно недоступен. Попробуйте позже.';
  }

  if (lower.includes('sha512') || lower.includes('checksum') || lower.includes('signature')) {
    return 'Не удалось проверить целостность обновления. Попробуйте ещё раз.';
  }

  if (lower.includes('app-update.yml') || lower.includes('enoent')) {
    return 'Конфигурация обновлений не найдена в текущей сборке.';
  }

  return 'Не удалось проверить обновления. Попробуйте позже.';
}

function setupAppUpdater({ app, ipcMain, dialog, getMainWindow, isTrustedIpcEvent }) {
  const currentVersion = app.getVersion();
  const isPackaged = Boolean(app.isPackaged);

  let state = {
    status: 'idle',
    currentVersion,
    isPackaged,
  };

  let autoUpdater = null;
  let isManualCheck = false;
  let activeCheckPromise = null;
  let promptedVersion = null;
  let periodicTimer = null;
  let initialTimer = null;
  let lastProgressBroadcastAt = 0;
  let lastBroadcastPercent = -1;

  const getPublicState = () => ({ ...state });

  const broadcastState = () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (!win.webContents || win.webContents.isDestroyed()) return;
    try {
      win.webContents.send(UPDATE_STATUS_CHANNEL, getPublicState());
    } catch {
      // Ignore send errors if renderer is closing
    }
  };

  const setState = (patch) => {
    state = {
      ...state,
      ...patch,
      currentVersion,
      isPackaged,
    };
    broadcastState();
  };

  if (isPackaged) {
    try {
      ({ autoUpdater } = require('electron-updater'));
    } catch {
      autoUpdater = null;
    }
  }

  if (autoUpdater) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      if (isManualCheck) {
        setState({
          status: 'checking',
          availableVersion: undefined,
          progress: undefined,
          transferredBytes: undefined,
          totalBytes: undefined,
          message: 'Проверяем обновления…',
        });
      }
    });

    autoUpdater.on('update-available', (info) => {
      const nextVersion = info && typeof info.version === 'string' ? info.version : undefined;
      setState({
        status: 'available',
        availableVersion: nextVersion,
        progress: 0,
        transferredBytes: 0,
        totalBytes: undefined,
        message: nextVersion
          ? `Найдена версия ${nextVersion}. Загружаем…`
          : 'Найдено обновление. Загружаем…',
        checkedAt: Date.now(),
      });
    });

    autoUpdater.on('update-not-available', () => {
      const shouldNotifyRenderer = isManualCheck || state.status === 'checking';
      isManualCheck = false;
      if (shouldNotifyRenderer) {
        setState({
          status: 'not-available',
          availableVersion: undefined,
          progress: undefined,
          transferredBytes: undefined,
          totalBytes: undefined,
          message: 'Установлена последняя версия',
          checkedAt: Date.now(),
        });
      }
    });

    autoUpdater.on('download-progress', (progressObj) => {
      const rawPercent =
        progressObj && typeof progressObj.percent === 'number' && Number.isFinite(progressObj.percent)
          ? progressObj.percent
          : 0;
      const clampedPercent = Math.max(0, Math.min(100, Math.round(rawPercent)));
      const now = Date.now();
      if (
        clampedPercent < 100 &&
        (clampedPercent === lastBroadcastPercent || now - lastProgressBroadcastAt < 200)
      ) {
        return;
      }
      lastProgressBroadcastAt = now;
      lastBroadcastPercent = clampedPercent;
      setState({
        status: 'downloading',
        progress: clampedPercent,
        transferredBytes:
          progressObj && typeof progressObj.transferred === 'number'
            ? progressObj.transferred
            : undefined,
        totalBytes:
          progressObj && typeof progressObj.total === 'number' ? progressObj.total : undefined,
        message: `Загрузка обновления: ${clampedPercent}%`,
      });
    });

    autoUpdater.on('update-downloaded', async (info) => {
      isManualCheck = false;
      const nextVersion =
        (info && typeof info.version === 'string' ? info.version : undefined) ||
        state.availableVersion;

      setState({
        status: 'downloaded',
        availableVersion: nextVersion,
        progress: 100,
        message: nextVersion
          ? `Версия ${nextVersion} готова к установке`
          : 'Обновление готово к установке',
        checkedAt: Date.now(),
      });

      const versionKey = nextVersion || '__downloaded__';
      if (promptedVersion === versionKey) return;
      promptedVersion = versionKey;

      const versionLabel = nextVersion ? ` (${nextVersion})` : '';
      try {
        const win = getMainWindow();
        const result = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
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
        // User can still trigger install from the UI button or on next app exit
      }
    });

    autoUpdater.on('error', (error) => {
      const shouldReportError =
        isManualCheck ||
        state.status === 'checking' ||
        state.status === 'available' ||
        state.status === 'downloading';
      isManualCheck = false;

      if (shouldReportError) {
        setState({
          status: 'error',
          progress: undefined,
          message: formatUpdaterError(error),
          checkedAt: Date.now(),
        });
      }
    });
  }

  const runCheck = async (manual) => {
    if (!isPackaged) {
      if (manual) {
        const devMessage = 'Проверка обновлений доступна только в установленной версии приложения.';
        setState({
          status: 'error',
          availableVersion: undefined,
          progress: undefined,
          message: devMessage,
          checkedAt: Date.now(),
        });
        return { ok: false, state: getPublicState(), error: devMessage };
      }
      return { ok: true, state: getPublicState() };
    }

    if (!autoUpdater) {
      if (manual) {
        const missingMsg = 'Модуль автообновления недоступен в этой сборке.';
        setState({
          status: 'error',
          availableVersion: undefined,
          progress: undefined,
          message: missingMsg,
          checkedAt: Date.now(),
        });
        return { ok: false, state: getPublicState(), error: missingMsg };
      }
      return { ok: false, state: getPublicState() };
    }

    if (state.status === 'downloaded' || state.status === 'downloading') {
      return { ok: true, state: getPublicState() };
    }

    if (activeCheckPromise) {
      if (manual && !isManualCheck) {
        isManualCheck = true;
        if (state.status === 'idle') {
          setState({
            status: 'checking',
            message: 'Проверяем обновления…',
          });
        }
      }
      return activeCheckPromise;
    }

    isManualCheck = manual;
    if (manual) {
      setState({
        status: 'checking',
        availableVersion: undefined,
        progress: undefined,
        transferredBytes: undefined,
        totalBytes: undefined,
        message: 'Проверяем обновления…',
      });
    }

    activeCheckPromise = (async () => {
      try {
        await autoUpdater.checkForUpdates();

        // Guard against edge cases where checkForUpdates resolves without emitting an event
        if (state.status === 'checking') {
          setState({
            status: 'not-available',
            availableVersion: undefined,
            progress: undefined,
            message: 'Установлена последняя версия',
            checkedAt: Date.now(),
          });
        }

        return { ok: state.status !== 'error', state: getPublicState() };
      } catch (error) {
        const message = formatUpdaterError(error);
        if (manual || state.status === 'checking' || state.status === 'downloading') {
          setState({
            status: 'error',
            progress: undefined,
            message,
            checkedAt: Date.now(),
          });
        }
        return { ok: false, state: getPublicState(), error: message };
      } finally {
        isManualCheck = false;
        activeCheckPromise = null;
      }
    })();

    return activeCheckPromise;
  };

  ipcMain.handle('list:get-app-version', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    return {
      ok: true,
      version: currentVersion,
      isPackaged,
    };
  });

  ipcMain.handle('list:updater-get-state', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    return {
      ok: true,
      state: getPublicState(),
    };
  });

  ipcMain.handle('list:updater-check', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    return runCheck(true);
  });

  ipcMain.handle('list:updater-install', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    if (!isPackaged || !autoUpdater) {
      return {
        ok: false,
        error: 'Установка обновлений доступна только в установленной версии приложения.',
      };
    }
    if (state.status !== 'downloaded') {
      return {
        ok: false,
        error: 'Обновление ещё не загружено.',
      };
    }

    setImmediate(() => {
      try {
        autoUpdater.quitAndInstall(false, true);
      } catch {
        // Fallback: autoInstallOnAppQuit will apply on exit
      }
    });
    return { ok: true };
  });

  if (isPackaged && autoUpdater) {
    initialTimer = setTimeout(() => {
      void runCheck(false);
    }, INITIAL_CHECK_DELAY_MS);
    initialTimer.unref?.();

    periodicTimer = setInterval(() => {
      const win = getMainWindow();
      if (!win || win.isDestroyed()) return;
      void runCheck(false);
    }, PERIODIC_CHECK_INTERVAL_MS);
    periodicTimer.unref?.();
  }

  return {
    dispose: () => {
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
      autoUpdater?.removeAllListeners?.();
    },
  };
}

module.exports = {
  setupAppUpdater,
};
