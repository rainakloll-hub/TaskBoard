import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  Loader2,
  RefreshCw,
  RotateCw,
} from 'lucide-react';
import { DesktopUpdateState, getDesktopBridge } from './projectFileSystem';

export const AppUpdateButton: React.FC = () => {
  const bridge = getDesktopBridge();
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null);
  const [isRestarting, setIsRestarting] = useState(false);

  useEffect(() => {
    if (!bridge) return;

    let isMounted = true;
    const unsubscribe = bridge.onUpdateStatus?.((nextState) => {
      if (isMounted) {
        setUpdateState(nextState);
      }
    });

    const loadInitialState = async () => {
      try {
        if (bridge.getUpdateState) {
          const res = await bridge.getUpdateState();
          if (isMounted && res.ok && res.state) {
            setUpdateState(res.state);
            return;
          }
        }
        if (bridge.getAppVersion) {
          const verRes = await bridge.getAppVersion();
          if (isMounted && verRes.ok && verRes.version) {
            setUpdateState({
              status: 'idle',
              currentVersion: verRes.version,
              isPackaged: Boolean(verRes.isPackaged),
            });
          }
        }
      } catch {
        // Ignore bridge initialization errors
      }
    };

    void loadInitialState();

    return () => {
      isMounted = false;
      unsubscribe?.();
    };
  }, [bridge]);

  if (!bridge) {
    return null;
  }

  const status = updateState?.status ?? 'idle';
  const currentVersion = updateState?.currentVersion;
  const availableVersion = updateState?.availableVersion;
  const progress =
    typeof updateState?.progress === 'number'
      ? Math.max(0, Math.min(100, Math.round(updateState.progress)))
      : 0;

  const isChecking = status === 'checking';
  const isAvailable = status === 'available';
  const isDownloading = status === 'downloading';
  const isDownloaded = status === 'downloaded';
  const isNotAvailable = status === 'not-available';
  const isError = status === 'error';

  const handleCheckForUpdates = async () => {
    if (!bridge.checkForUpdates || isChecking || isDownloading || isDownloaded) return;

    setUpdateState((prev) => ({
      status: 'checking',
      currentVersion: prev?.currentVersion ?? '',
      isPackaged: prev?.isPackaged ?? true,
      message: 'Проверяем обновления…',
    }));

    try {
      const res = await bridge.checkForUpdates();
      if (res.state) {
        setUpdateState(res.state);
      } else if (!res.ok) {
        setUpdateState((prev) => ({
          status: 'error',
          currentVersion: prev?.currentVersion ?? '',
          isPackaged: prev?.isPackaged ?? true,
          message: res.error || 'Не удалось проверить обновления.',
        }));
      }
    } catch {
      setUpdateState((prev) => ({
        status: 'error',
        currentVersion: prev?.currentVersion ?? '',
        isPackaged: prev?.isPackaged ?? true,
        message: 'Не удалось проверить обновления.',
      }));
    }
  };

  const handleInstallUpdate = async () => {
    if (!bridge.installUpdate || !isDownloaded || isRestarting) return;
    setIsRestarting(true);
    try {
      const res = await bridge.installUpdate();
      if (!res.ok) {
        setIsRestarting(false);
        setUpdateState((prev) => ({
          status: 'error',
          currentVersion: prev?.currentVersion ?? '',
          availableVersion: prev?.availableVersion,
          isPackaged: prev?.isPackaged ?? true,
          message: res.error || 'Не удалось запустить установку обновления.',
        }));
      }
    } catch {
      setIsRestarting(false);
      setUpdateState((prev) => ({
        status: 'error',
        currentVersion: prev?.currentVersion ?? '',
        availableVersion: prev?.availableVersion,
        isPackaged: prev?.isPackaged ?? true,
        message: 'Не удалось запустить установку обновления.',
      }));
    }
  };

  const versionLabel = currentVersion ? `v${currentVersion}` : 'Версия';

  return (
    <div className="px-3 py-2.5 border-t border-zinc-200/80 space-y-2">
      <div className="flex items-center justify-between gap-2 min-h-7">
        <span
          className="text-[11px] text-zinc-500 font-mono-tabular truncate"
          title={
            availableVersion
              ? `Текущая версия ${versionLabel}, новая v${availableVersion}`
              : `Версия приложения ${versionLabel}`
          }
        >
          {versionLabel}
          {availableVersion && (isAvailable || isDownloading || isDownloaded)
            ? ` → v${availableVersion}`
            : ''}
        </span>

        {!isAvailable && !isDownloading && !isDownloaded && (
          <button
            type="button"
            disabled={isChecking || !bridge.checkForUpdates}
            onClick={() => void handleCheckForUpdates()}
            className="h-7 px-2.5 rounded-md bg-white border border-zinc-200 hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-60 text-zinc-700 hover:text-zinc-950 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            {isChecking ? (
              <Loader2 className="w-3 h-3 animate-spin text-zinc-500" />
            ) : (
              <RefreshCw className="w-3 h-3 text-zinc-500" />
            )}
            <span>{isChecking ? 'Проверка…' : 'Проверить обновления'}</span>
          </button>
        )}
      </div>

      {isAvailable && (
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-600">
          <Download className="w-3.5 h-3.5 text-zinc-500 shrink-0 animate-pulse" />
          <span className="truncate">
            {availableVersion
              ? `Найдена v${availableVersion}, начинаем загрузку…`
              : 'Найдено обновление, начинаем загрузку…'}
          </span>
        </div>
      )}

      {isDownloading && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-600">
            <span className="inline-flex items-center gap-1.5 truncate">
              <Loader2 className="w-3 h-3 animate-spin text-zinc-500 shrink-0" />
              <span className="truncate">
                {availableVersion ? `Загрузка v${availableVersion}…` : 'Загрузка обновления…'}
              </span>
            </span>
            <span className="font-mono-tabular text-zinc-500 shrink-0">{progress}%</span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Прогресс загрузки обновления"
            className="w-full h-1.5 rounded-full bg-zinc-200 overflow-hidden"
          >
            <div
              className="h-full bg-zinc-900 rounded-full transition-[width] duration-200"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      {isDownloaded && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 font-medium">
            <Check className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              {availableVersion
                ? `Версия v${availableVersion} загружена`
                : 'Обновление загружено'}
            </span>
          </div>
          <button
            type="button"
            disabled={isRestarting}
            onClick={() => void handleInstallUpdate()}
            className="w-full h-8 px-2.5 rounded-md bg-zinc-900 hover:bg-zinc-800 disabled:opacity-60 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            {isRestarting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RotateCw className="w-3.5 h-3.5" />
            )}
            <span>{isRestarting ? 'Перезапуск…' : 'Перезапустить и обновить'}</span>
          </button>
        </div>
      )}

      {isNotAvailable && (
        <div className="flex items-center gap-1.5 text-[11px] text-emerald-700">
          <Check className="w-3.5 h-3.5 shrink-0" />
          <span>{updateState?.message || 'Установлена последняя версия'}</span>
        </div>
      )}

      {isError && updateState?.message && (
        <div
          role="alert"
          className="flex items-start gap-1.5 text-[11px] text-red-600 leading-snug"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{updateState.message}</span>
        </div>
      )}
    </div>
  );
};
