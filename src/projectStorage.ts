import { BrushType, StrokeItem, StrokeTransform } from './BoardCanvas';
import { ImageItem, normalizeImage } from './BoardImages';
import { normalizeTextItem, TextItem } from './BoardTexts';
import { MIN_STROKE_BOX_SIZE, normalizeRotationDeg, roundCoord } from './imageTransformGeometry';
import { getDefaultStrokeLayer, isStrokeLayer, StrokeLayer } from './StrokeStyleControls';

/* ───────────────────────── Data Structures ───────────────────────── */

export interface BoardData {
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
}

export interface Board {
  id: string;
  name: string;
  thumbnail?: string;
  sheetHeight: number;
  data: BoardData;
}

export interface Project {
  id: string;
  name: string;
  boards: Board[];
  activeBoardId: string;
  localSaveDir?: string;
  driveFileId?: string;
  driveFileName?: string;
  driveSyncedAt?: string;
  driveSyncedUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFileEnvelope {
  formatVersion: 1;
  app?: 'list-whiteboard';
  exportedAt: string;
  project: Project;
}

export interface WorkspaceState {
  projects: Project[];
  activeProjectId: string;
}

export interface SaveFileHandleLike {
  name: string;
  createWritable: () => Promise<{
    write: (data: string) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

/* ───────────────────────── Constants ───────────────────────── */

const DB_NAME = 'list_whiteboard_db';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_META = 'meta';
const META_ACTIVE_PROJECT_KEY = 'activeProjectId';
const LEGACY_LOCAL_STORAGE_KEY = 'list_whiteboard_workspace_v1';

export const DEFAULT_SHEET_HEIGHT = 1600;

/* ───────────────────────── Factories & Normalizers ───────────────────────── */

export const createId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export const createBoard = (name: string): Board => ({
  id: createId('board'),
  name,
  sheetHeight: DEFAULT_SHEET_HEIGHT,
  data: {
    strokes: [],
    images: [],
    texts: [],
  },
});

export const createProject = (name: string): Project => {
  const firstBoard = createBoard('Доска 1');
  const now = new Date().toISOString();
  return {
    id: createId('proj'),
    name: name.trim() || 'Новый проект',
    boards: [firstBoard],
    activeBoardId: firstBoard.id,
    createdAt: now,
    updatedAt: now,
  };
};

export const normalizeGroupId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return trimmed;
};

const normalizeStrokeTransform = (raw: unknown): StrokeTransform | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;
  const t = raw as Partial<StrokeTransform>;
  if (
    typeof t.x !== 'number' ||
    !Number.isFinite(t.x) ||
    typeof t.y !== 'number' ||
    !Number.isFinite(t.y) ||
    typeof t.width !== 'number' ||
    !Number.isFinite(t.width) ||
    typeof t.height !== 'number' ||
    !Number.isFinite(t.height)
  ) {
    return undefined;
  }

  return {
    x: roundCoord(t.x),
    y: roundCoord(t.y),
    width: Math.max(MIN_STROKE_BOX_SIZE, roundCoord(t.width)),
    height: Math.max(MIN_STROKE_BOX_SIZE, roundCoord(t.height)),
    rotation:
      typeof t.rotation === 'number' && Number.isFinite(t.rotation)
        ? normalizeRotationDeg(t.rotation)
        : 0,
  };
};

export const normalizeStroke = (raw: unknown): StrokeItem | null => {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<StrokeItem> & {
    x?: unknown;
    y?: unknown;
    boxWidth?: unknown;
    boxHeight?: unknown;
    rotation?: unknown;
    layer?: unknown;
    groupId?: unknown;
  };
  if (!Array.isArray(s.points) || s.points.length === 0) return null;

  const points = s.points
    .filter(
      (pt): pt is { x: number; y: number } =>
        Boolean(pt) &&
        typeof pt === 'object' &&
        typeof pt.x === 'number' &&
        Number.isFinite(pt.x) &&
        typeof pt.y === 'number' &&
        Number.isFinite(pt.y)
    )
    .map((pt) => ({ x: roundCoord(pt.x), y: roundCoord(pt.y) }));

  if (points.length === 0) return null;

  const validTool: BrushType =
    s.tool === 'pen' || s.tool === 'marker' || s.tool === 'highlighter' || s.tool === 'eraser'
      ? s.tool
      : 'pen';

  const transform =
    validTool !== 'eraser'
      ? normalizeStrokeTransform(s.transform) ??
        normalizeStrokeTransform({
          x: s.x,
          y: s.y,
          width: s.boxWidth,
          height: s.boxHeight,
          rotation: s.rotation,
        })
      : undefined;

  const resolvedLayer: StrokeLayer | undefined =
    validTool !== 'eraser'
      ? isStrokeLayer(s.layer)
        ? s.layer
        : getDefaultStrokeLayer(validTool)
      : undefined;

  const groupId = validTool !== 'eraser' ? normalizeGroupId(s.groupId) : undefined;

  return {
    id: typeof s.id === 'string' && s.id.trim() ? s.id : createId('stk'),
    points,
    color: typeof s.color === 'string' && s.color.trim() ? s.color : '#18181B',
    width: typeof s.width === 'number' && Number.isFinite(s.width) ? Math.max(1, roundCoord(s.width)) : 3,
    tool: validTool,
    opacity:
      typeof s.opacity === 'number' && Number.isFinite(s.opacity)
        ? Math.min(1, Math.max(0.02, s.opacity))
        : validTool === 'highlighter'
        ? 0.38
        : 1,
    ...(resolvedLayer ? { layer: resolvedLayer } : {}),
    ...(transform ? { transform } : {}),
    ...(groupId ? { groupId } : {}),
  };
};

const isValidBoardThumbnail = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500_000) return false;
  return (
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  );
};

export const normalizeBoard = (raw: unknown, index: number): Board => {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Partial<Board>;
  const data = (b.data && typeof b.data === 'object' ? b.data : {}) as Partial<BoardData>;
  const rawStrokes = Array.isArray(data.strokes) ? data.strokes : [];
  const thumbnail = isValidBoardThumbnail(b.thumbnail) ? b.thumbnail.trim() : undefined;

  return {
    id: typeof b.id === 'string' && b.id.trim() ? b.id : createId('board'),
    name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : `Доска ${index + 1}`,
    ...(thumbnail ? { thumbnail } : {}),
    sheetHeight:
      typeof b.sheetHeight === 'number' && Number.isFinite(b.sheetHeight) && b.sheetHeight >= 600
        ? Math.round(b.sheetHeight)
        : DEFAULT_SHEET_HEIGHT,
    data: {
      strokes: rawStrokes
        .map((item) => normalizeStroke(item))
        .filter((item): item is StrokeItem => item !== null),
      images: Array.isArray(data.images)
        ? data.images
            .map((item) => normalizeImage(item))
            .filter((item): item is ImageItem => item !== null)
        : [],
      texts: Array.isArray(data.texts)
        ? data.texts
            .map((item) => normalizeTextItem(item))
            .filter((item): item is TextItem => item !== null)
        : [],
    },
  };
};

export const normalizeProject = (raw: unknown): Project | null => {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<Project>;
  if (typeof p.name !== 'string' || !p.name.trim() || !Array.isArray(p.boards)) {
    return null;
  }

  const boards =
    p.boards.length > 0
      ? p.boards.map((item, idx) => normalizeBoard(item, idx))
      : [createBoard('Доска 1')];

  const activeBoardId = boards.some((b) => b.id === p.activeBoardId)
    ? (p.activeBoardId as string)
    : boards[0].id;

  const now = new Date().toISOString();

  return {
    id: typeof p.id === 'string' && p.id.trim() ? p.id : createId('proj'),
    name: p.name.trim(),
    boards,
    activeBoardId,
    localSaveDir:
      typeof p.localSaveDir === 'string' && p.localSaveDir.trim()
        ? p.localSaveDir.trim()
        : undefined,
    driveFileId: typeof p.driveFileId === 'string' ? p.driveFileId : undefined,
    driveFileName: typeof p.driveFileName === 'string' ? p.driveFileName : undefined,
    driveSyncedAt: typeof p.driveSyncedAt === 'string' ? p.driveSyncedAt : undefined,
    driveSyncedUpdatedAt:
      typeof p.driveSyncedUpdatedAt === 'string' ? p.driveSyncedUpdatedAt : undefined,
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : now,
    updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : now,
  };
};

/* ───────────────────────── Formatting Helpers ───────────────────────── */

export const formatBoardCount = (count: number): string => {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} доска`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} доски`;
  return `${count} досок`;
};

export const formatProjectCount = (count: number): string => {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} проект`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} проекта`;
  return `${count} проектов`;
};

export const formatImageCount = (count: number): string => {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} картинка`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} картинки`;
  return `${count} картинок`;
};

export const formatProjectUpdatedAt = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Недавно';

  const now = new Date();
  const isSameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const time = date.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });

  if (isSameDay) {
    return `Сегодня, ${time}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) {
    return `Вчера, ${time}`;
  }

  const dayMonth = date.toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'short',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
  return `${dayMonth}, ${time}`;
};

export const countProjectAssets = (
  project: Project
): { boardCount: number; imageCount: number; strokeCount: number; textCount: number } => {
  let imageCount = 0;
  let strokeCount = 0;
  let textCount = 0;
  for (const board of project.boards) {
    imageCount += board.data.images.length;
    strokeCount += board.data.strokes.length;
    textCount += board.data.texts.length;
  }
  return {
    boardCount: project.boards.length,
    imageCount,
    strokeCount,
    textCount,
  };
};

/* ───────────────────────── .board.json Export / Import ───────────────────────── */

export const buildProjectFileName = (projectName: string): string => {
  const safe = projectName
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '')
    .replace(/\s+/g, ' ');
  return `${safe || 'проект'}.board.json`;
};

export const serializeProjectToJson = (
  project: Project,
  options?: { pretty?: boolean }
): { fileName: string; json: string } => {
  const { localSaveDir: _localSaveDir, ...portableProject } = project;
  const payload: ProjectFileEnvelope = {
    formatVersion: 1,
    app: 'list-whiteboard',
    exportedAt: new Date().toISOString(),
    project: portableProject,
  };
  return {
    fileName: buildProjectFileName(project.name),
    json: options?.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload),
  };
};

export const parseProjectFromJsonText = (text: string): Project | null => {
  try {
    const parsed = JSON.parse(text) as Partial<ProjectFileEnvelope> | Partial<Project>;
    const rawProject =
      parsed && typeof parsed === 'object' && 'project' in parsed ? parsed.project : parsed;
    return normalizeProject(rawProject);
  } catch {
    return null;
  }
};

export const triggerJsonDownload = (fileName: string, content: string): void => {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const exportProjectToLocalFile = async (
  project: Project,
  existingHandle?: SaveFileHandleLike
): Promise<{ fileName: string; handle?: SaveFileHandleLike } | null> => {
  const { fileName, json } = serializeProjectToJson(project);

  const win = window as unknown as {
    showSaveFilePicker?: (options: unknown) => Promise<SaveFileHandleLike>;
  };

  if (typeof win.showSaveFilePicker === 'function') {
    try {
      let handle = existingHandle;
      if (!handle) {
        handle = await win.showSaveFilePicker({
          suggestedName: fileName,
          types: [
            {
              description: 'Файл проекта доски (.board.json)',
              accept: { 'application/json': ['.board.json', '.json'] },
            },
          ],
        });
      }

      const writable = await handle.createWritable();
      await writable.write(json);
      await writable.close();
      return { fileName: handle.name || fileName, handle };
    } catch (error: unknown) {
      const errName = error instanceof Error ? error.name : '';
      if (errName === 'AbortError') {
        return null;
      }
      // Fall back to standard browser download when File System Access API is blocked (e.g. iframe)
    }
  }

  triggerJsonDownload(fileName, json);
  return { fileName };
};

export const isProjectJsonFile = (file: File): boolean => {
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith('.board.json') ||
    lower.endsWith('.listboard.json') ||
    lower.endsWith('.json') ||
    file.type === 'application/json'
  );
};

/* ───────────────────────── IndexedDB Storage Engine ───────────────────────── */

let dbPromise: Promise<IDBDatabase> | null = null;

const openProjectsDb = (): Promise<IDBDatabase> => {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB не поддерживается в этом браузере.'));
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      dbPromise = null;
      reject(error);
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Не удалось открыть базу данных IndexedDB.'));
    };

    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('База данных IndexedDB заблокирована другой вкладкой.'));
    };
  });

  return dbPromise;
};

const requestToPromise = <T,>(request: IDBRequest<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Ошибка операции IndexedDB.'));
  });

const waitTransaction = (tx: IDBTransaction): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Ошибка транзакции IndexedDB.'));
    tx.onabort = () => reject(tx.error ?? new Error('Транзакция IndexedDB отменена.'));
  });

const readLegacyLocalStorage = (): WorkspaceState | null => {
  try {
    const raw = localStorage.getItem(LEGACY_LOCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceState>;
    if (!Array.isArray(parsed.projects)) return null;
    const projects = parsed.projects
      .map((item) => normalizeProject(item))
      .filter((item): item is Project => item !== null);
    if (projects.length === 0) return null;
    const activeProjectId = projects.some((p) => p.id === parsed.activeProjectId)
      ? (parsed.activeProjectId as string)
      : projects[0].id;
    return { projects, activeProjectId };
  } catch {
    return null;
  }
};

const clearLegacyLocalStorage = (): void => {
  try {
    localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors
  }
};

const sortProjectsByUpdatedDesc = (projects: Project[]): Project[] =>
  [...projects].sort((a, b) => {
    const tA = Date.parse(a.updatedAt) || 0;
    const tB = Date.parse(b.updatedAt) || 0;
    return tB - tA;
  });

const lastPersistedProjectRefs = new Map<string, Project>();
let lastPersistedActiveProjectId: string | null = null;

export const saveProjectToIndexedDb = async (project: Project): Promise<void> => {
  if (lastPersistedProjectRefs.get(project.id) === project) {
    return;
  }
  const db = await openProjectsDb();
  const tx = db.transaction([STORE_PROJECTS], 'readwrite');
  tx.objectStore(STORE_PROJECTS).put(project);
  await waitTransaction(tx);
  lastPersistedProjectRefs.set(project.id, project);
};

export const saveWorkspaceMetaAndProjects = async (
  projects: Project[],
  activeProjectId?: string
): Promise<void> => {
  const projectsToWrite = projects.filter((p) => lastPersistedProjectRefs.get(p.id) !== p);
  const needActiveMeta = Boolean(
    activeProjectId && activeProjectId !== lastPersistedActiveProjectId
  );

  if (projectsToWrite.length === 0 && !needActiveMeta) {
    return;
  }

  const db = await openProjectsDb();
  const storeNames: string[] = [];
  if (projectsToWrite.length > 0) storeNames.push(STORE_PROJECTS);
  if (needActiveMeta) storeNames.push(STORE_META);

  const tx = db.transaction(storeNames, 'readwrite');
  if (projectsToWrite.length > 0) {
    const projectsStore = tx.objectStore(STORE_PROJECTS);
    for (const project of projectsToWrite) {
      projectsStore.put(project);
    }
  }
  if (needActiveMeta && activeProjectId) {
    tx.objectStore(STORE_META).put({ key: META_ACTIVE_PROJECT_KEY, value: activeProjectId });
  }
  await waitTransaction(tx);

  for (const project of projectsToWrite) {
    lastPersistedProjectRefs.set(project.id, project);
  }
  if (needActiveMeta && activeProjectId) {
    lastPersistedActiveProjectId = activeProjectId;
  }
};

export const saveActiveProjectIdToIndexedDb = async (activeProjectId: string): Promise<void> => {
  if (activeProjectId === lastPersistedActiveProjectId) {
    return;
  }
  const db = await openProjectsDb();
  const tx = db.transaction([STORE_META], 'readwrite');
  tx.objectStore(STORE_META).put({ key: META_ACTIVE_PROJECT_KEY, value: activeProjectId });
  await waitTransaction(tx);
  lastPersistedActiveProjectId = activeProjectId;
};

const buildDirHandleMetaKey = (projectId: string): string => `dirHandle:${projectId}`;

export const saveProjectDirHandleToIndexedDb = async (
  projectId: string,
  handle: unknown
): Promise<void> => {
  const db = await openProjectsDb();
  const tx = db.transaction([STORE_META], 'readwrite');
  tx.objectStore(STORE_META).put({ key: buildDirHandleMetaKey(projectId), value: handle });
  await waitTransaction(tx);
};

export const loadProjectDirHandleFromIndexedDb = async <T,>(
  projectId: string
): Promise<T | null> => {
  const db = await openProjectsDb();
  const tx = db.transaction([STORE_META], 'readonly');
  const record = await requestToPromise<{ key: string; value?: T } | undefined>(
    tx.objectStore(STORE_META).get(buildDirHandleMetaKey(projectId))
  );
  return record?.value ?? null;
};

export const deleteProjectDirHandleFromIndexedDb = async (projectId: string): Promise<void> => {
  const db = await openProjectsDb();
  const tx = db.transaction([STORE_META], 'readwrite');
  tx.objectStore(STORE_META).delete(buildDirHandleMetaKey(projectId));
  await waitTransaction(tx);
};

export const deleteProjectFromIndexedDb = async (
  projectId: string,
  nextActiveProjectId?: string,
  replacementProject?: Project
): Promise<void> => {
  const db = await openProjectsDb();
  const tx = db.transaction([STORE_PROJECTS, STORE_META], 'readwrite');
  const projectsStore = tx.objectStore(STORE_PROJECTS);
  const metaStore = tx.objectStore(STORE_META);
  projectsStore.delete(projectId);
  metaStore.delete(buildDirHandleMetaKey(projectId));
  if (replacementProject) {
    projectsStore.put(replacementProject);
  }
  if (nextActiveProjectId) {
    metaStore.put({ key: META_ACTIVE_PROJECT_KEY, value: nextActiveProjectId });
  }
  await waitTransaction(tx);

  lastPersistedProjectRefs.delete(projectId);
  if (replacementProject) {
    lastPersistedProjectRefs.set(replacementProject.id, replacementProject);
  }
  if (nextActiveProjectId) {
    lastPersistedActiveProjectId = nextActiveProjectId;
  }
};

export const loadWorkspaceFromIndexedDb = async (): Promise<{
  workspace: WorkspaceState;
  migratedFromLocalStorage: boolean;
  storageUnavailable: boolean;
}> => {
  try {
    const db = await openProjectsDb();
    const tx = db.transaction([STORE_PROJECTS, STORE_META], 'readonly');
    const [rawProjects, activeMeta] = await Promise.all([
      requestToPromise<unknown[]>(tx.objectStore(STORE_PROJECTS).getAll()),
      requestToPromise<{ key: string; value?: string } | undefined>(
        tx.objectStore(STORE_META).get(META_ACTIVE_PROJECT_KEY)
      ),
    ]);

    const normalized = rawProjects
      .map((item) => normalizeProject(item))
      .filter((item): item is Project => item !== null);

    if (normalized.length > 0) {
      const sorted = sortProjectsByUpdatedDesc(normalized);
      const savedActiveId = typeof activeMeta?.value === 'string' ? activeMeta.value : '';
      const activeProjectId = sorted.some((p) => p.id === savedActiveId)
        ? savedActiveId
        : sorted[0].id;
      lastPersistedProjectRefs.clear();
      for (const p of sorted) {
        lastPersistedProjectRefs.set(p.id, p);
      }
      lastPersistedActiveProjectId = activeProjectId === savedActiveId ? activeProjectId : null;
      return {
        workspace: { projects: sorted, activeProjectId },
        migratedFromLocalStorage: false,
        storageUnavailable: false,
      };
    }

    // One-time migration from legacy localStorage if IndexedDB is empty
    const legacy = readLegacyLocalStorage();
    if (legacy) {
      const sortedLegacy = sortProjectsByUpdatedDesc(legacy.projects);
      await saveWorkspaceMetaAndProjects(sortedLegacy, legacy.activeProjectId);
      clearLegacyLocalStorage();
      return {
        workspace: { projects: sortedLegacy, activeProjectId: legacy.activeProjectId },
        migratedFromLocalStorage: true,
        storageUnavailable: false,
      };
    }

    // Fresh workspace: create and persist initial project
    const initialProject = createProject('Новый проект');
    await saveWorkspaceMetaAndProjects([initialProject], initialProject.id);
    return {
      workspace: { projects: [initialProject], activeProjectId: initialProject.id },
      migratedFromLocalStorage: false,
      storageUnavailable: false,
    };
  } catch {
    const legacy = readLegacyLocalStorage();
    if (legacy) {
      return {
        workspace: legacy,
        migratedFromLocalStorage: false,
        storageUnavailable: true,
      };
    }
    const initialProject = createProject('Новый проект');
    return {
      workspace: { projects: [initialProject], activeProjectId: initialProject.id },
      migratedFromLocalStorage: false,
      storageUnavailable: true,
    };
  }
};
