import {
  deleteProjectDirHandleFromIndexedDb,
  exportProjectToLocalFile,
  loadProjectDirHandleFromIndexedDb,
  Project,
  SaveFileHandleLike,
  saveProjectDirHandleToIndexedDb,
  serializeProjectToJson,
} from './projectStorage';

/* ───────────────────────── Bridge & FS Types ───────────────────────── */

export interface DesktopPathResult {
  ok: boolean;
  path?: string;
  error?: string;
  code?: 'FOLDER_NOT_FOUND' | 'FOLDER_NOT_AUTHORIZED';
}

export interface DesktopSelectFolderResult {
  ok: boolean;
  canceled: boolean;
  path?: string;
  error?: string;
}

export interface DesktopWriteResult {
  ok: boolean;
  filePath?: string;
  fileName?: string;
  error?: string;
  code?: 'FOLDER_NOT_FOUND' | 'FOLDER_NOT_AUTHORIZED';
}

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  availableVersion?: string;
  progress?: number;
  transferredBytes?: number;
  totalBytes?: number;
  message?: string;
  isPackaged: boolean;
  checkedAt?: number;
}

export interface DesktopVersionResult {
  ok: boolean;
  version?: string;
  isPackaged?: boolean;
  error?: string;
}

export interface DesktopUpdateActionResult {
  ok: boolean;
  state?: DesktopUpdateState;
  error?: string;
}

export interface DesktopGoogleSessionUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export interface DesktopGoogleSessionData {
  user: DesktopGoogleSessionUser;
  accessToken: string | null;
  expiresAt: number;
}

export interface DesktopGoogleSessionLoadResult {
  ok: boolean;
  session?: DesktopGoogleSessionData | null;
  error?: string;
}

export interface DesktopGoogleSessionSaveResult {
  ok: boolean;
  encrypted?: boolean;
  error?: string;
}

export interface DesktopGoogleSessionClearResult {
  ok: boolean;
  error?: string;
}

export interface ListDesktopBridge {
  isElectron: true;
  getAutosaveDir: () => Promise<DesktopPathResult>;
  openAutosaveDir: () => Promise<DesktopPathResult>;
  openFolder: (dirPath: string) => Promise<DesktopPathResult>;
  selectProjectFolder: (defaultPath?: string) => Promise<DesktopSelectFolderResult>;
  writeAutosave: (payload: {
    projectId: string;
    projectName: string;
    json: string;
  }) => Promise<DesktopWriteResult>;
  writeProjectToFolder: (payload: {
    dirPath: string;
    fileName: string;
    json: string;
  }) => Promise<DesktopWriteResult>;
  signInWithGoogle?: (payload: {
    oAuthClientId: string;
    scopes: string[];
    loginHint?: string;
  }) => Promise<{
    ok: boolean;
    accessToken?: string;
    scope?: string;
    expiresIn?: number;
    code?: string;
    error?: string;
  }>;
  cancelGoogleSignIn?: () => Promise<{ ok: boolean }>;
  loadGoogleSession?: () => Promise<DesktopGoogleSessionLoadResult>;
  saveGoogleSession?: (
    payload: DesktopGoogleSessionData
  ) => Promise<DesktopGoogleSessionSaveResult>;
  clearGoogleSession?: () => Promise<DesktopGoogleSessionClearResult>;
  getAppVersion?: () => Promise<DesktopVersionResult>;
  readClipboard?: () => Promise<{
    ok: boolean;
    text?: string;
    html?: string;
    imagePngBase64?: string;
  }>;
  getUpdateState?: () => Promise<DesktopUpdateActionResult>;
  checkForUpdates?: () => Promise<DesktopUpdateActionResult>;
  installUpdate?: () => Promise<{ ok: boolean; error?: string }>;
  onUpdateStatus?: (callback: (state: DesktopUpdateState) => void) => () => void;
}

interface WebDirectoryHandleLike {
  name: string;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<SaveFileHandleLike>;
  queryPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

declare global {
  interface Window {
    listDesktop?: ListDesktopBridge;
    showDirectoryPicker?: (options?: {
      id?: string;
      mode?: 'read' | 'readwrite';
    }) => Promise<WebDirectoryHandleLike>;
  }
}

export type SelectProjectFolderOutcome =
  | { status: 'selected'; folderPath: string }
  | { status: 'fallback_exported'; fileName: string; fileHandle?: SaveFileHandleLike }
  | { status: 'canceled' }
  | { status: 'error'; error: string };

export interface PersistProjectFilesResult {
  autosaveOk: boolean;
  autosaveError?: string;
  folderSaved: boolean;
  folderPath?: string;
  folderFileName?: string;
  folderError?: string;
  folderErrorCode?: 'FOLDER_NOT_FOUND' | 'FOLDER_NOT_AUTHORIZED' | 'PERMISSION_DENIED';
}

/* ───────────────────────── Helpers & State ───────────────────────── */

const webDirHandlesCache = new Map<string, WebDirectoryHandleLike>();
const projectWriteQueue = new Map<string, Promise<unknown>>();
const lastAutosavedSnapshots = new Map<
  string,
  { project: Project; targetDir: string | undefined }
>();
const latestQueuedAutosaves = new Map<
  string,
  { token: number; project: Project }
>();
let autosaveQueueSeq = 0;

export const clearProjectAutosaveCache = (projectId: string): void => {
  lastAutosavedSnapshots.delete(projectId);
  latestQueuedAutosaves.delete(projectId);
};

export const getDesktopBridge = (): ListDesktopBridge | null => {
  if (typeof window === 'undefined') return null;
  const bridge = window.listDesktop;
  return bridge && bridge.isElectron ? bridge : null;
};

export const isElectronDesktop = (): boolean => Boolean(getDesktopBridge());

export const formatShortFolderPath = (dirPath: string, maxLength = 38): string => {
  const trimmed = dirPath.trim();
  if (trimmed.length <= maxLength) return trimmed;
  const sep = trimmed.includes('\\') ? '\\' : '/';
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) {
    return `…${trimmed.slice(-(maxLength - 1))}`;
  }
  const tail = parts.slice(-2).join(sep);
  if (tail.length + 2 <= maxLength) {
    return `…${sep}${tail}`;
  }
  const last = parts[parts.length - 1];
  return last.length + 2 <= maxLength
    ? `…${sep}${last}`
    : `…${last.slice(-(maxLength - 1))}`;
};

const enqueueProjectWrite = <T,>(projectId: string, task: () => Promise<T>): Promise<T> => {
  const prev = projectWriteQueue.get(projectId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  projectWriteQueue.set(projectId, next);
  void next.finally(() => {
    if (projectWriteQueue.get(projectId) === next) {
      projectWriteQueue.delete(projectId);
    }
  });
  return next;
};

const getWebDirHandle = async (projectId: string): Promise<WebDirectoryHandleLike | null> => {
  const cached = webDirHandlesCache.get(projectId);
  if (cached) return cached;
  try {
    const stored = await loadProjectDirHandleFromIndexedDb<WebDirectoryHandleLike>(projectId);
    if (stored && typeof stored.getFileHandle === 'function') {
      webDirHandlesCache.set(projectId, stored);
      return stored;
    }
  } catch {
    // IndexedDB unavailable or handle could not be deserialized
  }
  return null;
};

export const clearProjectWebDirHandle = async (projectId: string): Promise<void> => {
  webDirHandlesCache.delete(projectId);
  clearProjectAutosaveCache(projectId);
  try {
    await deleteProjectDirHandleFromIndexedDb(projectId);
  } catch {
    // Ignore IndexedDB cleanup errors
  }
};

/* ───────────────────────── Desktop Shell Actions ───────────────────────── */

export const getDesktopAutosaveDir = async (): Promise<string | null> => {
  const bridge = getDesktopBridge();
  if (!bridge) return null;
  try {
    const res = await bridge.getAutosaveDir();
    return res.ok && res.path ? res.path : null;
  } catch {
    return null;
  }
};

export const openDesktopAutosaveDir = async (): Promise<DesktopPathResult> => {
  const bridge = getDesktopBridge();
  if (!bridge) {
    return { ok: false, error: 'Папка автосохранений доступна только в настольном приложении.' };
  }
  try {
    return await bridge.openAutosaveDir();
  } catch {
    return { ok: false, error: 'Не удалось открыть папку автосохранений.' };
  }
};

export const openDesktopFolder = async (dirPath: string): Promise<DesktopPathResult> => {
  const bridge = getDesktopBridge();
  if (!bridge) {
    return { ok: false, error: 'Открытие папки доступно только в настольном приложении.' };
  }
  try {
    return await bridge.openFolder(dirPath);
  } catch {
    return { ok: false, error: 'Не удалось открыть выбранную папку.' };
  }
};

export const loadDesktopGoogleSession = async (): Promise<DesktopGoogleSessionData | null> => {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.loadGoogleSession !== 'function') {
    return null;
  }
  try {
    const res = await bridge.loadGoogleSession();
    return res && res.ok && res.session ? res.session : null;
  } catch {
    return null;
  }
};

export const saveDesktopGoogleSession = async (
  session: DesktopGoogleSessionData
): Promise<boolean> => {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.saveGoogleSession !== 'function') {
    return false;
  }
  try {
    const res = await bridge.saveGoogleSession(session);
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
};

export const clearDesktopGoogleSession = async (): Promise<boolean> => {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.clearGoogleSession !== 'function') {
    return false;
  }
  try {
    const res = await bridge.clearGoogleSession();
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
};

/* ───────────────────────── Folder Picker ───────────────────────── */

export const selectProjectSaveFolder = async (
  project: Project,
  existingFileHandle?: SaveFileHandleLike
): Promise<SelectProjectFolderOutcome> => {
  const bridge = getDesktopBridge();
  if (bridge) {
    try {
      const result = await bridge.selectProjectFolder(project.localSaveDir);
      if (result.canceled) {
        return { status: 'canceled' };
      }
      if (!result.ok || !result.path) {
        return { status: 'error', error: result.error || 'Не удалось выбрать папку.' };
      }
      return { status: 'selected', folderPath: result.path };
    } catch {
      return { status: 'error', error: 'Не удалось открыть диалог выбора папки.' };
    }
  }

  // Web version: try File System Access API showDirectoryPicker first
  if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      webDirHandlesCache.set(project.id, dirHandle);
      try {
        await saveProjectDirHandleToIndexedDb(project.id, dirHandle);
      } catch {
        // Handle remains cached in memory for the current session
      }
      return { status: 'selected', folderPath: dirHandle.name || 'Выбранная папка' };
    } catch (error: unknown) {
      const errName = error instanceof Error ? error.name : '';
      if (errName === 'AbortError') {
        return { status: 'canceled' };
      }
      // SecurityError (e.g. iframe) or unsupported mode -> fall back to .board.json save
    }
  }

  // Fallback for browsers without showDirectoryPicker or restricted iframes
  const exported = await exportProjectToLocalFile(project, existingFileHandle);
  if (!exported) {
    return { status: 'canceled' };
  }
  return {
    status: 'fallback_exported',
    fileName: exported.fileName,
    fileHandle: exported.handle,
  };
};

/* ───────────────────────── Disk & Autosave Persistence ───────────────────────── */

const writeJsonToWebDirHandle = async (
  dirHandle: WebDirectoryHandleLike,
  fileName: string,
  json: string,
  allowPermissionPrompt: boolean
): Promise<{ ok: true } | { ok: false; code: 'PERMISSION_DENIED' | 'WRITE_ERROR' }> => {
  try {
    if (typeof dirHandle.queryPermission === 'function') {
      let state = await dirHandle.queryPermission({ mode: 'readwrite' });
      if (state !== 'granted') {
        if (!allowPermissionPrompt || typeof dirHandle.requestPermission !== 'function') {
          return { ok: false, code: 'PERMISSION_DENIED' };
        }
        state = await dirHandle.requestPermission({ mode: 'readwrite' });
        if (state !== 'granted') {
          return { ok: false, code: 'PERMISSION_DENIED' };
        }
      }
    }

    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(json);
    await writable.close();
    return { ok: true };
  } catch {
    return { ok: false, code: 'WRITE_ERROR' };
  }
};

export const persistProjectFilesToDisk = (
  project: Project,
  options: {
    mode: 'autosave' | 'manual';
    existingFileHandle?: SaveFileHandleLike;
    skipProjectFolder?: boolean;
  }
): Promise<PersistProjectFilesResult> => {
  const targetDir = options.skipProjectFolder ? undefined : project.localSaveDir;

  if (options.mode === 'autosave') {
    const prevSnap = lastAutosavedSnapshots.get(project.id);
    if (
      prevSnap &&
      prevSnap.project === project &&
      prevSnap.targetDir === targetDir &&
      !latestQueuedAutosaves.has(project.id)
    ) {
      return Promise.resolve({
        autosaveOk: true,
        folderSaved: Boolean(targetDir),
        ...(targetDir ? { folderPath: targetDir } : {}),
      });
    }
  }

  let queuedToken = 0;
  if (options.mode === 'autosave') {
    autosaveQueueSeq = (autosaveQueueSeq + 1) % 1_000_000_000;
    queuedToken = autosaveQueueSeq;
    latestQueuedAutosaves.set(project.id, { token: queuedToken, project });
  }

  return enqueueProjectWrite(project.id, async () => {
    if (options.mode === 'autosave') {
      const latest = latestQueuedAutosaves.get(project.id);
      if (latest && latest.token !== queuedToken) {
        // Superseded by a newer queued autosave for the same project
        return {
          autosaveOk: true,
          folderSaved: false,
        };
      }
      if (latest && latest.token === queuedToken) {
        latestQueuedAutosaves.delete(project.id);
      }

      const prevSnap = lastAutosavedSnapshots.get(project.id);
      if (prevSnap && prevSnap.project === project && prevSnap.targetDir === targetDir) {
        return {
          autosaveOk: true,
          folderSaved: Boolean(targetDir),
          ...(targetDir ? { folderPath: targetDir } : {}),
        };
      }
    }

    const bridge = getDesktopBridge();
    const { fileName, json } = serializeProjectToJson(project);

    if (bridge) {
      let autosaveOk = true;
      let autosaveError: string | undefined;

      try {
        const autoRes = await bridge.writeAutosave({
          projectId: project.id,
          projectName: project.name,
          json,
        });
        if (!autoRes.ok) {
          autosaveOk = false;
          autosaveError = autoRes.error || 'Не удалось обновить автосохранение.';
        }
      } catch {
        autosaveOk = false;
        autosaveError = 'Ошибка записи в папку автосохранений.';
      }

      if (options.skipProjectFolder || !project.localSaveDir) {
        if (autosaveOk) {
          lastAutosavedSnapshots.set(project.id, { project, targetDir });
        }
        return {
          autosaveOk,
          autosaveError,
          folderSaved: false,
        };
      }

      try {
        const folderRes = await bridge.writeProjectToFolder({
          dirPath: project.localSaveDir,
          fileName,
          json,
        });
        if (folderRes.ok) {
          if (autosaveOk) {
            lastAutosavedSnapshots.set(project.id, { project, targetDir });
          }
          return {
            autosaveOk,
            autosaveError,
            folderSaved: true,
            folderPath: project.localSaveDir,
            folderFileName: folderRes.fileName || fileName,
          };
        }
        return {
          autosaveOk,
          autosaveError,
          folderSaved: false,
          folderPath: project.localSaveDir,
          folderError: folderRes.error || 'Не удалось сохранить файл в выбранную папку.',
          folderErrorCode: folderRes.code,
        };
      } catch {
        return {
          autosaveOk,
          autosaveError,
          folderSaved: false,
          folderPath: project.localSaveDir,
          folderError: 'Ошибка записи файла в выбранную папку.',
        };
      }
    }

    // Web version: update linked FileSystemDirectoryHandle without dialogs
    if (project.localSaveDir && !options.skipProjectFolder) {
      const dirHandle = await getWebDirHandle(project.id);
      if (dirHandle) {
        const writeRes = await writeJsonToWebDirHandle(
          dirHandle,
          fileName,
          json,
          options.mode === 'manual'
        );
        if (writeRes.ok) {
          lastAutosavedSnapshots.set(project.id, { project, targetDir });
          return {
            autosaveOk: true,
            folderSaved: true,
            folderPath: project.localSaveDir,
            folderFileName: fileName,
          };
        }
        return {
          autosaveOk: true,
          folderSaved: false,
          folderPath: project.localSaveDir,
          folderErrorCode: writeRes.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : undefined,
          folderError:
            writeRes.code === 'PERMISSION_DENIED'
              ? 'Нет доступа на запись в выбранную папку. Нажмите «Сохранить» или выберите папку заново.'
              : 'Не удалось обновить файл в выбранной папке.',
        };
      }

      return {
        autosaveOk: true,
        folderSaved: false,
        folderPath: project.localSaveDir,
        folderErrorCode: 'FOLDER_NOT_FOUND',
        folderError: 'Доступ к выбранной папке сброшен браузером. Выберите папку заново.',
      };
    }

    // Web fallback: if user previously saved via showSaveFilePicker, update that file handle on manual save
    if (options.mode === 'manual' && options.existingFileHandle) {
      try {
        const writable = await options.existingFileHandle.createWritable();
        await writable.write(json);
        await writable.close();
        lastAutosavedSnapshots.set(project.id, { project, targetDir });
        return {
          autosaveOk: true,
          folderSaved: true,
          folderPath: options.existingFileHandle.name,
          folderFileName: options.existingFileHandle.name,
        };
      } catch {
        // Non-fatal; IndexedDB save already succeeded
      }
    }

    lastAutosavedSnapshots.set(project.id, { project, targetDir });
    return {
      autosaveOk: true,
      folderSaved: false,
    };
  });
};
