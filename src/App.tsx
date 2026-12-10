import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowDown,
  Check,
  ChevronDown,
  Cloud,
  Download,
  FolderInput,
  FolderKanban,
  FolderOpen,
  HardDriveDownload,
  ImagePlus,
  Loader2,
  LogOut,
  MousePointer2,
  Paintbrush,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  Trash2,
  Type,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import {
  cancelGoogleDriveSignIn,
  downloadDriveProject,
  DriveApiError,
  DriveAuthUser,
  DriveProjectFile,
  formatGoogleSignInError,
  getDriveAccessToken,
  hasDriveSession,
  initDriveAuth,
  listDriveProjects,
  signInWithGoogleDrive,
  signOutGoogleDrive,
  uploadProjectJsonToDrive,
} from './googleDrive';
import {
  BoardCanvas,
  BrushConfig,
  BrushControlsBar,
  BrushSettingsByType,
  BrushType,
  DEFAULT_BRUSH_SETTINGS,
  StrokeItem,
  StrokeLayer,
  StrokePoint,
  StrokeStylePatch,
  StrokeTransform,
} from './BoardCanvas';
import {
  eraseStrokesByPath,
  getStrokeMetrics,
  isSelectableStroke,
  resolveStrokeLayer,
  resolveStrokeOpacity,
} from './BoardStrokeObjects';
import {
  createPlacedImageItem,
  extractImageFilesFromClipboard,
  extractImageFilesFromFileList,
  getRotatedImageBounds,
  ImageItem,
  ImageTransform,
  loadImageAssetFromFile,
  normalizeRotationDeg,
} from './BoardImages';
import {
  createTextItemAtPoint,
  DEFAULT_TEXT_STYLE,
  extractTextStyle,
  TextControlsBar,
  TextItem,
  TextStyle,
} from './BoardTexts';
import {
  Board,
  BoardData,
  buildProjectFileName,
  createBoard,
  createId,
  createProject,
  deleteProjectFromIndexedDb,
  exportProjectToLocalFile,
  formatBoardCount,
  formatProjectUpdatedAt,
  isProjectJsonFile,
  loadWorkspaceFromIndexedDb,
  parseProjectFromJsonText,
  Project,
  saveActiveProjectIdToIndexedDb,
  SaveFileHandleLike,
  saveWorkspaceMetaAndProjects,
  serializeProjectToJson,
  WorkspaceState,
} from './projectStorage';
import { BoardsSidebar } from './BoardsSidebar';
import { ProjectsModal, ProjectSyncStatus } from './ProjectsModal';
import { OfflineIndicator, PWAInstallButton } from './PwaInstall';
import {
  clearProjectAutosaveCache,
  clearProjectWebDirHandle,
  formatShortFolderPath,
  getDesktopAutosaveDir,
  isElectronDesktop,
  openDesktopAutosaveDir,
  openDesktopFolder,
  persistProjectFilesToDisk,
  selectProjectSaveFolder,
} from './projectFileSystem';
import {
  applyLinkGroupToBoard,
  applyUnlinkGroupToBoard,
  BoardSelection,
  cleanupSingletonGroupIds,
  deleteSelectedItemsFromBoard,
  EMPTY_BOARD_SELECTION,
  getSelectionCount,
  pruneSelectionToBoard,
  translateSelectedItemsOnBoard,
} from './boardMultiSelection';
import {
  BOARD_CLIPBOARD_MIME,
  BoardClipboardPayload,
  createClipboardPayloadFromSelection,
  DUPLICATE_OFFSET_PX,
  getBoardClipboardHtmlFallback,
  getBoardClipboardPlainTextFallback,
  instantiateClonedBoardObjects,
} from './boardClipboard';
import {
  applyInlineFormatToActiveEditor,
  getActiveEditorElement,
  InlineFormatState,
  insertPastedContentAtSelection,
  isInlineApplicablePatch,
  readAsyncClipboardPayload,
  readInlineFormatState,
} from './richTextEditor';
import {
  computePastedTextBlockWidth,
  ParsedClipboardTextResult,
  parseClipboardForRichText,
  parseClipboardStrings,
} from './richTextPaste';

export type { Board, BoardData, ImageItem, Project, StrokeItem, TextItem };

interface ToastMessage {
  id: string;
  text: string;
  tone: 'neutral' | 'success' | 'error';
  linkUrl?: string;
  linkLabel?: string;
}

type ActiveTool = 'cursor' | 'brush' | 'text';

interface BoardSnapshot {
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
}

interface BoardHistory {
  past: BoardSnapshot[];
  future: BoardSnapshot[];
}

const SHEET_GROW_STEP = 800;
const AUTO_EXPAND_THRESHOLD = 180;
const MAX_HISTORY_STEPS = 100;
const AUTOSAVE_DEBOUNCE_MS = 1000;
const SHEET_GROW_AUTOSAVE_DEBOUNCE_MS = 2600;

const createBootstrapWorkspace = (): WorkspaceState => {
  const initialProject = createProject('Новый проект');
  return { projects: [initialProject], activeProjectId: initialProject.id };
};

/* ───────────────────────── Main Application ───────────────────────── */

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceState>(createBootstrapWorkspace);
  const [isHydrated, setIsHydrated] = useState(false);
  const [isSavingProject, setIsSavingProject] = useState(false);
  const [justSavedProject, setJustSavedProject] = useState(false);
  const isDesktopApp = useMemo(() => isElectronDesktop(), []);
  const [autosaveDir, setAutosaveDir] = useState<string | null>(null);
  const [projectsModalOpen, setProjectsModalOpen] = useState(false);
  const [projectsModalTab, setProjectsModalTab] = useState<'local' | 'drive'>('local');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeTool, setActiveTool] = useState<ActiveTool>('cursor');

  // Brush tool state
  const [brushType, setBrushType] = useState<BrushType>('pen');
  const [brushSettings, setBrushSettings] = useState<BrushSettingsByType>(DEFAULT_BRUSH_SETTINGS);
  const [brushBarCollapsed, setBrushBarCollapsed] = useState(false);

  // Stroke, image & text selection + multi-selection + sheet drag-and-drop state
  const [selectedStrokeId, setSelectedStrokeId] = useState<string | null>(null);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [multiSelection, setMultiSelection] = useState<BoardSelection>(EMPTY_BOARD_SELECTION);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [inlineFormatState, setInlineFormatState] = useState<InlineFormatState | null>(null);
  const [defaultTextStyle, setDefaultTextStyle] = useState<TextStyle>(DEFAULT_TEXT_STYLE);
  const [isDragOverSheet, setIsDragOverSheet] = useState(false);

  // Per-board Undo / Redo history
  const [boardHistories, setBoardHistories] = useState<Record<string, BoardHistory>>({});

  // Menus & inline editing state
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [editingBoardId, setEditingBoardId] = useState<string | null>(null);
  const [editingBoardName, setEditingBoardName] = useState('');
  const [editingTopBoard, setEditingTopBoard] = useState(false);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState('');
  const [confirmDeleteBoardId, setConfirmDeleteBoardId] = useState<string | null>(null);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);

  // Google Drive state
  const [googleUser, setGoogleUser] = useState<DriveAuthUser | null>(null);
  const [hasDriveToken, setHasDriveToken] = useState(false);
  const [driveTokenNeedsRefresh, setDriveTokenNeedsRefresh] = useState(false);
  const [isSigningInDrive, setIsSigningInDrive] = useState(false);
  const [driveAuthError, setDriveAuthError] = useState<string | null>(null);
  const [isUploadingDrive, setIsUploadingDrive] = useState(false);
  const [driveModalMode, setDriveModalMode] = useState<'none' | 'auth' | 'overwrite'>('none');
  const [driveFiles, setDriveFiles] = useState<DriveProjectFile[]>([]);
  const [isLoadingDriveFiles, setIsLoadingDriveFiles] = useState(false);
  const [driveFilesError, setDriveFilesError] = useState<string | null>(null);
  const [openingDriveFileId, setOpeningDriveFileId] = useState<string | null>(null);
  const [driveConflict, setDriveConflict] = useState<{
    downloaded: Project;
    existing: Project;
  } | null>(null);

  // Notifications
  const [toast, setToast] = useState<ToastMessage | null>(null);

  // Refs
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef<number>(0);
  const storageWarningShownRef = useRef<boolean>(false);
  const boardScrollPositionsRef = useRef<Record<string, number>>({});
  const lastAutoExpandAtRef = useRef<number>(0);
  const toastTimerRef = useRef<number | null>(null);
  const savedIndicatorTimerRef = useRef<number | null>(null);
  const autosaveTimerRef = useRef<number | null>(null);
  const lastSavedProjectsRef = useRef<Map<string, Project>>(new Map());
  const lastSavedActiveIdRef = useRef<string | null>(null);
  const savedFileHandlesRef = useRef<Record<string, SaveFileHandleLike>>({});
  const pendingDriveActionRef = useRef<
    | { type: 'none' }
    | { type: 'sync'; mode?: 'create' | 'overwrite' }
    | { type: 'open'; file: DriveProjectFile }
  >({ type: 'none' });
  const workspaceRef = useRef<WorkspaceState>(workspace);
  workspaceRef.current = workspace;
  const isHydratedRef = useRef<boolean>(isHydrated);
  isHydratedRef.current = isHydrated;
  const boardHistoriesRef = useRef<Record<string, BoardHistory>>(boardHistories);
  boardHistoriesRef.current = boardHistories;
  const selectedStrokeIdRef = useRef<string | null>(selectedStrokeId);
  selectedStrokeIdRef.current = selectedStrokeId;
  const selectedImageIdRef = useRef<string | null>(selectedImageId);
  selectedImageIdRef.current = selectedImageId;
  const selectedTextIdRef = useRef<string | null>(selectedTextId);
  selectedTextIdRef.current = selectedTextId;
  const multiSelectionRef = useRef<BoardSelection>(multiSelection);
  multiSelectionRef.current = multiSelection;
  const editingTextIdRef = useRef<string | null>(editingTextId);
  editingTextIdRef.current = editingTextId;
  const activeToolRef = useRef<ActiveTool>(activeTool);
  activeToolRef.current = activeTool;
  const brushTypeRef = useRef<BrushType>(brushType);
  brushTypeRef.current = brushType;
  const editingBoardNameRef = useRef<string>(editingBoardName);
  editingBoardNameRef.current = editingBoardName;
  const defaultTextStyleRef = useRef<TextStyle>(defaultTextStyle);
  defaultTextStyleRef.current = defaultTextStyle;
  const textDraftRef = useRef<{ textId: string; content: string; richHtml?: string } | null>(null);
  const pendingNewTextIdRef = useRef<string | null>(null);
  const strokeStyleSessionRef = useRef<{
    boardId: string;
    strokeId: string;
    sessionKey: string;
  } | null>(null);
  const flushActiveTextDraftForSaveRef = useRef<() => void>(() => {});
  const finalizeActiveTextRef = useRef<() => void>(() => {});
  const boardClipboardRef = useRef<BoardClipboardPayload | null>(null);
  const pendingCopyTokenRef = useRef<string | null>(null);
  const lastNativePasteAtRef = useRef<number>(0);

  const activeProject = useMemo(
    () =>
      workspace.projects.find((p) => p.id === workspace.activeProjectId) ??
      workspace.projects[0],
    [workspace]
  );

  const activeBoard = useMemo(
    () =>
      activeProject.boards.find((b) => b.id === activeProject.activeBoardId) ??
      activeProject.boards[0],
    [activeProject]
  );

  const activeProjectSyncStatus: ProjectSyncStatus = useMemo(() => {
    if (isUploadingDrive) return 'saving';
    if (
      activeProject.driveFileId &&
      activeProject.driveSyncedUpdatedAt &&
      activeProject.driveSyncedUpdatedAt === activeProject.updatedAt
    ) {
      return 'synced';
    }
    return 'unsynced';
  }, [
    activeProject.driveFileId,
    activeProject.driveSyncedUpdatedAt,
    activeProject.updatedAt,
    isUploadingDrive,
  ]);

  const showToast = useCallback(
    (
      text: string,
      tone: ToastMessage['tone'] = 'neutral',
      link?: { url: string; label: string }
    ) => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({
        id: createId('toast'),
        text,
        tone,
        linkUrl: link?.url,
        linkLabel: link?.label,
      });
      toastTimerRef.current = window.setTimeout(
        () => {
          setToast(null);
        },
        tone === 'error' ? 7500 : 4500
      );
    },
    []
  );

  const flushDirtyProjectsToIndexedDb = useCallback(
    async (state: WorkspaceState): Promise<boolean> => {
      const dirtyProjects: Project[] = [];
      for (const project of state.projects) {
        if (lastSavedProjectsRef.current.get(project.id) !== project) {
          dirtyProjects.push(project);
        }
      }
      const activeIdChanged = lastSavedActiveIdRef.current !== state.activeProjectId;

      if (dirtyProjects.length === 0 && !activeIdChanged) {
        return true;
      }

      try {
        if (dirtyProjects.length > 0) {
          await saveWorkspaceMetaAndProjects(
            dirtyProjects,
            activeIdChanged ? state.activeProjectId : undefined
          );
          for (const project of dirtyProjects) {
            lastSavedProjectsRef.current.set(project.id, project);
            void persistProjectFilesToDisk(project, { mode: 'autosave' });
          }
          if (activeIdChanged) {
            lastSavedActiveIdRef.current = state.activeProjectId;
          }
        } else if (activeIdChanged) {
          await saveActiveProjectIdToIndexedDb(state.activeProjectId);
          lastSavedActiveIdRef.current = state.activeProjectId;
        }
        storageWarningShownRef.current = false;
        return true;
      } catch {
        if (!storageWarningShownRef.current) {
          storageWarningShownRef.current = true;
          showToast(
            'Не удалось сохранить изменения в IndexedDB. Экспортируйте проект в .board.json.',
            'error'
          );
        }
        return false;
      }
    },
    [showToast]
  );

  // Resolve Electron autosave directory path on startup
  useEffect(() => {
    if (!isDesktopApp) return;
    let cancelled = false;
    void getDesktopAutosaveDir().then((dirPath) => {
      if (!cancelled && dirPath) {
        setAutosaveDir(dirPath);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isDesktopApp]);

  // Hydrate all projects from IndexedDB on startup (with automatic localStorage migration)
  useEffect(() => {
    let cancelled = false;
    let deferredBackupTimer: number | null = null;

    void (async () => {
      const result = await loadWorkspaceFromIndexedDb();
      if (cancelled) return;

      const snapshotMap = new Map<string, Project>();
      for (const project of result.workspace.projects) {
        snapshotMap.set(project.id, project);
      }
      lastSavedProjectsRef.current = snapshotMap;
      lastSavedActiveIdRef.current = result.workspace.activeProjectId;

      workspaceRef.current = result.workspace;
      setWorkspace(result.workspace);
      isHydratedRef.current = true;
      setIsHydrated(true);

      if (isDesktopApp) {
        deferredBackupTimer = window.setTimeout(() => {
          deferredBackupTimer = null;
          if (cancelled) return;
          for (const project of workspaceRef.current.projects) {
            void persistProjectFilesToDisk(project, {
              mode: 'autosave',
              skipProjectFolder: true,
            });
          }
        }, 2500);
      }

      if (result.storageUnavailable) {
        showToast(
          'IndexedDB недоступна в этом режиме браузера. Используйте экспорт в .board.json.',
          'error'
        );
      }
    })();

    return () => {
      cancelled = true;
      if (deferredBackupTimer !== null) {
        window.clearTimeout(deferredBackupTimer);
      }
    };
  }, [isDesktopApp, showToast]);

  // Debounced autosave to IndexedDB whenever projects or active project meaningfully change
  useEffect(() => {
    if (!isHydrated) return;

    let hasContentChange = lastSavedActiveIdRef.current !== workspace.activeProjectId;
    let hasAnyDirty = hasContentChange;

    if (!hasContentChange) {
      for (const project of workspace.projects) {
        const lastSaved = lastSavedProjectsRef.current.get(project.id);
        if (lastSaved !== project) {
          hasAnyDirty = true;
          if (!lastSaved || lastSaved.updatedAt !== project.updatedAt) {
            hasContentChange = true;
            break;
          }
        }
      }
    }

    if (!hasAnyDirty) return;

    if (autosaveTimerRef.current) {
      window.clearTimeout(autosaveTimerRef.current);
    }

    const delayMs = hasContentChange ? AUTOSAVE_DEBOUNCE_MS : SHEET_GROW_AUTOSAVE_DEBOUNCE_MS;

    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      void flushDirtyProjectsToIndexedDb(workspaceRef.current);
    }, delayMs);

    return () => {
      if (autosaveTimerRef.current) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
  }, [workspace, isHydrated, flushDirtyProjectsToIndexedDb]);

  // Best-effort flush on tab hide / page unload so recent edits are persisted
  useEffect(() => {
    const flushNow = () => {
      if (!isHydratedRef.current) return;
      flushActiveTextDraftForSaveRef.current();
      if (autosaveTimerRef.current) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      void flushDirtyProjectsToIndexedDb(workspaceRef.current);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushNow();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', flushNow);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', flushNow);
    };
  }, [flushDirtyProjectsToIndexedDb]);

  const handleManualSaveProject = useCallback(async () => {
    if (!isHydratedRef.current) return;

    flushActiveTextDraftForSaveRef.current();

    if (autosaveTimerRef.current) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }

    const current = workspaceRef.current;
    const currentActive =
      current.projects.find((p) => p.id === current.activeProjectId) ?? current.projects[0];
    if (!currentActive) return;

    const now = new Date().toISOString();
    const keepSyncedTimestamp =
      Boolean(currentActive.driveFileId) &&
      Boolean(currentActive.driveSyncedUpdatedAt) &&
      currentActive.driveSyncedUpdatedAt === currentActive.updatedAt;
    const updatedActive: Project = {
      ...currentActive,
      updatedAt: now,
      driveSyncedUpdatedAt: keepSyncedTimestamp ? now : currentActive.driveSyncedUpdatedAt,
    };
    const nextWorkspace: WorkspaceState = {
      ...current,
      projects: current.projects.map((p) => (p.id === updatedActive.id ? updatedActive : p)),
    };

    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    setIsSavingProject(true);

    try {
      await saveWorkspaceMetaAndProjects([updatedActive], updatedActive.id);
      lastSavedProjectsRef.current.set(updatedActive.id, updatedActive);
      lastSavedActiveIdRef.current = updatedActive.id;
      storageWarningShownRef.current = false;

      const diskResult = await persistProjectFilesToDisk(updatedActive, {
        mode: 'manual',
        existingFileHandle: savedFileHandlesRef.current[updatedActive.id],
      });

      if (savedIndicatorTimerRef.current) {
        window.clearTimeout(savedIndicatorTimerRef.current);
      }
      setJustSavedProject(true);
      savedIndicatorTimerRef.current = window.setTimeout(() => {
        setJustSavedProject(false);
      }, 1600);

      if (diskResult.folderSaved && diskResult.folderPath) {
        showToast(
          `Проект «${updatedActive.name}» сохранён в папку «${formatShortFolderPath(
            diskResult.folderPath
          )}»`,
          'success'
        );
      } else if (updatedActive.localSaveDir && diskResult.folderError) {
        showToast(
          `Проект сохранён локально, но не удалось записать в папку: ${diskResult.folderError}`,
          'error'
        );
      } else if (isDesktopApp && !diskResult.autosaveOk) {
        showToast(
          `Проект сохранён локально, но автосохранение на диск не удалось: ${
            diskResult.autosaveError ?? ''
          }`,
          'error'
        );
      } else if (isDesktopApp) {
        showToast(`Проект «${updatedActive.name}» сохранён (включая автосохранение)`, 'success');
      } else {
        showToast(`Проект «${updatedActive.name}» сохранён`, 'success');
      }
    } catch {
      showToast(
        'Не удалось сохранить проект в IndexedDB. Попробуйте экспорт в .board.json.',
        'error'
      );
    } finally {
      setIsSavingProject(false);
    }
  }, [isDesktopApp, showToast]);

  const handleSelectProjectFolder = useCallback(
    async (targetProjectId?: string) => {
      flushActiveTextDraftForSaveRef.current();
      const current = workspaceRef.current;
      const resolvedId = targetProjectId ?? current.activeProjectId;
      const targetProject = current.projects.find((p) => p.id === resolvedId);
      if (!targetProject) return;

      const outcome = await selectProjectSaveFolder(
        targetProject,
        savedFileHandlesRef.current[targetProject.id]
      );

      if (outcome.status === 'canceled') return;

      if (outcome.status === 'error') {
        showToast(outcome.error, 'error');
        return;
      }

      if (outcome.status === 'fallback_exported') {
        if (outcome.fileHandle) {
          savedFileHandlesRef.current[targetProject.id] = outcome.fileHandle;
        }
        showToast(
          `Выбор папки недоступен в этом браузере — проект сохранён в файл ${outcome.fileName}`,
          'success'
        );
        return;
      }

      const latestWorkspace = workspaceRef.current;
      const latestProject = latestWorkspace.projects.find((p) => p.id === targetProject.id);
      if (!latestProject) return;

      const updatedProject: Project = {
        ...latestProject,
        localSaveDir: outcome.folderPath,
      };
      const nextWorkspace: WorkspaceState = {
        ...latestWorkspace,
        projects: latestWorkspace.projects.map((p) =>
          p.id === updatedProject.id ? updatedProject : p
        ),
      };

      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);

      try {
        await saveWorkspaceMetaAndProjects([updatedProject]);
        lastSavedProjectsRef.current.set(updatedProject.id, updatedProject);
      } catch {
        // Autosave fallback will retry IndexedDB persistence
      }

      const diskResult = await persistProjectFilesToDisk(updatedProject, {
        mode: 'manual',
      });

      if (diskResult.folderSaved) {
        showToast(
          `Папка сохранения: ${formatShortFolderPath(outcome.folderPath)}`,
          'success'
        );
      } else {
        showToast(
          `Папка выбрана, но не удалось записать файл: ${
            diskResult.folderError ?? 'ошибка записи'
          }`,
          'error'
        );
      }
    },
    [showToast]
  );

  const handleClearProjectFolder = useCallback(
    async (targetProjectId: string) => {
      const latestWorkspace = workspaceRef.current;
      const target = latestWorkspace.projects.find((p) => p.id === targetProjectId);
      if (!target || !target.localSaveDir) return;

      const { localSaveDir: _removed, ...restProject } = target;
      const updatedProject: Project = restProject;
      const nextWorkspace: WorkspaceState = {
        ...latestWorkspace,
        projects: latestWorkspace.projects.map((p) =>
          p.id === targetProjectId ? updatedProject : p
        ),
      };

      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
      void clearProjectWebDirHandle(targetProjectId);

      try {
        await saveWorkspaceMetaAndProjects([updatedProject]);
        lastSavedProjectsRef.current.set(updatedProject.id, updatedProject);
      } catch {
        // Autosave fallback will retry
      }

      showToast('Папка сохранения отвязана');
    },
    [showToast]
  );

  const handleOpenAutosaveDir = useCallback(async () => {
    const res = await openDesktopAutosaveDir();
    if (res.path) {
      setAutosaveDir(res.path);
    }
    if (!res.ok) {
      showToast(res.error || 'Не удалось открыть папку автосохранений.', 'error');
    }
  }, [showToast]);

  const handleOpenProjectFolder = useCallback(
    async (dirPath: string) => {
      const res = await openDesktopFolder(dirPath);
      if (!res.ok) {
        showToast(res.error || 'Не удалось открыть папку проекта.', 'error');
      }
    },
    [showToast]
  );

  // Initialize Google Drive auth listener and restore persisted session
  useEffect(() => {
    const unsubscribe = initDriveAuth((user, hasAuthorizedAccount) => {
      setGoogleUser(user);
      setHasDriveToken(hasAuthorizedAccount);
      if (!hasAuthorizedAccount) {
        setDriveTokenNeedsRefresh(false);
      } else if (getDriveAccessToken()) {
        setDriveTokenNeedsRefresh(false);
      }
    });
    return () => unsubscribe();
  }, []);

  // Close project dropdown on outside click or Escape
  useEffect(() => {
    if (!projectMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(event.target as Node)) {
        setProjectMenuOpen(false);
        setEditingProjectId(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProjectMenuOpen(false);
        setEditingProjectId(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [projectMenuOpen]);

  // Restore scroll position and reset image selection when switching boards
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const saved = boardScrollPositionsRef.current[activeBoard.id] ?? 0;
    container.scrollTop = saved;
  }, [activeBoard.id]);

  useEffect(() => {
    setSelectedStrokeId(null);
    setSelectedImageId(null);
    multiSelectionRef.current = EMPTY_BOARD_SELECTION;
    setMultiSelection(EMPTY_BOARD_SELECTION);
    finalizeActiveTextRef.current();
  }, [activeBoard.id]);

  useEffect(() => {
    if (activeTool !== 'cursor') {
      setSelectedStrokeId(null);
      setSelectedImageId(null);
      if (activeTool === 'brush') {
        multiSelectionRef.current = EMPTY_BOARD_SELECTION;
        setMultiSelection(EMPTY_BOARD_SELECTION);
      } else if (getSelectionCount(multiSelectionRef.current) >= 2) {
        multiSelectionRef.current = EMPTY_BOARD_SELECTION;
        setMultiSelection(EMPTY_BOARD_SELECTION);
      }
    }
    if (activeTool === 'brush') {
      finalizeActiveTextRef.current();
    }
  }, [activeTool]);

  /* ───────────────────────── Drawing, Brush & Per-Board Undo/Redo ───────────────────────── */

  const activeBrushConfig = brushSettings[brushType];
  const activeBoardHistory = boardHistories[activeBoard.id];
  const canUndo = Boolean(activeBoardHistory && activeBoardHistory.past.length > 0);
  const canRedo = Boolean(activeBoardHistory && activeBoardHistory.future.length > 0);

  const handleUpdateBrushConfig = useCallback((patch: Partial<BrushConfig>) => {
    const currentType = brushTypeRef.current;
    setBrushSettings((prev) => {
      const current = prev[currentType];
      const changed = (Object.keys(patch) as Array<keyof BrushConfig>).some(
        (key) => current[key] !== patch[key]
      );
      if (!changed) return prev;
      return {
        ...prev,
        [currentType]: {
          ...current,
          ...patch,
        },
      };
    });
  }, []);

  const handleToggleBrushBarCollapsed = useCallback(() => {
    setBrushBarCollapsed((prev) => !prev);
  }, []);

  const applyBoardSnapshotSync = useCallback(
    (
      projectId: string,
      boardId: string,
      snapshot: BoardSnapshot,
      minSheetHeight?: number
    ) => {
      const currentWorkspace = workspaceRef.current;
      const now = new Date().toISOString();
      const nextWorkspace: WorkspaceState = {
        ...currentWorkspace,
        projects: currentWorkspace.projects.map((p) =>
          p.id === projectId
            ? {
                ...p,
                updatedAt: now,
                boards: p.boards.map((b) =>
                  b.id === boardId
                    ? {
                        ...b,
                        sheetHeight:
                          typeof minSheetHeight === 'number' && minSheetHeight > b.sheetHeight
                            ? Math.ceil(minSheetHeight / 100) * 100
                            : b.sheetHeight,
                        data: {
                          ...b.data,
                          strokes: snapshot.strokes,
                          images: snapshot.images,
                          texts: snapshot.texts,
                        },
                      }
                    : b
                ),
              }
            : p
        ),
      };
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
    },
    []
  );

  const commitBoardMutation = useCallback(
    (
      targetProjectId: string,
      targetBoardId: string,
      buildNext: (
        board: Board
      ) => {
        strokes?: StrokeItem[];
        images?: ImageItem[];
        texts?: TextItem[];
        minSheetHeight?: number;
      } | null
    ) => {
      const currentWorkspace = workspaceRef.current;
      const project = currentWorkspace.projects.find((p) => p.id === targetProjectId);
      const board = project?.boards.find((b) => b.id === targetBoardId);
      if (!project || !board) return false;

      const result = buildNext(board);
      if (!result) return false;

      const prevSnapshot: BoardSnapshot = {
        strokes: board.data.strokes,
        images: board.data.images,
        texts: board.data.texts,
      };
      const nextSnapshot: BoardSnapshot = {
        strokes: result.strokes ?? board.data.strokes,
        images: result.images ?? board.data.images,
        texts: result.texts ?? board.data.texts,
      };

      const prevHistories = boardHistoriesRef.current;
      const currentEntry = prevHistories[board.id] ?? { past: [], future: [] };
      const nextPast = [...currentEntry.past, prevSnapshot].slice(-MAX_HISTORY_STEPS);

      const nextHistories: Record<string, BoardHistory> = {
        ...prevHistories,
        [board.id]: {
          past: nextPast,
          future: [],
        },
      };
      strokeStyleSessionRef.current = null;
      boardHistoriesRef.current = nextHistories;
      setBoardHistories(nextHistories);
      applyBoardSnapshotSync(project.id, board.id, nextSnapshot, result.minSheetHeight);
      return true;
    },
    [applyBoardSnapshotSync]
  );

  const getActiveIds = useCallback(() => {
    const currentWorkspace = workspaceRef.current;
    const project =
      currentWorkspace.projects.find((p) => p.id === currentWorkspace.activeProjectId) ??
      currentWorkspace.projects[0];
    const board =
      project.boards.find((b) => b.id === project.activeBoardId) ?? project.boards[0];
    return { project, board };
  }, []);

  const handleCommitStroke = useCallback(
    (stroke: StrokeItem) => {
      const { project, board } = getActiveIds();
      const bounds = getStrokeMetrics(stroke).worldBounds;
      commitBoardMutation(project.id, board.id, (b) => ({
        strokes: [...b.data.strokes, stroke],
        minSheetHeight: Math.ceil(bounds.maxY + 160),
      }));
    },
    [commitBoardMutation, getActiveIds]
  );

  const setMultiSelectionSync = useCallback((next: BoardSelection) => {
    multiSelectionRef.current = next;
    setMultiSelection(next);
  }, []);

  const handleEraseStrokes = useCallback(
    (eraserPoints: StrokePoint[], eraserWidth: number) => {
      const { project, board } = getActiveIds();
      let nextStrokeList: StrokeItem[] | null = null;
      const mutated = commitBoardMutation(project.id, board.id, (b) => {
        const result = eraseStrokesByPath(b.data.strokes, eraserPoints, eraserWidth);
        if (!result.changed) return null;
        const cleaned = cleanupSingletonGroupIds(result.strokes, b.data.images, b.data.texts);
        nextStrokeList = cleaned.strokes;
        return cleaned;
      });
      if (mutated && nextStrokeList) {
        if (
          selectedStrokeIdRef.current &&
          !(nextStrokeList as StrokeItem[]).some((s) => s.id === selectedStrokeIdRef.current)
        ) {
          setSelectedStrokeId(null);
        }
        const latestBoard = getActiveIds().board;
        setMultiSelectionSync(
          pruneSelectionToBoard(
            multiSelectionRef.current,
            latestBoard.data.strokes,
            latestBoard.data.images,
            latestBoard.data.texts
          )
        );
      }
    },
    [commitBoardMutation, getActiveIds, setMultiSelectionSync]
  );

  const handleCommitStrokeTransform = useCallback(
    (strokeId: string, nextTransform: StrokeTransform) => {
      const { project, board } = getActiveIds();
      commitBoardMutation(project.id, board.id, (b) => {
        const existing = b.data.strokes.find((s) => s.id === strokeId);
        if (!existing || !isSelectableStroke(existing)) return null;
        const currentTransform = getStrokeMetrics(existing).transform;
        const normalizedRotation = normalizeRotationDeg(nextTransform.rotation);
        const existingRotation = normalizeRotationDeg(currentTransform.rotation);
        if (
          currentTransform.x === nextTransform.x &&
          currentTransform.y === nextTransform.y &&
          currentTransform.width === nextTransform.width &&
          currentTransform.height === nextTransform.height &&
          existingRotation === normalizedRotation
        ) {
          return null;
        }
        const committedTransform: StrokeTransform = {
          ...nextTransform,
          rotation: normalizedRotation,
        };
        const bounds = getRotatedImageBounds(committedTransform);
        return {
          strokes: b.data.strokes.map((s) =>
            s.id === strokeId ? { ...s, transform: committedTransform } : s
          ),
          minSheetHeight: Math.ceil(bounds.maxY + 160),
        };
      });
    },
    [commitBoardMutation, getActiveIds]
  );

  const handleDeleteStroke = useCallback(
    (strokeId: string) => {
      const { project, board } = getActiveIds();
      const deleted = commitBoardMutation(project.id, board.id, (b) => {
        if (!b.data.strokes.some((s) => s.id === strokeId)) return null;
        const nextStrokes = b.data.strokes.filter((s) => s.id !== strokeId);
        return cleanupSingletonGroupIds(nextStrokes, b.data.images, b.data.texts);
      });
      if (deleted) {
        if (selectedStrokeIdRef.current === strokeId) {
          setSelectedStrokeId(null);
        }
        if (multiSelectionRef.current.strokeIds.includes(strokeId)) {
          setMultiSelectionSync({
            ...multiSelectionRef.current,
            strokeIds: multiSelectionRef.current.strokeIds.filter((id) => id !== strokeId),
          });
        }
      }
    },
    [commitBoardMutation, getActiveIds, setMultiSelectionSync]
  );

  const handleUpdateStrokeStyle = useCallback(
    (strokeId: string, patch: StrokeStylePatch, sessionKey?: string) => {
      const { project, board } = getActiveIds();
      const existing = board.data.strokes.find((s) => s.id === strokeId);
      if (!existing || !isSelectableStroke(existing)) return;

      const currentOpacity = resolveStrokeOpacity(existing);
      const currentLayer = resolveStrokeLayer(existing);

      const nextColor =
        typeof patch.color === 'string' && patch.color.trim()
          ? patch.color.trim()
          : existing.color;
      const nextOpacity =
        typeof patch.opacity === 'number' && Number.isFinite(patch.opacity)
          ? Math.min(1, Math.max(0.05, Math.round(patch.opacity * 100) / 100))
          : currentOpacity;
      const nextLayer: StrokeLayer = patch.layer ?? currentLayer;

      if (
        nextColor === existing.color &&
        Math.abs(nextOpacity - currentOpacity) < 1e-4 &&
        nextLayer === currentLayer
      ) {
        return;
      }

      const activeSession = strokeStyleSessionRef.current;
      const isContinuingSession =
        Boolean(sessionKey) &&
        activeSession !== null &&
        activeSession.boardId === board.id &&
        activeSession.strokeId === strokeId &&
        activeSession.sessionKey === sessionKey;

      if (isContinuingSession) {
        const nextStrokes = board.data.strokes.map((s) =>
          s.id === strokeId
            ? { ...s, color: nextColor, opacity: nextOpacity, layer: nextLayer }
            : s
        );
        applyBoardSnapshotSync(project.id, board.id, {
          strokes: nextStrokes,
          images: board.data.images,
          texts: board.data.texts,
        });
        return;
      }

      const mutated = commitBoardMutation(project.id, board.id, (b) => {
        const target = b.data.strokes.find((s) => s.id === strokeId);
        if (!target || !isSelectableStroke(target)) return null;
        return {
          strokes: b.data.strokes.map((s) =>
            s.id === strokeId
              ? { ...s, color: nextColor, opacity: nextOpacity, layer: nextLayer }
              : s
          ),
        };
      });

      if (mutated && sessionKey) {
        strokeStyleSessionRef.current = {
          boardId: board.id,
          strokeId,
          sessionKey,
        };
      }
    },
    [applyBoardSnapshotSync, commitBoardMutation, getActiveIds]
  );

  const handleMoveStrokeLayer = useCallback(
    (strokeId: string, direction: 'forward' | 'backward') => {
      const { project, board } = getActiveIds();
      commitBoardMutation(project.id, board.id, (b) => {
        const idx = b.data.strokes.findIndex((s) => s.id === strokeId);
        if (idx < 0) return null;
        const current = b.data.strokes[idx];
        if (!isSelectableStroke(current)) return null;
        const activeLayer = resolveStrokeLayer(current);
        const step = direction === 'forward' ? 1 : -1;
        let targetIdx = idx + step;
        while (
          targetIdx >= 0 &&
          targetIdx < b.data.strokes.length &&
          (!isSelectableStroke(b.data.strokes[targetIdx]) ||
            resolveStrokeLayer(b.data.strokes[targetIdx]) !== activeLayer)
        ) {
          targetIdx += step;
        }
        if (targetIdx < 0 || targetIdx >= b.data.strokes.length) return null;
        const nextStrokes = [...b.data.strokes];
        const [moved] = nextStrokes.splice(idx, 1);
        nextStrokes.splice(targetIdx, 0, moved);
        return { strokes: nextStrokes };
      });
    },
    [commitBoardMutation, getActiveIds]
  );

  const handleCommitImageTransform = useCallback(
    (imageId: string, nextTransform: ImageTransform) => {
      const { project, board } = getActiveIds();
      commitBoardMutation(project.id, board.id, (b) => {
        const existing = b.data.images.find((img) => img.id === imageId);
        if (!existing) return null;
        const normalizedRotation = normalizeRotationDeg(nextTransform.rotation);
        const existingRotation = normalizeRotationDeg(existing.rotation ?? 0);
        if (
          existing.x === nextTransform.x &&
          existing.y === nextTransform.y &&
          existing.width === nextTransform.width &&
          existing.height === nextTransform.height &&
          existingRotation === normalizedRotation
        ) {
          return null;
        }
        const committedTransform: ImageTransform = {
          ...nextTransform,
          rotation: normalizedRotation,
        };
        const bounds = getRotatedImageBounds(committedTransform);
        return {
          images: b.data.images.map((img) =>
            img.id === imageId ? { ...img, ...committedTransform } : img
          ),
          minSheetHeight: Math.ceil(bounds.maxY + 160),
        };
      });
    },
    [commitBoardMutation, getActiveIds]
  );

  const handleDeleteImage = useCallback(
    (imageId: string) => {
      const { project, board } = getActiveIds();
      const deleted = commitBoardMutation(project.id, board.id, (b) => {
        if (!b.data.images.some((img) => img.id === imageId)) return null;
        const nextImages = b.data.images.filter((img) => img.id !== imageId);
        return cleanupSingletonGroupIds(b.data.strokes, nextImages, b.data.texts);
      });
      if (deleted) {
        if (selectedImageIdRef.current === imageId) {
          setSelectedImageId(null);
        }
        if (multiSelectionRef.current.imageIds.includes(imageId)) {
          setMultiSelectionSync({
            ...multiSelectionRef.current,
            imageIds: multiSelectionRef.current.imageIds.filter((id) => id !== imageId),
          });
        }
      }
    },
    [commitBoardMutation, getActiveIds, setMultiSelectionSync]
  );

  const handleMoveImageLayer = useCallback(
    (imageId: string, direction: 'forward' | 'backward') => {
      const { project, board } = getActiveIds();
      commitBoardMutation(project.id, board.id, (b) => {
        const idx = b.data.images.findIndex((img) => img.id === imageId);
        if (idx < 0) return null;
        const targetIdx = direction === 'forward' ? idx + 1 : idx - 1;
        if (targetIdx < 0 || targetIdx >= b.data.images.length) return null;
        const nextImages = [...b.data.images];
        const [moved] = nextImages.splice(idx, 1);
        nextImages.splice(targetIdx, 0, moved);
        return { images: nextImages };
      });
    },
    [commitBoardMutation, getActiveIds]
  );

  const setSelectedTextIdSync = useCallback((id: string | null) => {
    selectedTextIdRef.current = id;
    setSelectedTextId(id);
  }, []);

  const setEditingTextIdSync = useCallback((id: string | null) => {
    editingTextIdRef.current = id;
    setEditingTextId(id);
    if (id === null) {
      setInlineFormatState(null);
    }
  }, []);

  const handleTextDraftChange = useCallback(
    (textId: string, draftContent: string, draftRichHtml?: string) => {
      textDraftRef.current = { textId, content: draftContent, richHtml: draftRichHtml };
    },
    []
  );

  const findBoardOwningText = useCallback((textId: string) => {
    const currentWorkspace = workspaceRef.current;
    for (const project of currentWorkspace.projects) {
      for (const board of project.boards) {
        const text = board.data.texts.find((t) => t.id === textId);
        if (text) return { project, board, text };
      }
    }
    return null;
  }, []);

  const commitTextContent = useCallback(
    (
      textId: string,
      nextContent: string,
      options: {
        exitEditing: boolean;
        pruneIfEmpty: boolean;
        deselectIfPruned?: boolean;
        richHtml?: string;
      }
    ) => {
      if (textDraftRef.current?.textId === textId && options.exitEditing) {
        textDraftRef.current = null;
      }

      const owner = findBoardOwningText(textId);
      const isPendingNew = pendingNewTextIdRef.current === textId;
      const nextRichHtml = options.richHtml && options.richHtml.trim() ? options.richHtml : undefined;
      const isEmpty = nextContent.trim().length === 0 && !nextRichHtml;

      const applyContentPatch = (t: TextItem): TextItem => {
        if (nextRichHtml) {
          return { ...t, content: nextContent, richHtml: nextRichHtml };
        }
        const { richHtml: _removed, ...rest } = t;
        return { ...rest, content: nextContent };
      };

      if (owner) {
        const { project, board, text } = owner;

        if (isPendingNew) {
          if (isEmpty) {
            if (options.pruneIfEmpty) {
              pendingNewTextIdRef.current = null;
              applyBoardSnapshotSync(project.id, board.id, {
                strokes: board.data.strokes,
                images: board.data.images,
                texts: board.data.texts.filter((t) => t.id !== textId),
              });
              if (options.deselectIfPruned && selectedTextIdRef.current === textId) {
                setSelectedTextIdSync(null);
              }
            }
          } else {
            // First non-empty commit of a newly created text block: record one clean Undo step
            pendingNewTextIdRef.current = null;
            const prevSnapshot: BoardSnapshot = {
              strokes: board.data.strokes,
              images: board.data.images,
              texts: board.data.texts.filter((t) => t.id !== textId),
            };
            const nextSnapshot: BoardSnapshot = {
              strokes: board.data.strokes,
              images: board.data.images,
              texts: board.data.texts.map((t) => (t.id === textId ? applyContentPatch(t) : t)),
            };
            const prevHistories = boardHistoriesRef.current;
            const currentEntry = prevHistories[board.id] ?? { past: [], future: [] };
            const nextHistories: Record<string, BoardHistory> = {
              ...prevHistories,
              [board.id]: {
                past: [...currentEntry.past, prevSnapshot].slice(-MAX_HISTORY_STEPS),
                future: [],
              },
            };
            boardHistoriesRef.current = nextHistories;
            setBoardHistories(nextHistories);
            applyBoardSnapshotSync(project.id, board.id, nextSnapshot);
          }
        } else if (isEmpty && options.pruneIfEmpty) {
          commitBoardMutation(project.id, board.id, (b) => {
            if (!b.data.texts.some((t) => t.id === textId)) return null;
            const nextTexts = b.data.texts.filter((t) => t.id !== textId);
            return cleanupSingletonGroupIds(b.data.strokes, b.data.images, nextTexts);
          });
          if (options.deselectIfPruned && selectedTextIdRef.current === textId) {
            setSelectedTextIdSync(null);
          }
        } else if (
          text.content !== nextContent ||
          (text.richHtml ?? '') !== (nextRichHtml ?? '')
        ) {
          commitBoardMutation(project.id, board.id, (b) => ({
            texts: b.data.texts.map((t) => (t.id === textId ? applyContentPatch(t) : t)),
          }));
        }
      } else if (isPendingNew) {
        pendingNewTextIdRef.current = null;
      }

      if (options.exitEditing && editingTextIdRef.current === textId) {
        setEditingTextIdSync(null);
      }
    },
    [
      applyBoardSnapshotSync,
      commitBoardMutation,
      findBoardOwningText,
      setEditingTextIdSync,
      setSelectedTextIdSync,
    ]
  );

  const finalizeTextById = useCallback(
    (textId: string, options?: { deselectIfPruned?: boolean }) => {
      const owner = findBoardOwningText(textId);
      const hasDraft = textDraftRef.current?.textId === textId;
      const effectiveContent = hasDraft
        ? textDraftRef.current!.content
        : owner?.text.content ?? '';
      const effectiveRichHtml = hasDraft ? textDraftRef.current!.richHtml : owner?.text.richHtml;
      commitTextContent(textId, effectiveContent, {
        exitEditing: true,
        pruneIfEmpty: true,
        deselectIfPruned: options?.deselectIfPruned ?? false,
        richHtml: effectiveRichHtml,
      });
    },
    [commitTextContent, findBoardOwningText]
  );

  const finalizeActiveText = useCallback(() => {
    const ids = new Set<string>();
    if (editingTextIdRef.current) ids.add(editingTextIdRef.current);
    if (selectedTextIdRef.current) ids.add(selectedTextIdRef.current);
    if (pendingNewTextIdRef.current) ids.add(pendingNewTextIdRef.current);
    if (textDraftRef.current) ids.add(textDraftRef.current.textId);

    for (const id of ids) {
      finalizeTextById(id, { deselectIfPruned: false });
    }
    textDraftRef.current = null;
    pendingNewTextIdRef.current = null;
    setSelectedTextIdSync(null);
    setEditingTextIdSync(null);
  }, [finalizeTextById, setEditingTextIdSync, setSelectedTextIdSync]);

  const flushActiveTextDraftForSave = useCallback(() => {
    const draft = textDraftRef.current;
    if (!draft) return;
    const owner = findBoardOwningText(draft.textId);
    if (!owner) {
      textDraftRef.current = null;
      return;
    }
    const isPendingNew = pendingNewTextIdRef.current === draft.textId;
    if (isPendingNew && draft.content.trim().length === 0 && !draft.richHtml) {
      return;
    }
    if (
      isPendingNew ||
      owner.text.content !== draft.content ||
      (owner.text.richHtml ?? '') !== (draft.richHtml ?? '')
    ) {
      commitTextContent(draft.textId, draft.content, {
        exitEditing: false,
        pruneIfEmpty: false,
        richHtml: draft.richHtml,
      });
    }
  }, [commitTextContent, findBoardOwningText]);

  finalizeActiveTextRef.current = finalizeActiveText;
  flushActiveTextDraftForSaveRef.current = flushActiveTextDraftForSave;

  const handleSelectText = useCallback(
    (textId: string | null) => {
      const prevEditingId = editingTextIdRef.current;
      if (prevEditingId && prevEditingId !== textId) {
        finalizeTextById(prevEditingId);
      }
      const prevSelectedId = selectedTextIdRef.current;
      if (prevSelectedId && prevSelectedId !== textId && prevSelectedId !== prevEditingId) {
        finalizeTextById(prevSelectedId);
      }
      setSelectedTextIdSync(textId);
      if (textId !== editingTextIdRef.current) {
        setEditingTextIdSync(null);
      }
      if (textId !== null) {
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        setMultiSelectionSync({ strokeIds: [], imageIds: [], textIds: [textId] });
        const owner = findBoardOwningText(textId);
        if (owner) {
          setDefaultTextStyle(extractTextStyle(owner.text));
        }
      } else if (
        !selectedStrokeIdRef.current &&
        !selectedImageIdRef.current &&
        getSelectionCount(multiSelectionRef.current) <= 1
      ) {
        setMultiSelectionSync(EMPTY_BOARD_SELECTION);
      }
    },
    [
      finalizeTextById,
      findBoardOwningText,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
    ]
  );

  const handleStartEditText = useCallback(
    (textId: string | null) => {
      const prevEditingId = editingTextIdRef.current;
      if (prevEditingId && prevEditingId !== textId) {
        finalizeTextById(prevEditingId, { deselectIfPruned: true });
      }
      if (textId !== null) {
        const prevSelectedId = selectedTextIdRef.current;
        if (prevSelectedId && prevSelectedId !== textId && prevSelectedId !== prevEditingId) {
          finalizeTextById(prevSelectedId);
        }
        const owner = findBoardOwningText(textId);
        if (!owner) {
          setEditingTextIdSync(null);
          return;
        }
        textDraftRef.current = {
          textId,
          content: owner.text.content,
          richHtml: owner.text.richHtml,
        };
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        setSelectedTextIdSync(textId);
        setMultiSelectionSync({ strokeIds: [], imageIds: [], textIds: [textId] });
        setDefaultTextStyle(extractTextStyle(owner.text));
      }
      setEditingTextIdSync(textId);
    },
    [
      finalizeTextById,
      findBoardOwningText,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
    ]
  );

  const handleSelectImage = useCallback(
    (imageId: string | null) => {
      if (imageId !== null) {
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        if (selectedTextIdRef.current !== null || editingTextIdRef.current !== null) {
          handleSelectText(null);
        }
        selectedImageIdRef.current = imageId;
        setSelectedImageId(imageId);
        setMultiSelectionSync({ strokeIds: [], imageIds: [imageId], textIds: [] });
      } else {
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        if (
          !selectedStrokeIdRef.current &&
          !selectedTextIdRef.current &&
          getSelectionCount(multiSelectionRef.current) <= 1
        ) {
          setMultiSelectionSync(EMPTY_BOARD_SELECTION);
        }
      }
    },
    [handleSelectText, setMultiSelectionSync]
  );

  const handleSelectStroke = useCallback(
    (strokeId: string | null) => {
      if (strokeId !== null) {
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        if (selectedTextIdRef.current !== null || editingTextIdRef.current !== null) {
          handleSelectText(null);
        }
        selectedStrokeIdRef.current = strokeId;
        setSelectedStrokeId(strokeId);
        setMultiSelectionSync({ strokeIds: [strokeId], imageIds: [], textIds: [] });
      } else {
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        if (
          !selectedImageIdRef.current &&
          !selectedTextIdRef.current &&
          getSelectionCount(multiSelectionRef.current) <= 1
        ) {
          setMultiSelectionSync(EMPTY_BOARD_SELECTION);
        }
      }
    },
    [handleSelectText, setMultiSelectionSync]
  );

  const handleSetMultiSelection = useCallback(
    (rawNext: BoardSelection) => {
      const isSoleActiveText =
        rawNext.strokeIds.length === 0 &&
        rawNext.imageIds.length === 0 &&
        rawNext.textIds.length === 1 &&
        (rawNext.textIds[0] === editingTextIdRef.current ||
          rawNext.textIds[0] === selectedTextIdRef.current);

      if (
        !isSoleActiveText &&
        (editingTextIdRef.current !== null ||
          selectedTextIdRef.current !== null ||
          pendingNewTextIdRef.current !== null)
      ) {
        finalizeActiveText();
      }

      const { board } = getActiveIds();
      const next = pruneSelectionToBoard(
        rawNext,
        board.data.strokes,
        board.data.images,
        board.data.texts
      );
      const count = getSelectionCount(next);

      if (count === 0) {
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        setSelectedTextIdSync(null);
        setEditingTextIdSync(null);
        setMultiSelectionSync(EMPTY_BOARD_SELECTION);
        return;
      }

      if (count === 1) {
        if (next.strokeIds.length === 1) {
          handleSelectStroke(next.strokeIds[0]);
        } else if (next.imageIds.length === 1) {
          handleSelectImage(next.imageIds[0]);
        } else if (next.textIds.length === 1) {
          handleSelectText(next.textIds[0]);
        }
        return;
      }

      selectedStrokeIdRef.current = null;
      setSelectedStrokeId(null);
      selectedImageIdRef.current = null;
      setSelectedImageId(null);
      setSelectedTextIdSync(null);
      setEditingTextIdSync(null);
      setMultiSelectionSync(next);
    },
    [
      finalizeActiveText,
      getActiveIds,
      handleSelectImage,
      handleSelectStroke,
      handleSelectText,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
    ]
  );

  const handleCommitGroupMove = useCallback(
    (targetSelection: BoardSelection, dx: number, dy: number) => {
      const { project, board } = getActiveIds();
      commitBoardMutation(project.id, board.id, (b) =>
        translateSelectedItemsOnBoard(
          targetSelection,
          dx,
          dy,
          b.data.strokes,
          b.data.images,
          b.data.texts
        )
      );
    },
    [commitBoardMutation, getActiveIds]
  );

  const handleGroupSelected = useCallback(() => {
    const currentSel = multiSelectionRef.current;
    if (getSelectionCount(currentSel) < 2) return;
    const { project, board } = getActiveIds();
    const newGroupId = createId('grp');
    commitBoardMutation(project.id, board.id, (b) =>
      applyLinkGroupToBoard(
        currentSel,
        newGroupId,
        b.data.strokes,
        b.data.images,
        b.data.texts
      )
    );
  }, [commitBoardMutation, getActiveIds]);

  const handleUngroupSelected = useCallback(() => {
    const currentSel = multiSelectionRef.current;
    if (getSelectionCount(currentSel) < 2) return;
    const { project, board } = getActiveIds();
    commitBoardMutation(project.id, board.id, (b) =>
      applyUnlinkGroupToBoard(currentSel, b.data.strokes, b.data.images, b.data.texts)
    );
  }, [commitBoardMutation, getActiveIds]);

  const handleDeleteSelected = useCallback(() => {
    const currentSel = multiSelectionRef.current;
    if (getSelectionCount(currentSel) === 0) return;

    if (editingTextIdRef.current || pendingNewTextIdRef.current) {
      finalizeActiveText();
    }

    const { project, board } = getActiveIds();
    const deleted = commitBoardMutation(project.id, board.id, (b) =>
      deleteSelectedItemsFromBoard(
        currentSel,
        b.data.strokes,
        b.data.images,
        b.data.texts
      )
    );
    if (deleted) {
      selectedStrokeIdRef.current = null;
      setSelectedStrokeId(null);
      selectedImageIdRef.current = null;
      setSelectedImageId(null);
      setSelectedTextIdSync(null);
      setEditingTextIdSync(null);
      setMultiSelectionSync(EMPTY_BOARD_SELECTION);
    }
  }, [
    commitBoardMutation,
    finalizeActiveText,
    getActiveIds,
    setEditingTextIdSync,
    setMultiSelectionSync,
    setSelectedTextIdSync,
  ]);

  const getActiveSheetWidth = useCallback((): number => {
    const scroller = scrollContainerRef.current;
    const surface = scroller?.querySelector<HTMLElement>('[data-board-surface="true"]');
    return surface?.clientWidth || scroller?.clientWidth || 1000;
  }, []);

  const getEffectiveBoardSelection = useCallback((): BoardSelection => {
    const multi = multiSelectionRef.current;
    if (getSelectionCount(multi) > 0) return multi;
    if (selectedStrokeIdRef.current) {
      return { strokeIds: [selectedStrokeIdRef.current], imageIds: [], textIds: [] };
    }
    if (selectedImageIdRef.current) {
      return { strokeIds: [], imageIds: [selectedImageIdRef.current], textIds: [] };
    }
    if (selectedTextIdRef.current) {
      return { strokeIds: [], imageIds: [], textIds: [selectedTextIdRef.current] };
    }
    return EMPTY_BOARD_SELECTION;
  }, []);

  const duplicateSelectionOnActiveBoard = useCallback(
    (targetSelection: BoardSelection): boolean => {
      const { project, board } = getActiveIds();
      const pruned = pruneSelectionToBoard(
        targetSelection,
        board.data.strokes,
        board.data.images,
        board.data.texts
      );
      const snapshot = createClipboardPayloadFromSelection({
        selection: pruned,
        strokes: board.data.strokes,
        images: board.data.images,
        texts: board.data.texts,
        sourceBoardId: board.id,
      });
      if (!snapshot) return false;

      const cloned = instantiateClonedBoardObjects(snapshot, {
        offsetX: DUPLICATE_OFFSET_PX,
        offsetY: DUPLICATE_OFFSET_PX,
        sheetWidth: getActiveSheetWidth(),
      });
      if (!cloned) return false;

      const mutated = commitBoardMutation(project.id, board.id, (b) => ({
        strokes:
          cloned.strokes.length > 0 ? [...b.data.strokes, ...cloned.strokes] : b.data.strokes,
        images:
          cloned.images.length > 0 ? [...b.data.images, ...cloned.images] : b.data.images,
        texts: cloned.texts.length > 0 ? [...b.data.texts, ...cloned.texts] : b.data.texts,
        minSheetHeight: cloned.minSheetHeight,
      }));

      if (mutated) {
        handleSetMultiSelection(cloned.selection);
      }
      return mutated;
    },
    [commitBoardMutation, getActiveIds, getActiveSheetWidth, handleSetMultiSelection]
  );

  const handleDuplicateStroke = useCallback(
    (strokeId: string) => {
      duplicateSelectionOnActiveBoard({ strokeIds: [strokeId], imageIds: [], textIds: [] });
    },
    [duplicateSelectionOnActiveBoard]
  );

  const handleDuplicateImage = useCallback(
    (imageId: string) => {
      duplicateSelectionOnActiveBoard({ strokeIds: [], imageIds: [imageId], textIds: [] });
    },
    [duplicateSelectionOnActiveBoard]
  );

  const handleDuplicateText = useCallback(
    (textId: string) => {
      const owner = findBoardOwningText(textId);
      if (!owner) return;

      const isEditingThis = editingTextIdRef.current === textId;
      const isPendingThis = pendingNewTextIdRef.current === textId;
      const hasDraftForThis = textDraftRef.current?.textId === textId;

      if (isEditingThis || isPendingThis || hasDraftForThis) {
        const effectiveContent = hasDraftForThis
          ? textDraftRef.current!.content
          : owner.text.content;
        const effectiveRichHtml = hasDraftForThis
          ? textDraftRef.current!.richHtml
          : owner.text.richHtml;
        if (isPendingThis && effectiveContent.trim().length === 0 && !effectiveRichHtml) {
          pendingNewTextIdRef.current = null;
        }
        commitTextContent(textId, effectiveContent, {
          exitEditing: true,
          pruneIfEmpty: false,
          richHtml: effectiveRichHtml,
        });
      }

      duplicateSelectionOnActiveBoard({ strokeIds: [], imageIds: [], textIds: [textId] });
    },
    [commitTextContent, duplicateSelectionOnActiveBoard, findBoardOwningText]
  );

  const handleDuplicateSelected = useCallback(() => {
    const sel = getEffectiveBoardSelection();
    if (getSelectionCount(sel) === 0) return;
    if (editingTextIdRef.current || pendingNewTextIdRef.current) {
      finalizeActiveText();
    }
    duplicateSelectionOnActiveBoard(sel);
  }, [duplicateSelectionOnActiveBoard, finalizeActiveText, getEffectiveBoardSelection]);

  const handleCopySelectedObjects = useCallback((): BoardClipboardPayload | null => {
    if (activeToolRef.current !== 'cursor') return null;
    if (editingTextIdRef.current !== null) return null;

    const { board } = getActiveIds();
    const sel = pruneSelectionToBoard(
      getEffectiveBoardSelection(),
      board.data.strokes,
      board.data.images,
      board.data.texts
    );
    const payload = createClipboardPayloadFromSelection({
      selection: sel,
      strokes: board.data.strokes,
      images: board.data.images,
      texts: board.data.texts,
      sourceBoardId: board.id,
    });
    if (!payload) return null;

    boardClipboardRef.current = payload;
    return payload;
  }, [getActiveIds, getEffectiveBoardSelection]);

  const handlePasteBoardClipboard = useCallback((): boolean => {
    if (activeToolRef.current !== 'cursor') return false;
    if (editingTextIdRef.current !== null) return false;

    const payload = boardClipboardRef.current;
    if (!payload) return false;

    const { project, board } = getActiveIds();
    const nextStep =
      payload.lastPasteBoardId === board.id ? payload.pasteCountOnBoard + 1 : 1;

    const cloned = instantiateClonedBoardObjects(payload, {
      offsetX: DUPLICATE_OFFSET_PX * nextStep,
      offsetY: DUPLICATE_OFFSET_PX * nextStep,
      sheetWidth: getActiveSheetWidth(),
    });
    if (!cloned) return false;

    const mutated = commitBoardMutation(project.id, board.id, (b) => ({
      strokes:
        cloned.strokes.length > 0 ? [...b.data.strokes, ...cloned.strokes] : b.data.strokes,
      images:
        cloned.images.length > 0 ? [...b.data.images, ...cloned.images] : b.data.images,
      texts: cloned.texts.length > 0 ? [...b.data.texts, ...cloned.texts] : b.data.texts,
      minSheetHeight: cloned.minSheetHeight,
    }));

    if (mutated) {
      payload.lastPasteBoardId = board.id;
      payload.pasteCountOnBoard = nextStep;
      handleSetMultiSelection(cloned.selection);
    }
    return mutated;
  }, [commitBoardMutation, getActiveIds, getActiveSheetWidth, handleSetMultiSelection]);

  const handleCreateTextAtPoint = useCallback(
    (point: { x: number; y: number }, sheetWidth: number) => {
      const prevIds = new Set<string>();
      if (editingTextIdRef.current) prevIds.add(editingTextIdRef.current);
      if (selectedTextIdRef.current) prevIds.add(selectedTextIdRef.current);
      if (pendingNewTextIdRef.current) prevIds.add(pendingNewTextIdRef.current);
      for (const id of prevIds) {
        finalizeTextById(id);
      }

      const { project, board } = getActiveIds();
      const newItem = createTextItemAtPoint(point, sheetWidth, defaultTextStyleRef.current);
      applyBoardSnapshotSync(
        project.id,
        board.id,
        {
          strokes: board.data.strokes,
          images: board.data.images,
          texts: [...board.data.texts, newItem],
        },
        newItem.y + 180
      );
      pendingNewTextIdRef.current = newItem.id;
      textDraftRef.current = { textId: newItem.id, content: '' };
      selectedStrokeIdRef.current = null;
      setSelectedStrokeId(null);
      selectedImageIdRef.current = null;
      setSelectedImageId(null);
      setSelectedTextIdSync(newItem.id);
      setEditingTextIdSync(newItem.id);
      setMultiSelectionSync({ strokeIds: [], imageIds: [], textIds: [newItem.id] });
    },
    [
      applyBoardSnapshotSync,
      finalizeTextById,
      getActiveIds,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
    ]
  );

  const handleCommitTextContent = useCallback(
    (textId: string, nextContent: string, exitEditing: boolean, nextRichHtml?: string) => {
      commitTextContent(textId, nextContent, {
        exitEditing,
        pruneIfEmpty: exitEditing,
        deselectIfPruned: exitEditing,
        richHtml: nextRichHtml,
      });
    },
    [commitTextContent]
  );

  const handlePasteExternalTextToBoard = useCallback(
    (parsed: ParsedClipboardTextResult) => {
      const { project, board } = getActiveIds();
      const scroller = scrollContainerRef.current;
      const surface = scroller?.querySelector<HTMLElement>('[data-board-surface="true"]');
      const sheetWidth = surface?.clientWidth || scroller?.clientWidth || 1000;
      const style = defaultTextStyleRef.current;

      const width = computePastedTextBlockWidth(parsed, sheetWidth);
      const anchorX = sheetWidth / 2;
      const anchorY = (scroller?.scrollTop ?? 0) + (scroller?.clientHeight ?? 700) / 2;

      const approxCharsPerLine = Math.max(8, Math.floor((width - 24) / Math.max(6, style.fontSize * 0.56)));
      const visualLines = parsed.plainText
        .split('\n')
        .reduce((acc, line) => acc + Math.max(1, Math.ceil(line.length / approxCharsPerLine)), 0);
      const estHeight = Math.max(
        48,
        Math.round(visualLines * style.fontSize * style.lineHeight + (parsed.richHtml ? 48 : 20))
      );

      const x = Math.round(Math.max(16, Math.min(sheetWidth - width - 16, anchorX - width / 2)) * 10) / 10;
      const y = Math.round(Math.max(24, anchorY - Math.min(estHeight / 2, 220)) * 10) / 10;

      const newItem: TextItem = {
        id: createId('txt'),
        content: parsed.plainText,
        ...(parsed.richHtml ? { richHtml: parsed.richHtml } : {}),
        x,
        y,
        width,
        ...style,
      };

      const mutated = commitBoardMutation(project.id, board.id, (b) => ({
        texts: [...b.data.texts, newItem],
        minSheetHeight: Math.ceil(y + estHeight + 180),
      }));

      if (mutated) {
        if (activeToolRef.current === 'brush') {
          setActiveTool('cursor');
        }
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        setEditingTextIdSync(null);
        setSelectedTextIdSync(newItem.id);
        setMultiSelectionSync({ strokeIds: [], imageIds: [], textIds: [newItem.id] });
      }
    },
    [
      commitBoardMutation,
      getActiveIds,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
    ]
  );

  const handleCommitTextTransform = useCallback(
    (textId: string, nextGeom: { x: number; y: number; width: number }) => {
      const initialOwner = findBoardOwningText(textId);
      if (!initialOwner) return;

      const isPendingNew = pendingNewTextIdRef.current === textId;
      const hasDraft = textDraftRef.current?.textId === textId;
      const effectiveContent = hasDraft
        ? textDraftRef.current!.content
        : initialOwner.text.content;
      const effectiveRichHtml = hasDraft
        ? textDraftRef.current!.richHtml
        : initialOwner.text.richHtml;

      if (isPendingNew && effectiveContent.trim().length === 0 && !effectiveRichHtml) {
        const { project, board, text } = initialOwner;
        if (
          text.x === nextGeom.x &&
          text.y === nextGeom.y &&
          text.width === nextGeom.width
        ) {
          return;
        }
        applyBoardSnapshotSync(
          project.id,
          board.id,
          {
            strokes: board.data.strokes,
            images: board.data.images,
            texts: board.data.texts.map((t) =>
              t.id === textId ? { ...t, ...nextGeom } : t
            ),
          },
          nextGeom.y + 180
        );
        return;
      }

      if (
        isPendingNew ||
        initialOwner.text.content !== effectiveContent ||
        (initialOwner.text.richHtml ?? '') !== (effectiveRichHtml ?? '')
      ) {
        commitTextContent(textId, effectiveContent, {
          exitEditing: false,
          pruneIfEmpty: false,
          richHtml: effectiveRichHtml,
        });
      }

      const owner = findBoardOwningText(textId);
      if (!owner) return;
      commitBoardMutation(owner.project.id, owner.board.id, (b) => {
        const existing = b.data.texts.find((t) => t.id === textId);
        if (!existing) return null;
        if (
          existing.x === nextGeom.x &&
          existing.y === nextGeom.y &&
          existing.width === nextGeom.width
        ) {
          return null;
        }
        return {
          texts: b.data.texts.map((t) =>
            t.id === textId ? { ...t, ...nextGeom } : t
          ),
          minSheetHeight: nextGeom.y + 180,
        };
      });
    },
    [applyBoardSnapshotSync, commitBoardMutation, commitTextContent, findBoardOwningText]
  );

  const handleUpdateTextStyle = useCallback(
    (patch: Partial<TextStyle>) => {
      // If editing a text block and a text fragment is selected, apply B/I/U/S or color inline
      const activeEditId = editingTextIdRef.current;
      if (activeEditId && isInlineApplicablePatch(patch as Record<string, unknown>)) {
        const inlineResult = applyInlineFormatToActiveEditor(activeEditId, {
          bold: patch.bold,
          italic: patch.italic,
          underline: patch.underline,
          strikethrough: patch.strikethrough,
          color: patch.color,
        });
        if (inlineResult) {
          textDraftRef.current = {
            textId: activeEditId,
            content: inlineResult.content,
            richHtml: inlineResult.richHtml,
          };
          setInlineFormatState(inlineResult.inlineState);
          commitTextContent(activeEditId, inlineResult.content, {
            exitEditing: false,
            pruneIfEmpty: false,
            richHtml: inlineResult.richHtml,
          });
          return;
        }
      }

      setDefaultTextStyle((prev) => {
        const next = { ...prev, ...patch };
        defaultTextStyleRef.current = next;
        return next;
      });
      const targetId = selectedTextIdRef.current;
      if (!targetId) return;
      const initialOwner = findBoardOwningText(targetId);
      if (!initialOwner) return;

      const isPendingNew = pendingNewTextIdRef.current === targetId;
      const hasDraft = textDraftRef.current?.textId === targetId;
      const effectiveContent = hasDraft
        ? textDraftRef.current!.content
        : initialOwner.text.content;
      const effectiveRichHtml = hasDraft
        ? textDraftRef.current!.richHtml
        : initialOwner.text.richHtml;

      if (isPendingNew && effectiveContent.trim().length === 0 && !effectiveRichHtml) {
        const { project, board, text } = initialOwner;
        const changed = (Object.keys(patch) as Array<keyof TextStyle>).some(
          (key) => text[key] !== patch[key]
        );
        if (!changed) return;
        applyBoardSnapshotSync(project.id, board.id, {
          strokes: board.data.strokes,
          images: board.data.images,
          texts: board.data.texts.map((t) =>
            t.id === targetId ? { ...t, ...patch } : t
          ),
        });
        return;
      }

      if (
        isPendingNew ||
        initialOwner.text.content !== effectiveContent ||
        (initialOwner.text.richHtml ?? '') !== (effectiveRichHtml ?? '')
      ) {
        commitTextContent(targetId, effectiveContent, {
          exitEditing: false,
          pruneIfEmpty: false,
          richHtml: effectiveRichHtml,
        });
      }

      const owner = findBoardOwningText(targetId);
      if (!owner) return;
      commitBoardMutation(owner.project.id, owner.board.id, (b) => {
        const existing = b.data.texts.find((t) => t.id === targetId);
        if (!existing) return null;
        const changed = (Object.keys(patch) as Array<keyof TextStyle>).some(
          (key) => existing[key] !== patch[key]
        );
        if (!changed) return null;
        return {
          texts: b.data.texts.map((t) =>
            t.id === targetId ? { ...t, ...patch } : t
          ),
        };
      });
    },
    [applyBoardSnapshotSync, commitBoardMutation, commitTextContent, findBoardOwningText]
  );

  const handleDeleteText = useCallback(
    (textId: string) => {
      if (textDraftRef.current?.textId === textId) {
        textDraftRef.current = null;
      }
      const owner = findBoardOwningText(textId);
      if (!owner) return;

      if (pendingNewTextIdRef.current === textId) {
        pendingNewTextIdRef.current = null;
        applyBoardSnapshotSync(owner.project.id, owner.board.id, {
          strokes: owner.board.data.strokes,
          images: owner.board.data.images,
          texts: owner.board.data.texts.filter((t) => t.id !== textId),
        });
        if (selectedTextIdRef.current === textId) setSelectedTextIdSync(null);
        if (editingTextIdRef.current === textId) setEditingTextIdSync(null);
        if (multiSelectionRef.current.textIds.includes(textId)) {
          setMultiSelectionSync({
            ...multiSelectionRef.current,
            textIds: multiSelectionRef.current.textIds.filter((id) => id !== textId),
          });
        }
        return;
      }

      const deleted = commitBoardMutation(owner.project.id, owner.board.id, (b) => {
        if (!b.data.texts.some((t) => t.id === textId)) return null;
        const nextTexts = b.data.texts.filter((t) => t.id !== textId);
        return cleanupSingletonGroupIds(b.data.strokes, b.data.images, nextTexts);
      });
      if (deleted) {
        if (selectedTextIdRef.current === textId) setSelectedTextIdSync(null);
        if (editingTextIdRef.current === textId) setEditingTextIdSync(null);
        if (multiSelectionRef.current.textIds.includes(textId)) {
          setMultiSelectionSync({
            ...multiSelectionRef.current,
            textIds: multiSelectionRef.current.textIds.filter((id) => id !== textId),
          });
        }
      }
    },
    [
      applyBoardSnapshotSync,
      commitBoardMutation,
      findBoardOwningText,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
    ]
  );

  const handleRequestExpandSheet = useCallback(
    (minHeight: number) => {
      const { project, board } = getActiveIds();
      if (minHeight <= board.sheetHeight) return;
      const targetHeight = Math.ceil(minHeight / 100) * 100;
      const currentWorkspace = workspaceRef.current;
      const nextWorkspace: WorkspaceState = {
        ...currentWorkspace,
        projects: currentWorkspace.projects.map((p) =>
          p.id === project.id
            ? {
                ...p,
                boards: p.boards.map((b) =>
                  b.id === board.id && targetHeight > b.sheetHeight
                    ? { ...b, sheetHeight: targetHeight }
                    : b
                ),
              }
            : p
        ),
      };
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
    },
    [getActiveIds]
  );

  const handleInsertImageFiles = useCallback(
    async (files: File[], dropPoint?: { x: number; y: number }) => {
      if (files.length === 0) return;

      const { project, board } = getActiveIds();
      const targetProjectId = project.id;
      const targetBoardId = board.id;

      const scroller = scrollContainerRef.current;
      const surface = scroller?.querySelector<HTMLElement>('[data-board-surface="true"]');
      const sheetWidth = surface?.clientWidth || scroller?.clientWidth || 1000;
      const anchorX = dropPoint ? dropPoint.x : sheetWidth / 2;
      const anchorY = dropPoint
        ? dropPoint.y
        : (scroller?.scrollTop ?? 0) + (scroller?.clientHeight ?? 700) / 2;

      const loaded: ImageItem[] = [];
      let failedCount = 0;

      for (let i = 0; i < files.length; i += 1) {
        try {
          const asset = await loadImageAssetFromFile(files[i]);
          loaded.push(
            createPlacedImageItem(asset, {
              sheetWidth,
              anchorX,
              anchorY,
              cascadeIndex: loaded.length,
            })
          );
        } catch {
          failedCount += 1;
        }
      }

      if (loaded.length > 0) {
        const requiredHeight = Math.max(...loaded.map((img) => img.y + img.height + 160));
        commitBoardMutation(targetProjectId, targetBoardId, (b) => ({
          images: [...b.data.images, ...loaded],
          minSheetHeight: requiredHeight,
        }));

        // Select the newly inserted image(s) if the user is still on that board
        const currentActive = getActiveIds();
        if (currentActive.project.id === targetProjectId && currentActive.board.id === targetBoardId) {
          setActiveTool('cursor');
          if (loaded.length >= 2) {
            selectedStrokeIdRef.current = null;
            setSelectedStrokeId(null);
            selectedImageIdRef.current = null;
            setSelectedImageId(null);
            setSelectedTextIdSync(null);
            setEditingTextIdSync(null);
            setMultiSelectionSync({
              strokeIds: [],
              imageIds: loaded.map((img) => img.id),
              textIds: [],
            });
          } else {
            const singleId = loaded[loaded.length - 1].id;
            selectedStrokeIdRef.current = null;
            setSelectedStrokeId(null);
            setSelectedTextIdSync(null);
            setEditingTextIdSync(null);
            selectedImageIdRef.current = singleId;
            setSelectedImageId(singleId);
            setMultiSelectionSync({
              strokeIds: [],
              imageIds: [singleId],
              textIds: [],
            });
          }
        }
      }

      if (failedCount > 0) {
        showToast(
          loaded.length > 0
            ? `Часть файлов (${failedCount}) не удалось загрузить как изображения.`
            : 'Не удалось загрузить изображение. Проверьте формат файла.',
          'error'
        );
      }
    },
    [
      commitBoardMutation,
      getActiveIds,
      setEditingTextIdSync,
      setMultiSelectionSync,
      setSelectedTextIdSync,
      showToast,
    ]
  );

  const handleImageFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = extractImageFilesFromFileList(event.target.files);
    event.target.value = '';
    if (files.length === 0) return;
    void handleInsertImageFiles(files);
  };

  const handleUndo = useCallback(() => {
    const activeTextId =
      editingTextIdRef.current ?? pendingNewTextIdRef.current ?? textDraftRef.current?.textId ?? null;
    if (activeTextId) {
      finalizeTextById(activeTextId, { deselectIfPruned: true });
    }

    const { project, board } = getActiveIds();
    const prevHistories = boardHistoriesRef.current;
    const entry = prevHistories[board.id];
    if (!entry || entry.past.length === 0) return;

    const previousSnapshot = entry.past[entry.past.length - 1];
    const currentSnapshot: BoardSnapshot = {
      strokes: board.data.strokes,
      images: board.data.images,
      texts: board.data.texts,
    };
    const nextHistories: Record<string, BoardHistory> = {
      ...prevHistories,
      [board.id]: {
        past: entry.past.slice(0, -1),
        future: [currentSnapshot, ...entry.future].slice(0, MAX_HISTORY_STEPS),
      },
    };
    strokeStyleSessionRef.current = null;
    boardHistoriesRef.current = nextHistories;
    setBoardHistories(nextHistories);
    textDraftRef.current = null;
    pendingNewTextIdRef.current = null;
    applyBoardSnapshotSync(project.id, board.id, previousSnapshot);

    const syncSelectionAfterSnapshot = (snapshot: BoardSnapshot) => {
      setEditingTextIdSync(null);
      const pruned = pruneSelectionToBoard(
        multiSelectionRef.current,
        snapshot.strokes,
        snapshot.images,
        snapshot.texts
      );
      setMultiSelectionSync(pruned);
      const count = getSelectionCount(pruned);

      if (count >= 2) {
        selectedStrokeIdRef.current = null;
        setSelectedStrokeId(null);
        selectedImageIdRef.current = null;
        setSelectedImageId(null);
        setSelectedTextIdSync(null);
        return;
      }

      if (count === 1) {
        const stkId = pruned.strokeIds[0] ?? null;
        const imgId = pruned.imageIds[0] ?? null;
        const txtId = pruned.textIds[0] ?? null;
        selectedStrokeIdRef.current = stkId;
        setSelectedStrokeId(stkId);
        selectedImageIdRef.current = imgId;
        setSelectedImageId(imgId);
        setSelectedTextIdSync(txtId);
        if (txtId) {
          const restored = snapshot.texts.find((t) => t.id === txtId);
          if (restored) setDefaultTextStyle(extractTextStyle(restored));
        }
        return;
      }

      selectedStrokeIdRef.current = null;
      setSelectedStrokeId(null);
      selectedImageIdRef.current = null;
      setSelectedImageId(null);
      setSelectedTextIdSync(null);
    };

    syncSelectionAfterSnapshot(previousSnapshot);
  }, [
    applyBoardSnapshotSync,
    finalizeTextById,
    getActiveIds,
    setEditingTextIdSync,
    setMultiSelectionSync,
    setSelectedTextIdSync,
  ]);

  const handleRedo = useCallback(() => {
    const pendingId = pendingNewTextIdRef.current;
    if (pendingId) {
      finalizeTextById(pendingId, { deselectIfPruned: true });
    }

    const { project, board } = getActiveIds();
    const prevHistories = boardHistoriesRef.current;
    const entry = prevHistories[board.id];
    if (!entry || entry.future.length === 0) return;

    const nextSnapshot = entry.future[0];
    const currentSnapshot: BoardSnapshot = {
      strokes: board.data.strokes,
      images: board.data.images,
      texts: board.data.texts,
    };
    const nextHistories: Record<string, BoardHistory> = {
      ...prevHistories,
      [board.id]: {
        past: [...entry.past, currentSnapshot].slice(-MAX_HISTORY_STEPS),
        future: entry.future.slice(1),
      },
    };
    strokeStyleSessionRef.current = null;
    boardHistoriesRef.current = nextHistories;
    setBoardHistories(nextHistories);
    textDraftRef.current = null;
    pendingNewTextIdRef.current = null;
    applyBoardSnapshotSync(project.id, board.id, nextSnapshot);

    setEditingTextIdSync(null);
    const pruned = pruneSelectionToBoard(
      multiSelectionRef.current,
      nextSnapshot.strokes,
      nextSnapshot.images,
      nextSnapshot.texts
    );
    setMultiSelectionSync(pruned);
    const count = getSelectionCount(pruned);

    if (count >= 2) {
      selectedStrokeIdRef.current = null;
      setSelectedStrokeId(null);
      selectedImageIdRef.current = null;
      setSelectedImageId(null);
      setSelectedTextIdSync(null);
    } else if (count === 1) {
      const stkId = pruned.strokeIds[0] ?? null;
      const imgId = pruned.imageIds[0] ?? null;
      const txtId = pruned.textIds[0] ?? null;
      selectedStrokeIdRef.current = stkId;
      setSelectedStrokeId(stkId);
      selectedImageIdRef.current = imgId;
      setSelectedImageId(imgId);
      setSelectedTextIdSync(txtId);
      if (txtId) {
        const restored = nextSnapshot.texts.find((t) => t.id === txtId);
        if (restored) setDefaultTextStyle(extractTextStyle(restored));
      }
    } else {
      selectedStrokeIdRef.current = null;
      setSelectedStrokeId(null);
      selectedImageIdRef.current = null;
      setSelectedImageId(null);
      setSelectedTextIdSync(null);
    }
  }, [
    applyBoardSnapshotSync,
    finalizeTextById,
    getActiveIds,
    setEditingTextIdSync,
    setMultiSelectionSync,
    setSelectedTextIdSync,
  ]);

  // Keyboard & clipboard shortcuts: Ctrl+Z/Y, Ctrl+C/V, Ctrl+G, Delete/Backspace, Enter, Escape
  useEffect(() => {
    const nonTextInputTypes = new Set([
      'range',
      'color',
      'button',
      'checkbox',
      'radio',
      'submit',
      'reset',
      'file',
      'image',
      'hidden',
    ]);

    let pendingPasteFallbackTimer: number | null = null;

    const isTextEditableTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      if (el.tagName === 'TEXTAREA' || el.isContentEditable) {
        return true;
      }
      if (el.tagName === 'INPUT') {
        const inputType = ((el as HTMLInputElement).type || 'text').toLowerCase();
        return !nonTextInputTypes.has(inputType);
      }
      return false;
    };

    const isEditableTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      if (el.tagName === 'SELECT') return true;
      return isTextEditableTarget(el);
    };

    const isModalOpen = () =>
      driveModalMode !== 'none' ||
      driveConflict !== null ||
      projectToDelete !== null ||
      projectsModalOpen ||
      Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));

    const hasNonEmptyDomTextSelection = () => {
      const sel = window.getSelection();
      return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
    };

    const pasteParsedTextIntoActiveEditor = (parsed: ParsedClipboardTextResult): boolean => {
      const activeEditingId = editingTextIdRef.current;
      if (!activeEditingId) return false;
      const editor = getActiveEditorElement(activeEditingId);
      if (!editor) return false;
      const snap = insertPastedContentAtSelection(editor, parsed);
      handleTextDraftChange(activeEditingId, snap.content, snap.richHtml);
      setInlineFormatState(readInlineFormatState(editor));
      return true;
    };

    const scheduleAsyncPasteFallback = () => {
      const triggerAt = performance.now();
      if (pendingPasteFallbackTimer !== null) {
        window.clearTimeout(pendingPasteFallbackTimer);
      }
      pendingPasteFallbackTimer = window.setTimeout(() => {
        pendingPasteFallbackTimer = null;
        if (lastNativePasteAtRef.current >= triggerAt) return;
        if (isModalOpen()) return;

        void readAsyncClipboardPayload().then((payload) => {
          if (!payload || lastNativePasteAtRef.current >= triggerAt || isModalOpen()) return;

          if (editingTextIdRef.current !== null) {
            const parsed = parseClipboardStrings(payload.html, payload.plain);
            if (parsed) {
              pasteParsedTextIntoActiveEditor(parsed);
            }
            return;
          }

          const currentBoardClipboard = boardClipboardRef.current;
          if (payload.imageFiles.length > 0) {
            boardClipboardRef.current = null;
            void handleInsertImageFiles(payload.imageFiles);
            return;
          }

          const parsedText = parseClipboardStrings(payload.html, payload.plain);
          if (parsedText) {
            const isFallbackOfBoardClipboard =
              Boolean(currentBoardClipboard) &&
              parsedText.plainText === getBoardClipboardPlainTextFallback(currentBoardClipboard!);
            if (activeToolRef.current === 'cursor' && isFallbackOfBoardClipboard) {
              handlePasteBoardClipboard();
              return;
            }
            boardClipboardRef.current = null;
            handlePasteExternalTextToBoard(parsedText);
            return;
          }

          if (activeToolRef.current === 'cursor' && currentBoardClipboard) {
            handlePasteBoardClipboard();
          }
        });
      }, 55);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const keyLower = event.key.toLowerCase();
        if (event.code === 'KeyS' || keyLower === 's') {
          event.preventDefault();
          void handleManualSaveProject();
          return;
        }
        // Ctrl+V / Cmd+V (including Russian layout Ctrl+М via event.code === 'KeyV'):
        // Allow native 'paste' event to run first; fall back to Electron / Web Clipboard API if it doesn't fire.
        if (
          !event.shiftKey &&
          (event.code === 'KeyV' || keyLower === 'v') &&
          !isModalOpen() &&
          !isTextEditableTarget(event.target)
        ) {
          scheduleAsyncPasteFallback();
          return;
        }
      }

      if (isModalOpen()) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === 'Escape') {
        if (getSelectionCount(multiSelectionRef.current) >= 2) {
          event.preventDefault();
          handleSetMultiSelection(EMPTY_BOARD_SELECTION);
          return;
        }
        if (selectedStrokeIdRef.current) {
          handleSelectStroke(null);
          return;
        }
        if (selectedImageIdRef.current) {
          handleSelectImage(null);
          return;
        }
        if (selectedTextIdRef.current) {
          handleSelectText(null);
          return;
        }
      }

      if (
        event.key === 'Enter' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        activeToolRef.current !== 'brush' &&
        selectedTextIdRef.current &&
        !editingTextIdRef.current
      ) {
        event.preventDefault();
        handleStartEditText(selectedTextIdRef.current);
        return;
      }

      if (
        (event.key === 'Delete' || event.key === 'Backspace') &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        if (
          activeToolRef.current === 'cursor' &&
          getSelectionCount(multiSelectionRef.current) >= 2
        ) {
          event.preventDefault();
          handleDeleteSelected();
          return;
        }
        if (activeToolRef.current === 'cursor' && selectedStrokeIdRef.current) {
          event.preventDefault();
          handleDeleteStroke(selectedStrokeIdRef.current);
          return;
        }
        if (activeToolRef.current === 'cursor' && selectedImageIdRef.current) {
          event.preventDefault();
          handleDeleteImage(selectedImageIdRef.current);
          return;
        }
        if (activeToolRef.current !== 'brush' && selectedTextIdRef.current) {
          event.preventDefault();
          handleDeleteText(selectedTextIdRef.current);
          return;
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && !editingTextIdRef.current) {
        if (event.code === 'KeyV') {
          event.preventDefault();
          setActiveTool('cursor');
          return;
        }
        if (event.code === 'KeyT') {
          event.preventDefault();
          setActiveTool('text');
          return;
        }
        if (event.code === 'KeyC') {
          event.preventDefault();
          if (activeToolRef.current !== 'brush') {
            setActiveTool('brush');
            setBrushBarCollapsed(false);
          }
          return;
        }
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;

      const code = event.code;
      const key = event.key.toLowerCase();

      const isC = code === 'KeyC' || key === 'c';
      if (
        isC &&
        !event.shiftKey &&
        activeToolRef.current === 'cursor' &&
        editingTextIdRef.current === null &&
        !hasNonEmptyDomTextSelection()
      ) {
        const payload = handleCopySelectedObjects();
        if (payload) {
          pendingCopyTokenRef.current = payload.token;
          // Let the browser dispatch the native 'copy' event so event.clipboardData replaces any
          // older OS clipboard image with our marker. Fall back to Clipboard API if 'copy' does not fire.
          window.setTimeout(() => {
            if (pendingCopyTokenRef.current === payload.token) {
              pendingCopyTokenRef.current = null;
            }
            if (
              boardClipboardRef.current === payload &&
              !payload.clipboardSynced &&
              typeof navigator !== 'undefined' &&
              navigator.clipboard?.writeText
            ) {
              void navigator.clipboard
                .writeText(getBoardClipboardPlainTextFallback(payload))
                .then(() => {
                  payload.clipboardSynced = true;
                })
                .catch(() => {
                  // Ignore permission errors in restricted contexts; internal paste still works
                });
            }
          }, 0);
        }
        return;
      }

      const isG = code === 'KeyG' || key === 'g';
      if (
        isG &&
        activeToolRef.current === 'cursor' &&
        getSelectionCount(multiSelectionRef.current) >= 2
      ) {
        event.preventDefault();
        if (event.shiftKey) {
          handleUngroupSelected();
        } else {
          handleGroupSelected();
        }
        return;
      }

      const isZ = code === 'KeyZ' || key === 'z';
      const isY = code === 'KeyY' || key === 'y';

      if (isZ && !event.shiftKey) {
        event.preventDefault();
        handleUndo();
      } else if (isY || (isZ && event.shiftKey)) {
        event.preventDefault();
        handleRedo();
      }
    };

    const handleCopy = (event: ClipboardEvent) => {
      if (isModalOpen()) return;
      if (isEditableTarget(event.target) || editingTextIdRef.current !== null) return;
      if (hasNonEmptyDomTextSelection()) return;
      if (activeToolRef.current !== 'cursor') return;

      let payload =
        pendingCopyTokenRef.current &&
        boardClipboardRef.current?.token === pendingCopyTokenRef.current
          ? boardClipboardRef.current
          : null;

      if (!payload) {
        payload = handleCopySelectedObjects();
      }
      pendingCopyTokenRef.current = null;

      if (!payload || !event.clipboardData) return;

      event.preventDefault();
      event.clipboardData.setData(BOARD_CLIPBOARD_MIME, payload.token);
      event.clipboardData.setData('text/plain', getBoardClipboardPlainTextFallback(payload));
      const htmlFallback = getBoardClipboardHtmlFallback(payload);
      if (htmlFallback) {
        event.clipboardData.setData('text/html', htmlFallback);
      }
      payload.clipboardSynced = true;
    };

    const handlePaste = (event: ClipboardEvent) => {
      lastNativePasteAtRef.current = performance.now();
      if (pendingPasteFallbackTimer !== null) {
        window.clearTimeout(pendingPasteFallbackTimer);
        pendingPasteFallbackTimer = null;
      }

      if (isModalOpen()) return;
      if (isTextEditableTarget(event.target)) return;

      // If a text block is actively being edited but focus moved to the formatting toolbar,
      // route paste directly into that text editor instead of ignoring it.
      if (editingTextIdRef.current !== null) {
        const targetEl = event.target as HTMLElement | null;
        if (targetEl?.closest('[data-board-text-editor="true"]')) return;
        const parsed = parseClipboardForRichText(event.clipboardData);
        if (parsed && pasteParsedTextIntoActiveEditor(parsed)) {
          event.preventDefault();
        }
        return;
      }

      const clipboardMarker = event.clipboardData?.getData(BOARD_CLIPBOARD_MIME) ?? '';
      const currentBoardClipboard = boardClipboardRef.current;
      const matchesBoardClipboard =
        Boolean(currentBoardClipboard) && clipboardMarker === currentBoardClipboard?.token;

      const files = extractImageFilesFromClipboard(event.clipboardData);
      if (files.length > 0 && !matchesBoardClipboard) {
        boardClipboardRef.current = null;
        event.preventDefault();
        void handleInsertImageFiles(files);
        return;
      }

      if (activeToolRef.current === 'cursor' && matchesBoardClipboard) {
        event.preventDefault();
        handlePasteBoardClipboard();
        return;
      }

      const parsedText = parseClipboardForRichText(event.clipboardData);
      if (parsedText) {
        const rawHtml = (event.clipboardData?.getData('text/html') ?? '').trim();
        const isPlainFallbackOfBoardClipboard =
          Boolean(currentBoardClipboard) &&
          !clipboardMarker &&
          !rawHtml &&
          parsedText.plainText === getBoardClipboardPlainTextFallback(currentBoardClipboard!);

        if (activeToolRef.current === 'cursor' && isPlainFallbackOfBoardClipboard) {
          event.preventDefault();
          handlePasteBoardClipboard();
          return;
        }

        boardClipboardRef.current = null;
        event.preventDefault();
        handlePasteExternalTextToBoard(parsedText);
        return;
      }

      if (activeToolRef.current === 'cursor' && currentBoardClipboard) {
        event.preventDefault();
        handlePasteBoardClipboard();
      }
    };

    const preventWindowFileDrop = (event: DragEvent) => {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')) {
        event.preventDefault();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('copy', handleCopy);
    window.addEventListener('paste', handlePaste);
    window.addEventListener('dragover', preventWindowFileDrop);
    window.addEventListener('drop', preventWindowFileDrop);
    return () => {
      if (pendingPasteFallbackTimer !== null) {
        window.clearTimeout(pendingPasteFallbackTimer);
        pendingPasteFallbackTimer = null;
      }
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('copy', handleCopy);
      window.removeEventListener('paste', handlePaste);
      window.removeEventListener('dragover', preventWindowFileDrop);
      window.removeEventListener('drop', preventWindowFileDrop);
    };
  }, [
    driveConflict,
    driveModalMode,
    handleCopySelectedObjects,
    handleDeleteImage,
    handleDeleteSelected,
    handleDeleteStroke,
    handleDeleteText,
    handleGroupSelected,
    handleInsertImageFiles,
    handleManualSaveProject,
    handlePasteBoardClipboard,
    handlePasteExternalTextToBoard,
    handleRedo,
    handleSelectImage,
    handleSelectStroke,
    handleSelectText,
    handleSetMultiSelection,
    handleStartEditText,
    handleTextDraftChange,
    handleUndo,
    handleUngroupSelected,
    projectToDelete,
    projectsModalOpen,
  ]);

  /* ───────────────────────── Project Mutations ───────────────────────── */

  const updateProject = useCallback((projectId: string, updater: (project: Project) => Project) => {
    setWorkspace((prev) => ({
      ...prev,
      projects: prev.projects.map((p) =>
        p.id === projectId ? { ...updater(p), updatedAt: new Date().toISOString() } : p
      ),
    }));
  }, []);

  const handleSelectProject = (projectId: string) => {
    finalizeActiveText();
    setWorkspace((prev) => ({ ...prev, activeProjectId: projectId }));
    setProjectMenuOpen(false);
    setEditingBoardId(null);
    setEditingTopBoard(false);
    setConfirmDeleteBoardId(null);
  };

  const handleCreateProject = (customName?: string) => {
    finalizeActiveText();
    const nextIndex = workspaceRef.current.projects.length + 1;
    const resolvedName =
      typeof customName === 'string' && customName.trim()
        ? customName.trim()
        : `Проект ${nextIndex}`;
    const newProject = createProject(resolvedName);
    setWorkspace((prev) => ({
      projects: [newProject, ...prev.projects],
      activeProjectId: newProject.id,
    }));
    setProjectMenuOpen(false);
    setConfirmDeleteBoardId(null);
    showToast(`Создан проект «${newProject.name}»`, 'success');
  };

  const handleRenameProject = (projectId: string, nextName: string) => {
    const trimmed = nextName.trim();
    if (!trimmed) return;
    updateProject(projectId, (p) => ({ ...p, name: trimmed }));
  };

  const commitProjectRename = (projectId: string) => {
    const trimmed = editingProjectName.trim();
    if (trimmed) {
      handleRenameProject(projectId, trimmed);
    }
    setEditingProjectId(null);
    setEditingProjectName('');
  };

  const deleteProjectById = useCallback(
    (projectId: string) => {
      const current = workspaceRef.current;
      const target = current.projects.find((p) => p.id === projectId);
      if (!target) return;

      const remaining = current.projects.filter((p) => p.id !== projectId);
      let nextWorkspace: WorkspaceState;
      let replacementProject: Project | undefined;

      if (remaining.length === 0) {
        replacementProject = createProject('Новый проект');
        nextWorkspace = {
          projects: [replacementProject],
          activeProjectId: replacementProject.id,
        };
      } else {
        const nextActive =
          current.activeProjectId === projectId ? remaining[0].id : current.activeProjectId;
        nextWorkspace = { projects: remaining, activeProjectId: nextActive };
      }

      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
      delete savedFileHandlesRef.current[projectId];
      clearProjectAutosaveCache(projectId);
      void clearProjectWebDirHandle(projectId);
      lastSavedProjectsRef.current.delete(projectId);
      if (replacementProject) {
        lastSavedProjectsRef.current.set(replacementProject.id, replacementProject);
      }
      lastSavedActiveIdRef.current = nextWorkspace.activeProjectId;

      const removedBoardIds = target.boards.map((b) => b.id);
      for (const bId of removedBoardIds) {
        delete boardScrollPositionsRef.current[bId];
      }
      if (removedBoardIds.length > 0) {
        setBoardHistories((prev) => {
          let mutated = false;
          const next = { ...prev };
          for (const bId of removedBoardIds) {
            if (bId in next) {
              delete next[bId];
              mutated = true;
            }
          }
          if (!mutated) return prev;
          boardHistoriesRef.current = next;
          return next;
        });
      }

      void deleteProjectFromIndexedDb(
        projectId,
        nextWorkspace.activeProjectId,
        replacementProject
      ).catch(() => {
        showToast('Не удалось удалить проект из локального хранилища.', 'error');
      });

      setProjectToDelete(null);
      setProjectMenuOpen(false);
      showToast(`Проект «${target.name}» удалён`);
    },
    [showToast]
  );

  const confirmDeleteProject = () => {
    if (!projectToDelete) return;
    deleteProjectById(projectToDelete.id);
  };

  /* ───────────────────────── Board Mutations ───────────────────────── */

  const handleSelectBoard = useCallback(
    (boardId: string) => {
      const { project, board } = getActiveIds();
      if (boardId === board.id) return;
      finalizeActiveText();
      updateProject(project.id, (p) => ({ ...p, activeBoardId: boardId }));
      setConfirmDeleteBoardId(null);
      setEditingTopBoard(false);
    },
    [finalizeActiveText, getActiveIds, updateProject]
  );

  const handleCreateBoard = useCallback(() => {
    finalizeActiveText();
    const { project } = getActiveIds();
    const nextNum = project.boards.length + 1;
    const newBoard = createBoard(`Доска ${nextNum}`);
    updateProject(project.id, (p) => ({
      ...p,
      boards: [...p.boards, newBoard],
      activeBoardId: newBoard.id,
    }));
    setConfirmDeleteBoardId(null);
  }, [finalizeActiveText, getActiveIds, updateProject]);

  const startBoardRename = useCallback((board: Board, fromTopBar = false) => {
    setConfirmDeleteBoardId(null);
    if (fromTopBar) {
      setEditingTopBoard(true);
      setEditingBoardId(null);
    } else {
      setEditingBoardId(board.id);
      setEditingTopBoard(false);
    }
    editingBoardNameRef.current = board.name;
    setEditingBoardName(board.name);
  }, []);

  const handleStartRenameSidebarBoard = useCallback(
    (board: Board) => {
      startBoardRename(board, false);
    },
    [startBoardRename]
  );

  const handleCancelRenameBoard = useCallback(() => {
    setEditingBoardId(null);
    editingBoardNameRef.current = '';
    setEditingBoardName('');
  }, []);

  const handleCancelDeleteBoard = useCallback(() => {
    setConfirmDeleteBoardId(null);
  }, []);

  const commitBoardRename = useCallback(
    (boardId: string) => {
      const trimmed = editingBoardNameRef.current.trim();
      if (trimmed) {
        const { project } = getActiveIds();
        updateProject(project.id, (p) => ({
          ...p,
          boards: p.boards.map((b) => (b.id === boardId ? { ...b, name: trimmed } : b)),
        }));
      }
      setEditingBoardId(null);
      setEditingTopBoard(false);
      editingBoardNameRef.current = '';
      setEditingBoardName('');
    },
    [getActiveIds, updateProject]
  );

  const handleDeleteBoard = useCallback(
    (boardId: string) => {
      const { project } = getActiveIds();
      updateProject(project.id, (p) => {
        const remaining = p.boards.filter((b) => b.id !== boardId);
        if (remaining.length === 0) {
          const fresh = createBoard('Доска 1');
          return { ...p, boards: [fresh], activeBoardId: fresh.id };
        }
        const nextActive =
          p.activeBoardId === boardId
            ? remaining[Math.max(0, p.boards.findIndex((b) => b.id === boardId) - 1)].id
            : p.activeBoardId;
        return { ...p, boards: remaining, activeBoardId: nextActive };
      });
      delete boardScrollPositionsRef.current[boardId];
      setBoardHistories((prev) => {
        if (!(boardId in prev)) return prev;
        const next = { ...prev };
        delete next[boardId];
        boardHistoriesRef.current = next;
        return next;
      });
      setConfirmDeleteBoardId(null);
    },
    [getActiveIds, updateProject]
  );

  const handleReorderBoards = useCallback(
    (fromIndex: number, toIndex: number) => {
      const boardsLength = activeProject.boards.length;
      if (fromIndex < 0 || fromIndex >= boardsLength || toIndex < 0 || toIndex > boardsLength) {
        return;
      }
      const targetIndex = toIndex > fromIndex ? toIndex - 1 : toIndex;
      if (targetIndex === fromIndex) return;

      updateProject(activeProject.id, (p) => {
        if (
          fromIndex < 0 ||
          fromIndex >= p.boards.length ||
          toIndex < 0 ||
          toIndex > p.boards.length
        ) {
          return p;
        }
        const resolvedTarget = toIndex > fromIndex ? toIndex - 1 : toIndex;
        if (resolvedTarget === fromIndex) return p;

        const nextBoards = [...p.boards];
        const [moved] = nextBoards.splice(fromIndex, 1);
        if (!moved) return p;
        nextBoards.splice(resolvedTarget, 0, moved);
        return {
          ...p,
          boards: nextBoards,
        };
      });
    },
    [activeProject.boards.length, activeProject.id, updateProject]
  );

  const handleUpdateBoardThumbnail = useCallback(
    (boardId: string, thumbnail: string | undefined) => {
      updateProject(activeProject.id, (p) => ({
        ...p,
        boards: p.boards.map((b) => {
          if (b.id !== boardId) return b;
          if (!thumbnail) {
            const { thumbnail: _removed, ...rest } = b;
            return rest;
          }
          return { ...b, thumbnail };
        }),
      }));
    },
    [activeProject.id, updateProject]
  );

  /* ───────────────────────── Infinite Vertical Sheet ───────────────────────── */

  const expandActiveBoardDownward = useCallback(() => {
    updateProject(activeProject.id, (p) => ({
      ...p,
      boards: p.boards.map((b) =>
        b.id === activeBoard.id ? { ...b, sheetHeight: b.sheetHeight + SHEET_GROW_STEP } : b
      ),
    }));
  }, [activeBoard.id, activeProject.id, updateProject]);

  const handleSheetScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    boardScrollPositionsRef.current[activeBoard.id] = el.scrollTop;

    const distanceToBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
    if (distanceToBottom <= AUTO_EXPAND_THRESHOLD && el.scrollTop > 0) {
      const now = Date.now();
      if (now - lastAutoExpandAtRef.current > 240) {
        lastAutoExpandAtRef.current = now;
        expandActiveBoardDownward();
      }
    }
  };

  /* ───────────────────────── Drag & Drop Images onto Sheet ───────────────────────── */

  const hasDraggedFiles = (dt: DataTransfer | null): boolean =>
    Boolean(dt && Array.from(dt.types).includes('Files'));

  const handleSheetDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOverSheet(true);
  };

  const handleSheetDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleSheetDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOverSheet(false);
    }
  };

  const handleSheetDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragOverSheet(false);

    const droppedFiles = Array.from(event.dataTransfer.files);
    const projectFile = droppedFiles.find(isProjectJsonFile);
    if (projectFile) {
      void importProjectFromFile(projectFile);
      return;
    }

    const imageFiles = extractImageFilesFromFileList(event.dataTransfer.files);
    if (imageFiles.length === 0) {
      showToast(
        'Поддерживаются изображения (PNG, JPG, WebP, GIF, SVG) и файлы проектов .board.json.',
        'error'
      );
      return;
    }

    const scroller = scrollContainerRef.current;
    const surface = scroller?.querySelector<HTMLElement>('[data-board-surface="true"]');
    let dropPoint: { x: number; y: number } | undefined;

    if (surface) {
      const rect = surface.getBoundingClientRect();
      dropPoint = {
        x: event.clientX - rect.left,
        y: Math.max(0, event.clientY - rect.top),
      };
    } else if (scroller) {
      const rect = scroller.getBoundingClientRect();
      dropPoint = {
        x: event.clientX - rect.left + scroller.scrollLeft,
        y: Math.max(0, event.clientY - rect.top + scroller.scrollTop),
      };
    }

    void handleInsertImageFiles(imageFiles, dropPoint);
  };

  /* ───────────────────────── .board.json Local Export & Import ───────────────────────── */

  const serializeActiveProject = useCallback(
    (): { fileName: string; json: string } => serializeProjectToJson(activeProject),
    [activeProject]
  );

  const handleExportProject = useCallback(
    async (projectToExport: Project) => {
      const result = await exportProjectToLocalFile(
        projectToExport,
        savedFileHandlesRef.current[projectToExport.id]
      );
      if (!result) return;
      if (result.handle) {
        savedFileHandlesRef.current[projectToExport.id] = result.handle;
      }
      showToast(`Экспортирован файл: ${result.fileName}`, 'success');
    },
    [showToast]
  );

  const handleSaveToDisk = () => {
    flushActiveTextDraftForSave();
    const { project } = getActiveIds();
    void handleExportProject(project);
  };

  const importProjectFromFile = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        const parsed = parseProjectFromJsonText(text);

        if (!parsed) {
          showToast(
            'Не удалось распознать файл проекта. Выберите корректный файл .board.json.',
            'error'
          );
          return;
        }

        finalizeActiveText();

        const current = workspaceRef.current;
        const hasIdCollision = current.projects.some((p) => p.id === parsed.id);
        const hasNameCollision = current.projects.some(
          (p) => p.name.toLowerCase() === parsed.name.toLowerCase()
        );

        const now = new Date().toISOString();
        const imported: Project = {
          ...parsed,
          id: hasIdCollision ? createId('proj') : parsed.id,
          name: hasIdCollision && hasNameCollision ? `${parsed.name} (импорт)` : parsed.name,
          localSaveDir: undefined,
          updatedAt: now,
        };

        const nextWorkspace: WorkspaceState = {
          projects: [imported, ...current.projects],
          activeProjectId: imported.id,
        };

        workspaceRef.current = nextWorkspace;
        setWorkspace(nextWorkspace);

        try {
          await saveWorkspaceMetaAndProjects([imported], imported.id);
          lastSavedProjectsRef.current.set(imported.id, imported);
          lastSavedActiveIdRef.current = imported.id;
          void persistProjectFilesToDisk(imported, { mode: 'autosave' });
        } catch {
          // Autosave warning will handle persistence fallback
        }

        setProjectMenuOpen(false);
        setProjectsModalOpen(false);
        setEditingBoardId(null);
        setEditingTopBoard(false);
        setConfirmDeleteBoardId(null);

        showToast(
          `Импортирован проект «${imported.name}» (${formatBoardCount(imported.boards.length)})`,
          'success'
        );
      } catch {
        showToast('Ошибка чтения файла. Выберите корректный файл .board.json.', 'error');
      }
    },
    [finalizeActiveText, showToast]
  );

  const handleOpenFromDiskFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await importProjectFromFile(file);
  };

  /* ───────────────────────── Google Drive Sync & Browser ───────────────────────── */

  const fetchDriveFiles = useCallback(async () => {
    if (!hasDriveSession()) return;
    setIsLoadingDriveFiles(true);
    setDriveFilesError(null);
    try {
      const files = await listDriveProjects();
      setDriveFiles(files);
      setDriveTokenNeedsRefresh(false);
    } catch (error: unknown) {
      if (error instanceof DriveApiError && error.code === 'AUTH_REQUIRED') {
        if (hasDriveSession()) {
          setDriveTokenNeedsRefresh(true);
          setDriveFilesError(null);
        } else {
          setHasDriveToken(false);
          setDriveFiles([]);
        }
      } else {
        const message =
          error instanceof Error
            ? error.message
            : 'Не удалось загрузить список проектов из Google Диска.';
        setDriveFilesError(message);
      }
    } finally {
      setIsLoadingDriveFiles(false);
    }
  }, []);

  const executeDriveUpload = useCallback(
    async (mode: 'create' | 'overwrite', targetProjectOverride?: Project) => {
      const targetProject = targetProjectOverride ?? activeProject;
      const targetUpdatedAt = targetProject.updatedAt;
      const { fileName, json } = serializeProjectToJson(targetProject);

      setIsUploadingDrive(true);
      try {
        const result = await uploadProjectJsonToDrive({
          fileName,
          jsonContent: json,
          projectId: targetProject.id,
          boardCount: targetProject.boards.length,
          existingFileId: mode === 'overwrite' ? targetProject.driveFileId : undefined,
        });

        const syncedAt = result.modifiedTime || new Date().toISOString();
        setWorkspace((prev) => ({
          ...prev,
          projects: prev.projects.map((p) =>
            p.id === targetProject.id
              ? {
                  ...p,
                  driveFileId: result.id,
                  driveFileName: result.name,
                  driveSyncedAt: syncedAt,
                  driveSyncedUpdatedAt: targetUpdatedAt,
                }
              : p
          ),
        }));

        const uploadedEntry: DriveProjectFile = {
          id: result.id,
          name: result.name,
          modifiedTime: syncedAt,
          size: result.size,
          webViewLink: result.webViewLink,
          appProperties: result.appProperties ?? {
            app: 'list-whiteboard',
            projectId: targetProject.id,
            boardCount: String(targetProject.boards.length),
          },
        };
        setDriveFiles((prev) => [
          uploadedEntry,
          ...prev.filter((item) => item.id !== uploadedEntry.id),
        ]);

        setDriveTokenNeedsRefresh(false);
        setDriveModalMode('none');
        showToast(
          mode === 'overwrite'
            ? `Файл «${result.name}» обновлён в Google Диске`
            : `Проект сохранён в Google Диск: ${result.name}`,
          'success',
          result.webViewLink ? { url: result.webViewLink, label: 'Открыть в Диске' } : undefined
        );
      } catch (error: unknown) {
        if (error instanceof DriveApiError) {
          if (error.code === 'AUTH_REQUIRED') {
            if (hasDriveSession()) {
              setDriveTokenNeedsRefresh(true);
            } else {
              setHasDriveToken(false);
            }
            pendingDriveActionRef.current = { type: 'sync', mode };
            setDriveModalMode('auth');
            return;
          }
          if (error.code === 'FILE_NOT_FOUND') {
            setWorkspace((prev) => ({
              ...prev,
              projects: prev.projects.map((p) =>
                p.id === targetProject.id
                  ? {
                      ...p,
                      driveFileId: undefined,
                      driveFileName: undefined,
                      driveSyncedAt: undefined,
                      driveSyncedUpdatedAt: undefined,
                    }
                  : p
              ),
            }));
            setDriveModalMode('none');
            showToast(error.message, 'error');
            return;
          }
          showToast(error.message, 'error');
        } else {
          showToast('Не удалось сохранить проект в Google Диск.', 'error');
        }
      } finally {
        setIsUploadingDrive(false);
      }
    },
    [activeProject, showToast]
  );

  const handleSyncDriveClick = useCallback(() => {
    flushActiveTextDraftForSave();
    const { project: latestActiveProject } = getActiveIds();
    if (!hasDriveSession() || !hasDriveToken) {
      pendingDriveActionRef.current = { type: 'sync' };
      setDriveModalMode('auth');
      return;
    }
    if (latestActiveProject.driveFileId) {
      // Mandatory explicit user confirmation before overwriting an existing file in Google Drive
      setDriveModalMode('overwrite');
      return;
    }
    void executeDriveUpload('create', latestActiveProject);
  }, [executeDriveUpload, flushActiveTextDraftForSave, getActiveIds, hasDriveToken]);

  const applyOpenedDriveProject = useCallback(
    async (downloaded: Project, resolution: 'replace' | 'copy' | 'insert') => {
      finalizeActiveText();
      const current = workspaceRef.current;
      let finalProject: Project;
      let nextProjects: Project[];

      if (resolution === 'replace') {
        const existing = current.projects.find(
          (p) => p.driveFileId === downloaded.driveFileId || p.id === downloaded.id
        );
        if (existing) {
          finalProject = {
            ...downloaded,
            id: existing.id,
            localSaveDir: existing.localSaveDir,
          };
          nextProjects = current.projects.map((p) => (p.id === existing.id ? finalProject : p));
          const oldBoardIds = existing.boards.map((b) => b.id);
          if (oldBoardIds.length > 0) {
            setBoardHistories((prev) => {
              let mutated = false;
              const next = { ...prev };
              for (const bId of oldBoardIds) {
                if (bId in next) {
                  delete next[bId];
                  mutated = true;
                }
              }
              if (!mutated) return prev;
              boardHistoriesRef.current = next;
              return next;
            });
          }
        } else {
          finalProject = { ...downloaded, localSaveDir: undefined };
          nextProjects = [finalProject, ...current.projects];
        }
      } else if (resolution === 'copy') {
        finalProject = {
          ...downloaded,
          id: createId('proj'),
          name: `${downloaded.name} (из Drive)`,
          localSaveDir: undefined,
          driveFileId: undefined,
          driveFileName: undefined,
          driveSyncedAt: undefined,
          driveSyncedUpdatedAt: undefined,
        };
        nextProjects = [finalProject, ...current.projects];
      } else {
        const idCollision = current.projects.some((p) => p.id === downloaded.id);
        finalProject = {
          ...(idCollision ? { ...downloaded, id: createId('proj') } : downloaded),
          localSaveDir: undefined,
        };
        nextProjects = [finalProject, ...current.projects];
      }

      const nextWorkspace: WorkspaceState = {
        projects: nextProjects,
        activeProjectId: finalProject.id,
      };
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);

      try {
        await saveWorkspaceMetaAndProjects([finalProject], finalProject.id);
        lastSavedProjectsRef.current.set(finalProject.id, finalProject);
        lastSavedActiveIdRef.current = finalProject.id;
        void persistProjectFilesToDisk(finalProject, { mode: 'autosave' });
      } catch {
        // Autosave fallback handles persistence warnings
      }

      setDriveConflict(null);
      setProjectMenuOpen(false);
      setProjectsModalOpen(false);
      setEditingBoardId(null);
      setEditingTopBoard(false);
      setConfirmDeleteBoardId(null);

      showToast(
        `Открыт проект из Google Диска: «${finalProject.name}» (${formatBoardCount(
          finalProject.boards.length
        )})`,
        'success'
      );
    },
    [finalizeActiveText, showToast]
  );

  const handleOpenDriveFile = useCallback(
    async (file: DriveProjectFile) => {
      if (!hasDriveSession() || !hasDriveToken) {
        pendingDriveActionRef.current = { type: 'open', file };
        setDriveModalMode('auth');
        return;
      }
      setOpeningDriveFileId(file.id);
      try {
        const { project: downloaded } = await downloadDriveProject(file);
        setDriveTokenNeedsRefresh(false);
        const current = workspaceRef.current;
        const existing = current.projects.find(
          (p) => p.driveFileId === file.id || p.id === downloaded.id
        );

        if (existing) {
          const isLocalSynced =
            Boolean(existing.driveFileId === file.id) &&
            Boolean(existing.driveSyncedUpdatedAt) &&
            existing.driveSyncedUpdatedAt === existing.updatedAt;
          const isSameTimestamp = existing.updatedAt === downloaded.updatedAt;

          if (isLocalSynced || isSameTimestamp) {
            await applyOpenedDriveProject(downloaded, 'replace');
          } else {
            setDriveConflict({ downloaded, existing });
          }
        } else {
          await applyOpenedDriveProject(downloaded, 'insert');
        }
      } catch (error: unknown) {
        if (error instanceof DriveApiError && error.code === 'AUTH_REQUIRED') {
          if (hasDriveSession()) {
            setDriveTokenNeedsRefresh(true);
          } else {
            setHasDriveToken(false);
          }
          pendingDriveActionRef.current = { type: 'open', file };
          setDriveModalMode('auth');
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Не удалось открыть проект из Google Диска.';
        showToast(message, 'error');
      } finally {
        setOpeningDriveFileId(null);
      }
    },
    [applyOpenedDriveProject, hasDriveToken, showToast]
  );

  const handleGoogleSignIn = useCallback(async () => {
    const wasRefreshingExisting = Boolean(googleUser && hasDriveToken);
    setIsSigningInDrive(true);
    setDriveAuthError(null);
    try {
      const res = await signInWithGoogleDrive({
        loginHint: googleUser?.email ?? undefined,
      });
      setGoogleUser(res.user);
      setHasDriveToken(true);
      setDriveTokenNeedsRefresh(false);
      setDriveFilesError(null);
      setDriveAuthError(null);

      const pending = pendingDriveActionRef.current;
      pendingDriveActionRef.current = { type: 'none' };

      void fetchDriveFiles();

      if (pending.type === 'sync') {
        if (pending.mode) {
          setDriveModalMode('none');
          await executeDriveUpload(pending.mode, activeProject);
        } else if (activeProject.driveFileId) {
          setDriveModalMode('overwrite');
        } else {
          setDriveModalMode('none');
          await executeDriveUpload('create', activeProject);
        }
      } else if (pending.type === 'open') {
        setDriveModalMode('none');
        await handleOpenDriveFile(pending.file);
      } else {
        setDriveModalMode('none');
        showToast(
          wasRefreshingExisting
            ? 'Доступ к Google Диску обновлён'
            : `Вы вошли как ${res.user.email ?? 'пользователь Google'}`,
          'success'
        );
      }
    } catch (error: unknown) {
      pendingDriveActionRef.current = { type: 'none' };
      const formatted = formatGoogleSignInError(error);
      console.error('[GoogleDriveAuth] Ошибка входа через Google:', {
        code: formatted.code,
        message: formatted.rawMessage,
        userMessage: formatted.userMessage,
        origin: typeof window !== 'undefined' ? window.location.origin : '',
        isElectron: isDesktopApp,
        error,
      });
      setDriveAuthError(formatted.userMessage);
      showToast(formatted.userMessage, formatted.isCancellation ? 'neutral' : 'error');
    } finally {
      setIsSigningInDrive(false);
    }
  }, [
    activeProject,
    executeDriveUpload,
    fetchDriveFiles,
    googleUser,
    handleOpenDriveFile,
    hasDriveToken,
    isDesktopApp,
    showToast,
  ]);

  const handleCancelGoogleSignIn = useCallback(async () => {
    await cancelGoogleDriveSignIn();
  }, []);

  const handleGoogleSignOut = useCallback(async () => {
    await signOutGoogleDrive();
    pendingDriveActionRef.current = { type: 'none' };
    setGoogleUser(null);
    setHasDriveToken(false);
    setDriveTokenNeedsRefresh(false);
    setDriveAuthError(null);
    setDriveFiles([]);
    setDriveFilesError(null);
    setDriveConflict(null);
    setDriveModalMode('none');
    showToast('Вы вышли из аккаунта Google');
  }, [showToast]);

  const selectedTextItemForBar = useMemo(
    () =>
      selectedTextId !== null
        ? activeBoard.data.texts.find((t) => t.id === selectedTextId) ?? null
        : null,
    [activeBoard.data.texts, selectedTextId]
  );

  const activeTextControlStyle = useMemo(() => {
    const base = selectedTextItemForBar ? extractTextStyle(selectedTextItemForBar) : defaultTextStyle;
    if (editingTextId !== null && inlineFormatState?.hasNonEmptySelection) {
      return {
        ...base,
        bold: inlineFormatState.bold,
        italic: inlineFormatState.italic,
        underline: inlineFormatState.underline,
        strikethrough: inlineFormatState.strikethrough,
        color: inlineFormatState.color ?? base.color,
      };
    }
    return base;
  }, [defaultTextStyle, editingTextId, inlineFormatState, selectedTextItemForBar]);

  const handleDuplicateSelectedTextFromBar = useCallback(() => {
    const id = selectedTextIdRef.current;
    if (id) {
      handleDuplicateText(id);
    }
  }, [handleDuplicateText]);

  const handleDeleteSelectedTextFromBar = useCallback(() => {
    const id = selectedTextIdRef.current;
    if (id) {
      handleDeleteText(id);
    }
  }, [handleDeleteText]);

  /* ───────────────────────── Render ───────────────────────── */

  if (!isHydrated) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-white text-zinc-500">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="w-4 h-4 animate-spin text-zinc-400" />
          <span>Загрузка проектов…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-white text-zinc-900">
      {/* Hidden local file inputs for importing .board.json projects and inserting images */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".board.json,.json,application/json"
        className="hidden"
        onChange={handleOpenFromDiskFile}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleImageFileInputChange}
      />

      {/* Compact Top Bar */}
      <header className="h-12 shrink-0 bg-[#F8F9FA] border-b border-zinc-200 px-2.5 lg:px-3 flex items-center justify-between gap-2 lg:gap-3 select-none z-20">
        {/* Left Zone: Sidebar toggle + My Projects + Project Switcher + Active Board Title */}
        <div className="flex items-center gap-1 lg:gap-1.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setSidebarOpen((v) => !v)}
            title={sidebarOpen ? 'Свернуть панель досок' : 'Показать панель досок'}
            aria-label={sidebarOpen ? 'Свернуть панель досок' : 'Показать панель досок'}
            className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-zinc-600 hover:text-zinc-950 hover:bg-zinc-200/60 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            {sidebarOpen ? (
              <PanelLeftClose className="w-4 h-4" />
            ) : (
              <PanelLeftOpen className="w-4 h-4" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setProjectMenuOpen(false);
              setProjectsModalTab('local');
              setProjectsModalOpen(true);
            }}
            title="Открыть окно управления проектами"
            aria-label="Мои проекты"
            className="h-8 px-2 xl:px-2.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-zinc-800 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            <FolderKanban className="w-3.5 h-3.5 text-zinc-600 shrink-0" />
            <span className="hidden xl:inline">Мои проекты</span>
          </button>

          {/* Project Switcher Dropdown */}
          <div ref={projectMenuRef} className="relative min-w-0 max-w-[140px] lg:max-w-[180px]">
            <button
              type="button"
              onClick={() => setProjectMenuOpen((v) => !v)}
              aria-expanded={projectMenuOpen}
              title={`Проект: ${activeProject.name}`}
              className="h-8 px-1.5 lg:px-2 w-full min-w-0 inline-flex items-center gap-1 rounded-md text-sm font-semibold text-zinc-900 hover:bg-zinc-200/60 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
            >
              <span className="truncate min-w-0">{activeProject.name}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 shrink-0 text-zinc-500 transition-transform duration-150 ${
                  projectMenuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {projectMenuOpen && (
              <div className="absolute left-0 top-full mt-1.5 w-72 bg-white border border-zinc-200 rounded-lg shadow-lg py-1.5 z-50">
                <div className="px-3 py-1.5 flex items-center justify-between text-xs text-zinc-500">
                  <span>Проекты</span>
                  <span className="font-mono-tabular">{workspace.projects.length}</span>
                </div>

                <div className="max-h-64 overflow-y-auto px-1.5 space-y-0.5">
                  {workspace.projects.map((project) => {
                    const isActive = project.id === activeProject.id;
                    const isEditing = editingProjectId === project.id;

                    return (
                      <div
                        key={project.id}
                        className={`group flex items-center justify-between gap-2 rounded-md px-2 py-1.5 transition-colors ${
                          isActive
                            ? 'bg-zinc-100 text-zinc-950'
                            : 'text-zinc-700 hover:bg-zinc-50'
                        }`}
                      >
                        {isEditing ? (
                          <input
                            type="text"
                            autoFocus
                            value={editingProjectName}
                            onChange={(e) => setEditingProjectName(e.target.value)}
                            onBlur={() => commitProjectRename(project.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitProjectRename(project.id);
                              if (e.key === 'Escape') setEditingProjectId(null);
                            }}
                            className="w-full text-sm bg-white border border-blue-500 rounded px-1.5 py-0.5 text-zinc-900 focus:outline-none"
                          />
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => handleSelectProject(project.id)}
                              className="flex-1 min-w-0 text-left cursor-pointer"
                            >
                              <div className="text-sm font-medium truncate">{project.name}</div>
                              <div className="text-xs text-zinc-500">
                                {formatBoardCount(project.boards.length)}
                              </div>
                            </button>
                            <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity shrink-0">
                              <button
                                type="button"
                                title="Переименовать проект"
                                aria-label="Переименовать проект"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingProjectId(project.id);
                                  setEditingProjectName(project.name);
                                }}
                                className="p-1 rounded text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70 cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Удалить проект"
                                aria-label="Удалить проект"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setProjectToDelete(project);
                                }}
                                className="p-1 rounded text-zinc-500 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="my-1.5 border-t border-zinc-200" />

                <div className="px-1.5 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      setProjectsModalTab('local');
                      setProjectsModalOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <FolderKanban className="w-4 h-4 text-zinc-500" />
                    <span>Все проекты…</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      setProjectsModalTab('drive');
                      setProjectsModalOpen(true);
                      if (hasDriveToken) {
                        void fetchDriveFiles();
                      }
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <Cloud className="w-4 h-4 text-zinc-500" />
                    <span>Открыть с Google Диска…</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCreateProject()}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <Plus className="w-4 h-4 text-zinc-500" />
                    <span>Новый проект</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      void handleExportProject(activeProject);
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <Download className="w-4 h-4 text-zinc-500" />
                    <span>Экспорт .board.json</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <Upload className="w-4 h-4 text-zinc-500" />
                    <span>Импорт .board.json…</span>
                  </button>
                </div>

                <div className="my-1.5 border-t border-zinc-200" />

                <div className="px-1.5 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      void handleSelectProjectFolder(activeProject.id);
                    }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <FolderInput className="w-4 h-4 text-zinc-500 shrink-0" />
                    <span className="truncate">
                      {activeProject.localSaveDir
                        ? 'Сменить папку сохранения…'
                        : 'Выбрать папку сохранения…'}
                    </span>
                  </button>

                  {activeProject.localSaveDir && (
                    <div className="px-2 py-1 flex items-center justify-between gap-1.5 rounded-md bg-zinc-50 border border-zinc-200/80 text-xs text-zinc-600">
                      <span
                        title={`Папка сохранения: ${activeProject.localSaveDir}`}
                        className="truncate min-w-0"
                      >
                        {formatShortFolderPath(activeProject.localSaveDir, 30)}
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {isDesktopApp && (
                          <button
                            type="button"
                            onClick={() => {
                              setProjectMenuOpen(false);
                              void handleOpenProjectFolder(activeProject.localSaveDir!);
                            }}
                            title={`Открыть папку: ${activeProject.localSaveDir}`}
                            aria-label="Открыть папку сохранения"
                            className="p-1 rounded text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70 cursor-pointer"
                          >
                            <FolderOpen className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleClearProjectFolder(activeProject.id)}
                          title="Отвязать папку сохранения"
                          aria-label="Отвязать папку сохранения"
                          className="p-1 rounded text-zinc-400 hover:text-zinc-900 hover:bg-zinc-200/70 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}

                  {isDesktopApp && (
                    <button
                      type="button"
                      onClick={() => {
                        setProjectMenuOpen(false);
                        void handleOpenAutosaveDir();
                      }}
                      title={
                        autosaveDir
                          ? `Открыть папку автосохранений: ${autosaveDir}`
                          : 'Открыть папку автосохранений'
                      }
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                    >
                      <FolderOpen className="w-4 h-4 text-zinc-500 shrink-0" />
                      <span className="truncate">Открыть папку автосохранений</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          <span className="text-zinc-300 select-none shrink-0" aria-hidden="true">
            /
          </span>

          {/* Active Board Title (click to inline rename) */}
          {editingTopBoard ? (
            <input
              type="text"
              autoFocus
              value={editingBoardName}
              onChange={(e) => setEditingBoardName(e.target.value)}
              onBlur={() => commitBoardRename(activeBoard.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitBoardRename(activeBoard.id);
                if (e.key === 'Escape') {
                  setEditingTopBoard(false);
                  setEditingBoardName('');
                }
              }}
              className="h-7 px-2 text-sm bg-white border border-blue-500 rounded-md text-zinc-900 focus:outline-none w-36 lg:w-48 min-w-[72px] max-w-full"
            />
          ) : (
            <button
              type="button"
              onClick={() => startBoardRename(activeBoard, true)}
              title={`Переименовать доску «${activeBoard.name}»`}
              className="h-8 px-1.5 lg:px-2 min-w-0 max-w-[150px] lg:max-w-[200px] rounded-md text-sm font-medium text-zinc-600 hover:text-zinc-950 hover:bg-zinc-200/60 transition-colors truncate cursor-pointer"
            >
              {activeBoard.name}
            </button>
          )}
        </div>

        {/* Center Zone: Board Tools & Per-Board Undo/Redo */}
        <div
          role="toolbar"
          aria-label="Инструменты доски"
          className="flex items-center gap-0.5 lg:gap-1 bg-white border border-zinc-200 rounded-lg p-0.5 shrink-0"
        >
          <button
            type="button"
            aria-pressed={activeTool === 'cursor'}
            aria-label="Курсор"
            onClick={() => setActiveTool('cursor')}
            title="Инструмент «Курсор» (V)"
            className={`h-7 px-2 lg:px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
              activeTool === 'cursor'
                ? 'bg-zinc-900 text-white'
                : 'text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100'
            }`}
          >
            <MousePointer2 className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden lg:inline">Курсор</span>
          </button>

          <button
            type="button"
            aria-pressed={activeTool === 'brush'}
            aria-label="Кисть"
            onClick={() => {
              if (activeTool === 'brush') {
                setBrushBarCollapsed((prev) => !prev);
              } else {
                setActiveTool('brush');
                setBrushBarCollapsed(false);
              }
            }}
            title="Инструмент «Кисть» (C)"
            className={`h-7 px-2 lg:px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
              activeTool === 'brush'
                ? 'bg-zinc-900 text-white'
                : 'text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100'
            }`}
          >
            <Paintbrush className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden lg:inline">Кисть</span>
            {brushType !== 'eraser' && (
              <span
                aria-hidden="true"
                className={`w-2.5 h-2.5 rounded-[3px] shrink-0 border ${
                  activeTool === 'brush' ? 'border-white/50' : 'border-zinc-300'
                }`}
                style={{ backgroundColor: activeBrushConfig.color }}
              />
            )}
          </button>

          <button
            type="button"
            aria-pressed={activeTool === 'text'}
            aria-label="Текст"
            onClick={() => setActiveTool('text')}
            title="Инструмент «Текст» (T): кликните по листу, чтобы добавить текстовый блок"
            className={`h-7 px-2 lg:px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
              activeTool === 'text'
                ? 'bg-zinc-900 text-white'
                : 'text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100'
            }`}
          >
            <Type className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden lg:inline">Текст</span>
          </button>

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            title="Вставить картинку (выбор файла, drag-and-drop на лист или Ctrl+V)"
            aria-label="Вставить картинку"
            className="h-7 px-2 lg:px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            <ImagePlus className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden lg:inline">Картинка</span>
          </button>

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            disabled={!canUndo}
            onClick={handleUndo}
            title="Отменить (Ctrl+Z)"
            aria-label="Отменить (Ctrl+Z)"
            className="h-7 w-7 shrink-0 rounded-md inline-flex items-center justify-center text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 disabled:opacity-35 disabled:pointer-events-none transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            disabled={!canRedo}
            onClick={handleRedo}
            title="Повторить (Ctrl+Y)"
            aria-label="Повторить (Ctrl+Y)"
            className="h-7 w-7 shrink-0 rounded-md inline-flex items-center justify-center text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 disabled:opacity-35 disabled:pointer-events-none transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Right Zone: Install PWA + Save Project (IndexedDB) + Export .board.json + Google Drive Sync & OAuth */}
        <div className="flex items-center justify-end gap-1.5 shrink-0">
          <PWAInstallButton
            onInstalled={() => showToast('Приложение «Лист» установлено на ПК', 'success')}
          />

          <button
            type="button"
            disabled={isSavingProject}
            onClick={() => void handleManualSaveProject()}
            title={
              activeProject.localSaveDir
                ? `Сохранить проект в папку «${activeProject.localSaveDir}» (Ctrl+S)`
                : isDesktopApp
                  ? 'Сохранить проект и обновить автосохранение (Ctrl+S)'
                  : 'Сохранить проект в локальное хранилище (Ctrl+S)'
            }
            aria-label="Сохранить проект"
            className="h-8 px-2 2xl:px-2.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 disabled:opacity-60 text-zinc-800 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            {isSavingProject ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500 shrink-0" />
            ) : justSavedProject ? (
              <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            ) : (
              <Save className="w-3.5 h-3.5 text-zinc-600 shrink-0" />
            )}
            <span className="hidden 2xl:inline">
              {justSavedProject ? 'Сохранено' : 'Сохранить'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleSaveToDisk}
            title="Экспортировать текущий проект целиком в файл .board.json"
            aria-label="Экспортировать текущий проект в .board.json"
            className="h-8 px-2 min-[1680px]:px-2.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-zinc-800 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            <HardDriveDownload className="w-3.5 h-3.5 text-zinc-600 shrink-0" />
            <span className="hidden min-[1680px]:inline">.board.json</span>
          </button>

          <div className="w-px h-5 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          {/* Compact Google Drive Sync Status */}
          <div
            title={
              activeProject.driveFileName && activeProject.driveSyncedAt
                ? `Файл: ${activeProject.driveFileName} · Синхронизировано: ${formatProjectUpdatedAt(
                    activeProject.driveSyncedAt
                  )}`
                : activeProjectSyncStatus === 'saving'
                  ? 'Синхронизация с Google Диском…'
                  : activeProjectSyncStatus === 'synced'
                    ? 'Синхронизировано с Google Диском'
                    : 'Не синхронизировано с Google Диском'
            }
            aria-live="polite"
            className="h-8 px-2 rounded-md bg-white border border-zinc-200/80 text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            {activeProjectSyncStatus === 'saving' ? (
              <>
                <Loader2 className="w-3 h-3 animate-spin text-blue-600 shrink-0" />
                <span className="text-blue-700 font-medium hidden 2xl:inline">Сохраняется…</span>
              </>
            ) : activeProjectSyncStatus === 'synced' ? (
              <>
                <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                <span className="text-zinc-700 font-medium hidden 2xl:inline">Синхронизировано</span>
              </>
            ) : (
              <>
                <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
                <span className="text-zinc-600 hidden 2xl:inline">Не синхронизировано</span>
              </>
            )}
          </div>

          <button
            type="button"
            disabled={isUploadingDrive}
            onClick={handleSyncDriveClick}
            title="Синхронизировать текущий проект целиком с Google Диском"
            aria-label="Синхронизировать текущий проект с Google Диском"
            className="h-8 px-2 xl:px-2.5 rounded-md bg-zinc-900 hover:bg-zinc-800 disabled:opacity-60 text-white text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            {isUploadingDrive ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="hidden xl:inline">Синхронизировать</span>
          </button>

          {hasDriveToken && googleUser ? (
            <button
              type="button"
              onClick={handleGoogleSignOut}
              title={`Выйти из аккаунта Google (${googleUser.email ?? ''})`}
              aria-label={`Выйти из аккаунта Google (${googleUser.email ?? ''})`}
              className="h-8 px-2 xl:px-2.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-zinc-700 hover:text-zinc-950 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="hidden xl:inline">Выйти</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={isSigningInDrive && !isDesktopApp}
              onClick={
                isSigningInDrive && isDesktopApp
                  ? () => void handleCancelGoogleSignIn()
                  : handleGoogleSignIn
              }
              title={
                isSigningInDrive && isDesktopApp
                  ? 'Ожидание входа в системном браузере — нажмите, чтобы отменить'
                  : 'Войти через Google для синхронизации с Google Диском'
              }
              aria-label={
                isSigningInDrive
                  ? isDesktopApp
                    ? 'Отменить ожидание входа через Google'
                    : 'Вход через Google…'
                  : 'Войти через Google'
              }
              className="gsi-material-button gsi-material-button-sm shrink-0 whitespace-nowrap"
            >
              <svg
                version="1.1"
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 48 48"
                className="w-4 h-4 shrink-0 block"
              >
                <path
                  fill="#EA4335"
                  d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                />
                <path
                  fill="#4285F4"
                  d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                />
                <path
                  fill="#FBBC05"
                  d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                />
                <path
                  fill="#34A853"
                  d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                />
                <path fill="none" d="M0 0h48v48H0z" />
              </svg>
              <span className="hidden xl:inline">
                {isSigningInDrive
                  ? isDesktopApp
                    ? 'Отменить вход…'
                    : 'Вход…'
                  : 'Войти через Google'}
              </span>
            </button>
          )}
        </div>
      </header>

      {/* Main Body: Collapsible Left Sidebar + Full-Width Infinite White Board */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Collapsible Sidebar */}
        {sidebarOpen && (
          <BoardsSidebar
            boards={activeProject.boards}
            activeBoardId={activeBoard.id}
            editingBoardId={editingBoardId}
            editingBoardName={editingBoardName}
            confirmDeleteBoardId={confirmDeleteBoardId}
            googleUserEmail={googleUser?.email}
            showGoogleAccountFooter={Boolean(googleUser && hasDriveToken)}
            onCreateBoard={handleCreateBoard}
            onSelectBoard={handleSelectBoard}
            onStartRenameBoard={handleStartRenameSidebarBoard}
            onEditingBoardNameChange={setEditingBoardName}
            onCommitRenameBoard={commitBoardRename}
            onCancelRenameBoard={handleCancelRenameBoard}
            onRequestDeleteBoard={setConfirmDeleteBoardId}
            onConfirmDeleteBoard={handleDeleteBoard}
            onCancelDeleteBoard={handleCancelDeleteBoard}
            onReorderBoards={handleReorderBoards}
            onUpdateBoardThumbnail={handleUpdateBoardThumbnail}
            onNotify={showToast}
            onGoogleSignOut={handleGoogleSignOut}
          />
        )}

        {/* Center Full-Width Pure White Infinite Sheet */}
        <div
          onDragEnter={handleSheetDragEnter}
          onDragOver={handleSheetDragOver}
          onDragLeave={handleSheetDragLeave}
          onDrop={handleSheetDrop}
          className="relative flex-1 min-w-0 h-full overflow-hidden bg-white"
        >
          <main
            ref={scrollContainerRef}
            onScroll={handleSheetScroll}
            className="relative w-full h-full overflow-y-auto bg-white"
          >
            {activeTool === 'brush' && (
              <BrushControlsBar
                brushType={brushType}
                brushConfig={activeBrushConfig}
                collapsed={brushBarCollapsed}
                onToggleCollapsed={handleToggleBrushBarCollapsed}
                onSelectBrushType={setBrushType}
                onUpdateBrushConfig={handleUpdateBrushConfig}
              />
            )}

            {activeTool !== 'brush' &&
              (activeTool === 'text' || selectedTextItemForBar !== null) && (
                <TextControlsBar
                  style={activeTextControlStyle}
                  hasSelection={selectedTextItemForBar !== null}
                  onUpdateStyle={handleUpdateTextStyle}
                  onDuplicateSelected={
                    selectedTextItemForBar ? handleDuplicateSelectedTextFromBar : undefined
                  }
                  onDeleteSelected={
                    selectedTextItemForBar ? handleDeleteSelectedTextFromBar : undefined
                  }
                />
              )}

            <BoardCanvas
              key={activeBoard.id}
              boardId={activeBoard.id}
              sheetHeight={activeBoard.sheetHeight}
              strokes={activeBoard.data.strokes}
              images={activeBoard.data.images}
              texts={activeBoard.data.texts}
              selectedStrokeId={selectedStrokeId}
              selectedImageId={selectedImageId}
              selectedTextId={selectedTextId}
              multiSelection={multiSelection}
              editingTextId={editingTextId}
              activeTool={activeTool}
              brushType={brushType}
              brushConfig={activeBrushConfig}
              scrollContainerRef={scrollContainerRef}
              onCommitStroke={handleCommitStroke}
              onEraseStrokes={handleEraseStrokes}
              onSelectStroke={handleSelectStroke}
              onCommitStrokeTransform={handleCommitStrokeTransform}
              onUpdateStrokeStyle={handleUpdateStrokeStyle}
              onDeleteStroke={handleDeleteStroke}
              onDuplicateStroke={handleDuplicateStroke}
              onMoveStrokeLayer={handleMoveStrokeLayer}
              onSelectImage={handleSelectImage}
              onCommitImageTransform={handleCommitImageTransform}
              onDeleteImage={handleDeleteImage}
              onDuplicateImage={handleDuplicateImage}
              onMoveImageLayer={handleMoveImageLayer}
              onCreateTextAtPoint={handleCreateTextAtPoint}
              onSelectText={handleSelectText}
              onStartEditText={handleStartEditText}
              onTextDraftChange={handleTextDraftChange}
              onCommitTextContent={handleCommitTextContent}
              onInlineFormatStateChange={setInlineFormatState}
              onCommitTextTransform={handleCommitTextTransform}
              onDeleteText={handleDeleteText}
              onDuplicateText={handleDuplicateText}
              onSetMultiSelection={handleSetMultiSelection}
              onCommitGroupMove={handleCommitGroupMove}
              onGroupSelected={handleGroupSelected}
              onUngroupSelected={handleUngroupSelected}
              onDuplicateSelected={handleDuplicateSelected}
              onDeleteSelected={handleDeleteSelected}
              onRequestExpandSheet={handleRequestExpandSheet}
            />

            {/* Bottom Manual Expansion Strip */}
            <div
              onPointerDown={() => {
                handleSetMultiSelection(EMPTY_BOARD_SELECTION);
              }}
              className="w-full border-t border-zinc-100 bg-white px-6 py-8 flex flex-col items-center justify-center gap-2.5"
            >
              <button
                type="button"
                onClick={expandActiveBoardDownward}
                className="h-9 px-4 rounded-md border border-zinc-200 bg-white hover:bg-zinc-50 hover:border-zinc-300 text-zinc-700 hover:text-zinc-950 text-sm font-medium inline-flex items-center gap-2 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
              >
                <ArrowDown className="w-4 h-4 text-zinc-500" />
                <span>+ Добавить пространство вниз</span>
              </button>
              <span className="text-xs text-zinc-400 font-mono-tabular">
                Высота листа · {activeBoard.sheetHeight} px
              </span>
            </div>
          </main>

          {/* Drag-and-drop visual frame */}
          {isDragOverSheet && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-3 z-40 rounded-xl border-2 border-dashed border-blue-500 bg-blue-50/60 backdrop-blur-[1px] flex items-center justify-center"
            >
              <div className="bg-white border border-zinc-200 rounded-lg shadow-md px-5 py-3 flex items-center gap-2.5 text-sm font-medium text-zinc-900">
                <ImagePlus className="w-4 h-4 text-blue-600 shrink-0" />
                <span>Отпустите, чтобы вставить картинку на лист</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modal: Google Sign-In for Drive Export */}
      {driveModalMode === 'auth' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-auth-title"
          className="fixed inset-0 z-50 bg-zinc-950/30 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-sm bg-white border border-zinc-200 rounded-xl shadow-xl p-6 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="drive-auth-title" className="text-base font-semibold text-zinc-950">
                  {hasDriveToken && googleUser
                    ? 'Обновить доступ к Google Диску'
                    : 'Выгрузка в Google Диск'}
                </h2>
                <p className="mt-1.5 text-sm text-zinc-600 leading-relaxed">
                  {hasDriveToken && googleUser
                    ? `Срок действия токена доступа для ${googleUser.email ?? 'аккаунта Google'} истёк. Подтвердите доступ, чтобы продолжить работу с Google Диском.`
                    : `Войдите в аккаунт Google, чтобы сохранить файл проекта «${activeProject.name}» на ваш Google Диск.`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (isSigningInDrive) {
                    void handleCancelGoogleSignIn();
                  }
                  pendingDriveActionRef.current = { type: 'none' };
                  setDriveAuthError(null);
                  setDriveModalMode('none');
                }}
                aria-label="Закрыть"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {driveAuthError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-900 leading-relaxed"
              >
                {driveAuthError}
              </div>
            )}

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                disabled={isSigningInDrive}
                onClick={handleGoogleSignIn}
                className="gsi-material-button w-full"
              >
                <svg
                  version="1.1"
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 48 48"
                  className="w-[18px] h-[18px] shrink-0 block"
                >
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                  <path fill="none" d="M0 0h48v48H0z" />
                </svg>
                <span>
                  {isSigningInDrive
                    ? isDesktopApp
                      ? 'Ожидание входа в браузере…'
                      : 'Вход…'
                    : hasDriveToken && googleUser
                      ? 'Обновить доступ через Google'
                      : 'Войти через Google'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  if (isSigningInDrive) {
                    void handleCancelGoogleSignIn();
                    return;
                  }
                  pendingDriveActionRef.current = { type: 'none' };
                  setDriveAuthError(null);
                  setDriveModalMode('none');
                }}
                className="h-9 px-4 rounded-md text-sm text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                {isSigningInDrive && isDesktopApp ? 'Отменить ожидание входа' : 'Отмена'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Explicit Confirmation Before Updating Existing Google Drive File */}
      {driveModalMode === 'overwrite' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-overwrite-title"
          className="fixed inset-0 z-50 bg-zinc-950/30 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-white border border-zinc-200 rounded-xl shadow-xl p-6 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="drive-overwrite-title" className="text-base font-semibold text-zinc-950">
                  Обновить файл на Google Диске?
                </h2>
                <p className="mt-1.5 text-sm text-zinc-600 leading-relaxed">
                  Проект уже сохранён в Google Диске как «
                  {activeProject.driveFileName ?? buildProjectFileName(activeProject.name)}» (
                  {formatBoardCount(activeProject.boards.length)}). Перезаписать существующий файл
                  или создать новую копию?
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDriveModalMode('none')}
                aria-label="Закрыть"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDriveModalMode('none')}
                className="h-9 px-3.5 rounded-md text-sm text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="button"
                disabled={isUploadingDrive}
                onClick={() => void executeDriveUpload('create')}
                className="h-9 px-3.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-50 text-sm font-medium text-zinc-800 transition-colors cursor-pointer"
              >
                Сохранить копией
              </button>
              <button
                type="button"
                disabled={isUploadingDrive}
                onClick={() => void executeDriveUpload('overwrite')}
                className="h-9 px-4 rounded-md bg-zinc-900 hover:bg-zinc-800 text-sm font-medium text-white transition-colors cursor-pointer"
              >
                Перезаписать файл
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Conflict Resolution When Opening Drive Project With Unsynced Local Copy */}
      {driveConflict && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-conflict-title"
          className="fixed inset-0 z-[60] bg-zinc-950/35 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-white border border-zinc-200 rounded-xl shadow-xl p-6 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="drive-conflict-title" className="text-base font-semibold text-zinc-950">
                  Локальная копия отличается от Google Диска
                </h2>
                <p className="mt-1.5 text-sm text-zinc-600 leading-relaxed">
                  В браузере уже есть проект «{driveConflict.existing.name}» с несинхронизированными
                  изменениями. Заменить его версией из Google Диска или открыть как отдельный проект?
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDriveConflict(null)}
                aria-label="Закрыть"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDriveConflict(null)}
                className="h-9 px-3.5 rounded-md text-sm text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => void applyOpenedDriveProject(driveConflict.downloaded, 'copy')}
                className="h-9 px-3.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-50 text-sm font-medium text-zinc-800 transition-colors cursor-pointer"
              >
                Открыть как копию
              </button>
              <button
                type="button"
                onClick={() => void applyOpenedDriveProject(driveConflict.downloaded, 'replace')}
                className="h-9 px-4 rounded-md bg-zinc-900 hover:bg-zinc-800 text-sm font-medium text-white transition-colors cursor-pointer"
              >
                Заменить локальную
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: My Projects Manager */}
      <ProjectsModal
        open={projectsModalOpen}
        initialTab={projectsModalTab}
        projects={workspace.projects}
        activeProjectId={activeProject.id}
        activeProjectSyncStatus={activeProjectSyncStatus}
        googleUserEmail={googleUser?.email ?? null}
        hasDriveToken={hasDriveToken}
        driveTokenNeedsRefresh={driveTokenNeedsRefresh}
        isSigningInDrive={isSigningInDrive}
        isSyncingDrive={isUploadingDrive}
        driveFiles={driveFiles}
        isLoadingDriveFiles={isLoadingDriveFiles}
        driveFilesError={driveFilesError}
        driveAuthError={driveAuthError}
        openingDriveFileId={openingDriveFileId}
        isDesktopApp={isDesktopApp}
        autosaveDir={autosaveDir}
        onClose={() => setProjectsModalOpen(false)}
        onOpenProject={handleSelectProject}
        onCreateProject={(name) => handleCreateProject(name)}
        onRenameProject={handleRenameProject}
        onDeleteProject={deleteProjectById}
        onExportProject={(project) => void handleExportProject(project)}
        onSelectProjectFolder={(projectId) => void handleSelectProjectFolder(projectId)}
        onOpenProjectFolder={(dirPath) => void handleOpenProjectFolder(dirPath)}
        onOpenAutosaveDir={() => void handleOpenAutosaveDir()}
        onImportProjectFile={(file) => void importProjectFromFile(file)}
        onTriggerImportDialog={() => fileInputRef.current?.click()}
        onGoogleSignIn={() => void handleGoogleSignIn()}
        onCancelGoogleSignIn={() => void handleCancelGoogleSignIn()}
        onGoogleSignOut={() => void handleGoogleSignOut()}
        onSyncActiveProject={handleSyncDriveClick}
        onRefreshDriveFiles={() => void fetchDriveFiles()}
        onOpenDriveFile={(file) => void handleOpenDriveFile(file)}
      />

      {/* Modal: Confirm Project Deletion (from quick dropdown) */}
      {projectToDelete && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-project-title"
          className="fixed inset-0 z-50 bg-zinc-950/30 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-sm bg-white border border-zinc-200 rounded-xl shadow-xl p-6 space-y-5">
            <div>
              <h2 id="delete-project-title" className="text-base font-semibold text-zinc-950">
                Удалить проект «{projectToDelete.name}»?
              </h2>
              <p className="mt-1.5 text-sm text-zinc-600 leading-relaxed">
                Все доски внутри этого проекта ({formatBoardCount(projectToDelete.boards.length)})
                будут безвозвратно удалены из локального хранилища браузера.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setProjectToDelete(null)}
                className="h-9 px-3.5 rounded-md text-sm text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={confirmDeleteProject}
                className="h-9 px-4 rounded-md bg-red-600 hover:bg-red-700 text-sm font-medium text-white transition-colors cursor-pointer"
              >
                Удалить
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quiet Offline Status */}
      <OfflineIndicator />

      {/* Quiet Toast Feedback */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-4 right-4 z-[70] max-w-md rounded-lg border px-3.5 py-2.5 shadow-md text-sm flex items-center gap-3 ${
            toast.tone === 'error'
              ? 'bg-red-50 border-red-200 text-red-900'
              : 'bg-white border-zinc-200 text-zinc-900'
          }`}
        >
          <span>{toast.text}</span>
          {toast.linkUrl && toast.linkLabel && (
            <a
              href={toast.linkUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline font-medium whitespace-nowrap shrink-0"
            >
              {toast.linkLabel}
            </a>
          )}
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="Закрыть уведомление"
            className="text-zinc-400 hover:text-zinc-700 shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
