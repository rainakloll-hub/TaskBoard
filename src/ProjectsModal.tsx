import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Cloud,
  CloudOff,
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { DriveProjectFile } from './googleDrive';
import {
  countProjectAssets,
  formatBoardCount,
  formatImageCount,
  formatProjectCount,
  formatProjectUpdatedAt,
  isProjectJsonFile,
  Project,
} from './projectStorage';

export type ProjectSyncStatus = 'unsynced' | 'saving' | 'synced';

interface ProjectsModalProps {
  open: boolean;
  initialTab?: 'local' | 'drive';
  projects: Project[];
  activeProjectId: string;
  activeProjectSyncStatus: ProjectSyncStatus;
  googleUserEmail: string | null;
  hasDriveToken: boolean;
  driveTokenNeedsRefresh?: boolean;
  isSigningInDrive: boolean;
  isSyncingDrive: boolean;
  driveFiles: DriveProjectFile[];
  isLoadingDriveFiles: boolean;
  driveFilesError: string | null;
  driveAuthError?: string | null;
  openingDriveFileId: string | null;
  isDesktopApp: boolean;
  autosaveDir: string | null;
  onClose: () => void;
  onOpenProject: (projectId: string) => void;
  onCreateProject: (name: string) => void;
  onRenameProject: (projectId: string, nextName: string) => void;
  onDeleteProject: (projectId: string) => void;
  onExportProject: (project: Project) => void;
  onSelectProjectFolder: (projectId: string) => void;
  onOpenProjectFolder: (dirPath: string) => void;
  onOpenAutosaveDir: () => void;
  onImportProjectFile: (file: File) => void;
  onTriggerImportDialog: () => void;
  onGoogleSignIn: () => void;
  onCancelGoogleSignIn?: () => void;
  onGoogleSignOut: () => void;
  onSyncActiveProject: () => void;
  onRefreshDriveFiles: () => void;
  onOpenDriveFile: (file: DriveProjectFile) => void;
}

const formatDriveFileSize = (rawSize?: string): string | null => {
  if (!rawSize) return null;
  const bytes = Number(rawSize);
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
};

const GoogleLogoIcon: React.FC<{ className?: string }> = ({ className = 'w-[18px] h-[18px]' }) => (
  <svg
    version="1.1"
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 48 48"
    className={`${className} shrink-0 block`}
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
);

export const ProjectsModal: React.FC<ProjectsModalProps> = ({
  open,
  initialTab = 'local',
  projects,
  activeProjectId,
  activeProjectSyncStatus,
  googleUserEmail,
  hasDriveToken,
  driveTokenNeedsRefresh = false,
  isSigningInDrive,
  isSyncingDrive,
  driveFiles,
  isLoadingDriveFiles,
  driveFilesError,
  driveAuthError,
  openingDriveFileId,
  isDesktopApp,
  autosaveDir,
  onClose,
  onOpenProject,
  onCreateProject,
  onRenameProject,
  onDeleteProject,
  onExportProject,
  onSelectProjectFolder,
  onOpenProjectFolder,
  onOpenAutosaveDir,
  onImportProjectFile,
  onTriggerImportDialog,
  onGoogleSignIn,
  onCancelGoogleSignIn,
  onGoogleSignOut,
  onSyncActiveProject,
  onRefreshDriveFiles,
  onOpenDriveFile,
}) => {
  const [activeTab, setActiveTab] = useState<'local' | 'drive'>(initialTab);
  const [searchQuery, setSearchQuery] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renamingValue, setRenamingValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const dragDepthRef = useRef(0);
  const createInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    } else {
      setSearchQuery('');
      setIsCreating(false);
      setNewProjectName('');
      setRenamingId(null);
      setRenamingValue('');
      setConfirmDeleteId(null);
      setIsDragOver(false);
      dragDepthRef.current = 0;
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (renamingId) {
        setRenamingId(null);
        setRenamingValue('');
        return;
      }
      if (isCreating) {
        setIsCreating(false);
        setNewProjectName('');
        return;
      }
      if (confirmDeleteId) {
        setConfirmDeleteId(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, renamingId, isCreating, confirmDeleteId, onClose]);

  useEffect(() => {
    if (isCreating && createInputRef.current) {
      createInputRef.current.focus();
      createInputRef.current.select();
    }
  }, [isCreating]);

  const sortedAndFiltered = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const sorted = [...projects].sort((a, b) => {
      const tA = Date.parse(a.updatedAt) || 0;
      const tB = Date.parse(b.updatedAt) || 0;
      return tB - tA;
    });

    if (!query) return sorted;

    return sorted.filter((project) => {
      if (project.name.toLowerCase().includes(query)) return true;
      return project.boards.some((board) => board.name.toLowerCase().includes(query));
    });
  }, [projects, searchQuery]);

  const filteredDriveFiles = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return driveFiles;
    return driveFiles.filter((file) => file.name.toLowerCase().includes(query));
  }, [driveFiles, searchQuery]);

  if (!open) return null;

  const startCreate = () => {
    setActiveTab('local');
    setRenamingId(null);
    setConfirmDeleteId(null);
    setNewProjectName(`Проект ${projects.length + 1}`);
    setIsCreating(true);
  };

  const commitCreate = (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmed = newProjectName.trim() || `Проект ${projects.length + 1}`;
    onCreateProject(trimmed);
    setIsCreating(false);
    setNewProjectName('');
    onClose();
  };

  const startRename = (project: Project) => {
    setIsCreating(false);
    setConfirmDeleteId(null);
    setRenamingId(project.id);
    setRenamingValue(project.name);
  };

  const commitRename = (projectId: string) => {
    const trimmed = renamingValue.trim();
    if (trimmed) {
      onRenameProject(projectId, trimmed);
    }
    setRenamingId(null);
    setRenamingValue('');
  };

  const hasDraggedFiles = (dt: DataTransfer | null): boolean =>
    Boolean(dt && Array.from(dt.types).includes('Files'));

  const handleDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragOver(false);

    const files = Array.from(event.dataTransfer.files);
    const projectFile = files.find(isProjectJsonFile) ?? files[0];
    if (projectFile) {
      onImportProjectFile(projectFile);
    }
  };

  const syncStatusLabel =
    activeProjectSyncStatus === 'saving'
      ? 'Сохраняется…'
      : activeProjectSyncStatus === 'synced'
      ? 'Синхронизировано'
      : 'Не синхронизировано';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="my-projects-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 bg-zinc-950/35 flex items-center justify-center p-4 sm:p-6"
    >
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="relative w-full max-w-3xl max-h-[84vh] bg-white border border-zinc-200 rounded-xl shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 pt-4 pb-3 border-b border-zinc-200 flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h2
              id="my-projects-title"
              className="text-lg font-semibold text-zinc-950 tracking-tight"
            >
              Мои проекты
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span className="font-mono-tabular">{formatProjectCount(projects.length)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {isDesktopApp
                  ? 'IndexedDB + автосохранение + Google Диск'
                  : 'IndexedDB + Google Диск'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть окно проектов"
            className="h-8 w-8 rounded-md text-zinc-400 hover:text-zinc-900 hover:bg-zinc-100 inline-flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Bar */}
        <div className="px-6 bg-white border-b border-zinc-200 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-1" role="tablist" aria-label="Источник проектов">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'local'}
              onClick={() => setActiveTab('local')}
              className={`relative px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'local'
                  ? 'text-zinc-950'
                  : 'text-zinc-500 hover:text-zinc-800'
              }`}
            >
              <span>Локальные ({projects.length})</span>
              {activeTab === 'local' && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-zinc-950 rounded-t" />
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'drive'}
              onClick={() => {
                setActiveTab('drive');
                if (hasDriveToken && driveFiles.length === 0 && !isLoadingDriveFiles) {
                  onRefreshDriveFiles();
                }
              }}
              className={`relative px-3 py-2.5 text-sm font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'drive'
                  ? 'text-zinc-950'
                  : 'text-zinc-500 hover:text-zinc-800'
              }`}
            >
              <Cloud className="w-3.5 h-3.5" />
              <span>Google Диск</span>
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full ${
                  hasDriveToken ? 'bg-emerald-500' : 'bg-zinc-300'
                }`}
              />
              {activeTab === 'drive' && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-zinc-950 rounded-t" />
              )}
            </button>
          </div>

          {hasDriveToken && googleUserEmail && (
            <div className="hidden sm:flex items-center gap-2 text-xs text-zinc-500 min-w-0">
              <span className="truncate max-w-[190px]" title={googleUserEmail}>
                {googleUserEmail}
              </span>
              <button
                type="button"
                onClick={onGoogleSignOut}
                className="px-2 py-1 rounded text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                <LogOut className="w-3 h-3" />
                <span>Выйти</span>
              </button>
            </div>
          )}
        </div>

        {/* Action Bar */}
        {activeTab === 'local' ? (
          <div className="px-6 py-3.5 bg-[#F8F9FA] border-b border-zinc-200 flex flex-wrap items-center gap-2.5 shrink-0">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-zinc-400 pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Поиск проектов и досок…"
                aria-label="Поиск проектов и досок"
                className="w-full h-9 pl-9 pr-8 rounded-md bg-white border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Очистить поиск"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-zinc-400 hover:text-zinc-700 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onTriggerImportDialog}
              className="h-9 px-3.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-zinc-800 text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
            >
              <Upload className="w-4 h-4 text-zinc-600" />
              <span>Импорт .board.json</span>
            </button>

            <button
              type="button"
              onClick={startCreate}
              className="h-9 px-4 rounded-md bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Новый проект</span>
            </button>
          </div>
        ) : (
          hasDriveToken && (
            <div className="px-6 py-3.5 bg-[#F8F9FA] border-b border-zinc-200 flex flex-wrap items-center gap-2.5 shrink-0">
              <div className="relative flex-1 min-w-[180px]">
                <Search className="w-4 h-4 text-zinc-400 pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Поиск файлов в Google Диске…"
                  aria-label="Поиск файлов в Google Диске"
                  className="w-full h-9 pl-9 pr-8 rounded-md bg-white border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 transition-colors"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Очистить поиск"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-zinc-400 hover:text-zinc-700 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={isLoadingDriveFiles}
                onClick={onRefreshDriveFiles}
                className="h-9 px-3 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 disabled:opacity-60 text-zinc-800 text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-zinc-600 ${isLoadingDriveFiles ? 'animate-spin' : ''}`} />
                <span>Обновить</span>
              </button>

              <button
                type="button"
                disabled={isSyncingDrive}
                onClick={onSyncActiveProject}
                className="h-9 px-3.5 rounded-md bg-zinc-900 hover:bg-zinc-800 disabled:opacity-60 text-white text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                {isSyncingDrive ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Cloud className="w-3.5 h-3.5" />
                )}
                <span>Синхронизировать текущий</span>
              </button>
            </div>
          )
        )}

        {/* Inline New Project Form */}
        {activeTab === 'local' && isCreating && (
          <form
            onSubmit={commitCreate}
            className="px-6 py-3.5 border-b border-zinc-200 bg-white flex flex-wrap items-center gap-2.5 shrink-0"
          >
            <input
              ref={createInputRef}
              type="text"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              placeholder="Название нового проекта"
              aria-label="Название нового проекта"
              className="flex-1 min-w-[200px] h-9 px-3 rounded-md bg-white border border-blue-500 text-sm text-zinc-900 focus:outline-none"
            />
            <button
              type="submit"
              className="h-9 px-4 rounded-md bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer"
            >
              Создать и открыть
            </button>
            <button
              type="button"
              onClick={() => {
                setIsCreating(false);
                setNewProjectName('');
              }}
              className="h-9 px-3 rounded-md text-sm text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
            >
              Отмена
            </button>
          </form>
        )}

        {/* Body */}
        {activeTab === 'local' ? (
          <div className="flex-1 overflow-y-auto divide-y divide-zinc-100">
            {sortedAndFiltered.length === 0 ? (
              <div className="px-6 py-16 text-center space-y-3">
                <p className="text-sm font-medium text-zinc-800">
                  По запросу «{searchQuery}» проекты не найдены
                </p>
                <p className="text-xs text-zinc-500">
                  Попробуйте изменить запрос или создайте новый проект.
                </p>
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="h-8 px-3.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-50 text-xs font-medium text-zinc-700 cursor-pointer"
                  >
                    Сбросить поиск
                  </button>
                </div>
              </div>
            ) : (
              sortedAndFiltered.map((project) => {
                const isActive = project.id === activeProjectId;
                const isRenaming = renamingId === project.id;
                const isConfirmingDelete = confirmDeleteId === project.id;
                const stats = countProjectAssets(project);
                const previewBoards = project.boards.slice(0, 4).map((b) => b.name);
                const remainingBoards = Math.max(0, project.boards.length - previewBoards.length);
                const isProjectSynced =
                  Boolean(project.driveFileId) &&
                  Boolean(project.driveSyncedUpdatedAt) &&
                  project.driveSyncedUpdatedAt === project.updatedAt;

                return (
                  <div
                    key={project.id}
                    className={`px-6 py-4 transition-colors ${
                      isActive ? 'bg-[#F8F9FA]' : 'bg-white hover:bg-zinc-50/70'
                    }`}
                  >
                    {isConfirmingDelete ? (
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-red-700">
                            Удалить проект «{project.name}»?
                          </p>
                          <p className="mt-0.5 text-xs text-zinc-600">
                            Все доски внутри ({formatBoardCount(stats.boardCount)}) будут безвозвратно
                            удалены из браузера.
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="h-8 px-3 rounded-md text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-200/70 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            Отмена
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onDeleteProject(project.id);
                              setConfirmDeleteId(null);
                            }}
                            className="h-8 px-3.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            Удалить проект
                          </button>
                        </div>
                      </div>
                    ) : isRenaming ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          autoFocus
                          value={renamingValue}
                          onChange={(e) => setRenamingValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitRename(project.id);
                            if (e.key === 'Escape') {
                              setRenamingId(null);
                              setRenamingValue('');
                            }
                          }}
                          aria-label="Новое название проекта"
                          className="flex-1 min-w-[200px] h-9 px-3 rounded-md bg-white border border-blue-500 text-sm text-zinc-900 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => commitRename(project.id)}
                          className="h-9 px-3.5 rounded-md bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Сохранить</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingId(null);
                            setRenamingValue('');
                          }}
                          className="h-9 px-3 rounded-md text-xs text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Отмена
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            onOpenProject(project.id);
                            onClose();
                          }}
                          className="flex-1 min-w-0 text-left group cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600 rounded-md"
                        >
                          <div className="flex items-baseline gap-2 min-w-0">
                            <span className="text-sm font-semibold text-zinc-950 group-hover:underline truncate">
                              {project.name}
                            </span>
                            {isActive && (
                              <span className="text-xs font-medium text-zinc-500 whitespace-nowrap shrink-0">
                                · Открыт
                              </span>
                            )}
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-500">
                            <span className="font-mono-tabular">
                              {formatBoardCount(stats.boardCount)}
                            </span>
                            {stats.imageCount > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">
                                  {formatImageCount(stats.imageCount)}
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="font-mono-tabular">
                              Обновлён: {formatProjectUpdatedAt(project.updatedAt)}
                            </span>
                            {project.driveFileId && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span
                                  className={
                                    isProjectSynced ? 'text-emerald-700' : 'text-amber-700'
                                  }
                                >
                                  {isProjectSynced
                                    ? 'Синхронизировано с Drive'
                                    : 'Есть несинхронизированные правки'}
                                </span>
                              </>
                            )}
                          </div>

                          <p className="mt-1 text-xs text-zinc-400 truncate">
                            Доски: {previewBoards.join(', ')}
                            {remainingBoards > 0 ? ` и ещё ${remainingBoards}` : ''}
                          </p>
                          {project.localSaveDir && (
                            <p
                              title={`Папка сохранения: ${project.localSaveDir}`}
                              className="mt-0.5 text-xs text-zinc-500 truncate flex items-center gap-1"
                            >
                              <FolderOpen className="w-3 h-3 text-zinc-400 shrink-0" />
                              <span className="truncate">{project.localSaveDir}</span>
                            </p>
                          )}
                        </button>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {!isActive && (
                            <button
                              type="button"
                              onClick={() => {
                                onOpenProject(project.id);
                                onClose();
                              }}
                              className="h-8 px-3 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-xs font-medium text-zinc-800 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                            >
                              <FolderOpen className="w-3.5 h-3.5 text-zinc-500" />
                              <span>Открыть</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onSelectProjectFolder(project.id)}
                            title={
                              project.localSaveDir
                                ? `Сменить папку сохранения (${project.localSaveDir})`
                                : 'Выбрать папку для сохранения проекта'
                            }
                            aria-label={
                              project.localSaveDir
                                ? `Сменить папку сохранения проекта «${project.name}»`
                                : `Выбрать папку сохранения для проекта «${project.name}»`
                            }
                            className={`h-8 w-8 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
                              project.localSaveDir
                                ? 'text-blue-600 hover:text-blue-700 hover:bg-blue-50'
                                : 'text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70'
                            }`}
                          >
                            <FolderInput className="w-3.5 h-3.5" />
                          </button>

                          {isDesktopApp && project.localSaveDir && (
                            <button
                              type="button"
                              onClick={() => onOpenProjectFolder(project.localSaveDir!)}
                              title={`Открыть папку: ${project.localSaveDir}`}
                              aria-label={`Открыть папку проекта «${project.name}»`}
                              className="h-8 w-8 rounded-md text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70 inline-flex items-center justify-center transition-colors cursor-pointer"
                            >
                              <FolderOpen className="w-3.5 h-3.5" />
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => startRename(project)}
                            title="Переименовать проект"
                            aria-label={`Переименовать проект «${project.name}»`}
                            className="h-8 w-8 rounded-md text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70 inline-flex items-center justify-center transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => onExportProject(project)}
                            title="Экспортировать проект в файл .board.json"
                            aria-label={`Экспортировать проект «${project.name}»`}
                            className="h-8 w-8 rounded-md text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70 inline-flex items-center justify-center transition-colors cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setRenamingId(null);
                              setIsCreating(false);
                              setConfirmDeleteId(project.id);
                            }}
                            title="Удалить проект"
                            aria-label={`Удалить проект «${project.name}»`}
                            className="h-8 w-8 rounded-md text-zinc-500 hover:text-red-600 hover:bg-red-50 inline-flex items-center justify-center transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto">
            {!hasDriveToken ? (
              <div className="px-6 py-14 flex flex-col items-center text-center max-w-md mx-auto space-y-4">
                <div className="w-11 h-11 rounded-xl bg-zinc-100 border border-zinc-200 flex items-center justify-center text-zinc-700">
                  <CloudOff className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-base font-semibold text-zinc-950">
                    Войдите через Google
                  </h3>
                  <p className="text-sm text-zinc-600 leading-relaxed">
                    Сохраняйте проекты целиком со всеми досками в Google Диск и открывайте их с
                    других устройств. Доступ запрашивается только к файлам приложения (drive.file).
                  </p>
                </div>
                {driveAuthError && (
                  <div
                    role="alert"
                    className="w-full rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-left text-xs text-red-900 leading-relaxed"
                  >
                    {driveAuthError}
                  </div>
                )}
                <div className="flex flex-col items-center gap-2">
                  <button
                    type="button"
                    disabled={isSigningInDrive}
                    onClick={onGoogleSignIn}
                    className="gsi-material-button"
                  >
                    <GoogleLogoIcon />
                    <span>
                      {isSigningInDrive
                        ? isDesktopApp
                          ? 'Ожидание входа в браузере…'
                          : 'Выполняется вход…'
                        : 'Войти через Google'}
                    </span>
                  </button>
                  {isDesktopApp && isSigningInDrive && onCancelGoogleSignIn && (
                    <button
                      type="button"
                      onClick={onCancelGoogleSignIn}
                      className="h-8 px-3 rounded-md text-xs text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
                    >
                      Отменить ожидание входа
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className="px-6 py-2.5 bg-white border-b border-zinc-100 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-600">
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-500">Текущий проект:</span>
                    <span
                      className={`inline-flex items-center gap-1 font-medium ${
                        activeProjectSyncStatus === 'synced'
                          ? 'text-emerald-700'
                          : activeProjectSyncStatus === 'saving'
                          ? 'text-blue-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {activeProjectSyncStatus === 'saving' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : activeProjectSyncStatus === 'synced' ? (
                        <Check className="w-3 h-3" />
                      ) : (
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                      )}
                      <span>{syncStatusLabel}</span>
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={onGoogleSignOut}
                    className="sm:hidden inline-flex items-center gap-1 text-zinc-600 hover:text-zinc-950 cursor-pointer"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>Выйти ({googleUserEmail})</span>
                  </button>
                </div>

                {driveTokenNeedsRefresh && driveFiles.length > 0 && (
                  <div className="px-6 py-2.5 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
                    <span>
                      Срок действия временного токена Google истёк. Подтвердите доступ, чтобы
                      обновить список файлов.
                    </span>
                    <button
                      type="button"
                      disabled={isSigningInDrive}
                      onClick={onGoogleSignIn}
                      className="h-7 px-2.5 rounded-md bg-white border border-amber-300 hover:bg-amber-100 disabled:opacity-60 text-amber-950 font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                    >
                      {isSigningInDrive ? 'Обновление…' : 'Обновить доступ'}
                    </button>
                  </div>
                )}

                {isLoadingDriveFiles && driveFiles.length === 0 ? (
                  <div className="px-6 py-14 flex items-center justify-center gap-2.5 text-sm text-zinc-500">
                    <Loader2 className="w-4 h-4 animate-spin text-zinc-400" />
                    <span>Загрузка проектов из Google Диска…</span>
                  </div>
                ) : driveTokenNeedsRefresh && driveFiles.length === 0 ? (
                  <div className="px-6 py-14 flex flex-col items-center text-center max-w-md mx-auto space-y-4">
                    <div className="space-y-1.5">
                      <h3 className="text-sm font-semibold text-zinc-950">
                        Требуется обновить доступ к Google Диску
                      </h3>
                      <p className="text-xs text-zinc-600 leading-relaxed">
                        Вы остаётесь в аккаунте{googleUserEmail ? ` (${googleUserEmail})` : ''}, но
                        временный токен Google Диска истёк. Подтвердите доступ, чтобы загрузить
                        список файлов.
                      </p>
                    </div>
                    {driveAuthError && (
                      <div
                        role="alert"
                        className="w-full rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-left text-xs text-red-900 leading-relaxed"
                      >
                        {driveAuthError}
                      </div>
                    )}
                    <div className="flex flex-col items-center gap-2">
                      <button
                        type="button"
                        disabled={isSigningInDrive}
                        onClick={onGoogleSignIn}
                        className="gsi-material-button"
                      >
                        <GoogleLogoIcon />
                        <span>
                          {isSigningInDrive
                            ? isDesktopApp
                              ? 'Ожидание подтверждения в браузере…'
                              : 'Обновление доступа…'
                            : 'Обновить доступ'}
                        </span>
                      </button>
                      {isDesktopApp && isSigningInDrive && onCancelGoogleSignIn && (
                        <button
                          type="button"
                          onClick={onCancelGoogleSignIn}
                          className="h-8 px-3 rounded-md text-xs text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
                        >
                          Отменить ожидание входа
                        </button>
                      )}
                    </div>
                  </div>
                ) : driveFilesError ? (
                  <div className="px-6 py-14 text-center space-y-3">
                    <p className="text-sm font-medium text-red-700">{driveFilesError}</p>
                    <button
                      type="button"
                      onClick={onRefreshDriveFiles}
                      className="h-8 px-3.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-50 text-xs font-medium text-zinc-800 cursor-pointer"
                    >
                      Повторить загрузку
                    </button>
                  </div>
                ) : filteredDriveFiles.length === 0 ? (
                  <div className="px-6 py-14 text-center space-y-2.5">
                    <p className="text-sm font-medium text-zinc-800">
                      {searchQuery
                        ? `В Google Диске не найдено файлов по запросу «${searchQuery}»`
                        : 'В Google Диске пока нет проектов Листа'}
                    </p>
                    <p className="text-xs text-zinc-500 max-w-md mx-auto">
                      {searchQuery
                        ? 'Попробуйте изменить поисковый запрос.'
                        : 'Нажмите «Синхронизировать текущий», чтобы сохранить активный проект со всеми досками в Google Диск.'}
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-100">
                    {filteredDriveFiles.map((file) => {
                      const isOpening = openingDriveFileId === file.id;
                      const linkedLocal = projects.find((p) => p.driveFileId === file.id);
                      const isLinkedActive = linkedLocal?.id === activeProjectId;
                      const boardCountNum = Number(file.appProperties?.boardCount);
                      const formattedSize = formatDriveFileSize(file.size);

                      return (
                        <div
                          key={file.id}
                          className={`px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                            isLinkedActive ? 'bg-[#F8F9FA]' : 'bg-white hover:bg-zinc-50/70'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-2 min-w-0">
                              <span className="text-sm font-semibold text-zinc-950 truncate">
                                {file.name.replace(/\.board\.json$/i, '')}
                              </span>
                              {isLinkedActive && (
                                <span className="text-xs font-medium text-zinc-500 whitespace-nowrap shrink-0">
                                  · Открыт
                                </span>
                              )}
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-500">
                              <span className="truncate max-w-[220px]">{file.name}</span>
                              {Number.isFinite(boardCountNum) && boardCountNum > 0 && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono-tabular">
                                    {formatBoardCount(boardCountNum)}
                                  </span>
                                </>
                              )}
                              {formattedSize && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono-tabular">{formattedSize}</span>
                                </>
                              )}
                              {file.modifiedTime && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono-tabular">
                                    Изменён: {formatProjectUpdatedAt(file.modifiedTime)}
                                  </span>
                                </>
                              )}
                              {linkedLocal && !isLinkedActive && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="text-zinc-600">Есть локальная копия</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {file.webViewLink && (
                              <a
                                href={file.webViewLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="Открыть файл в Google Диске"
                                aria-label={`Открыть ${file.name} в Google Диске`}
                                className="h-8 w-8 rounded-md text-zinc-500 hover:text-zinc-900 hover:bg-zinc-200/70 inline-flex items-center justify-center transition-colors"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            )}

                            <button
                              type="button"
                              disabled={Boolean(openingDriveFileId)}
                              onClick={() => onOpenDriveFile(file)}
                              className="h-8 px-3 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 disabled:opacity-60 text-xs font-medium text-zinc-800 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                            >
                              {isOpening ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500" />
                              ) : (
                                <FolderOpen className="w-3.5 h-3.5 text-zinc-500" />
                              )}
                              <span>{isOpening ? 'Загрузка…' : 'Открыть'}</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Footer Hint */}
        <div className="px-6 py-3 border-t border-zinc-200 bg-[#F8F9FA] flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500 shrink-0">
          <span>
            {activeTab === 'local'
              ? 'Перетащите файл .board.json в это окно, чтобы импортировать проект.'
              : 'Доступ ограничен только файлами этого приложения (scope drive.file).'}
          </span>
          {isDesktopApp ? (
            <button
              type="button"
              onClick={onOpenAutosaveDir}
              title={autosaveDir ? `Открыть: ${autosaveDir}` : 'Открыть папку автосохранений'}
              className="inline-flex items-center gap-1.5 text-zinc-700 hover:text-zinc-950 hover:underline font-medium transition-colors cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span>Открыть папку автосохранений</span>
            </button>
          ) : (
            <span>Автосохранение включено</span>
          )}
        </div>

        {/* Drag-and-drop overlay */}
        {isDragOver && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-3 z-20 rounded-lg border-2 border-dashed border-blue-500 bg-blue-50/75 backdrop-blur-[1px] flex items-center justify-center"
          >
            <div className="bg-white border border-zinc-200 rounded-lg shadow-md px-5 py-3 flex items-center gap-2.5 text-sm font-medium text-zinc-900">
              <Upload className="w-4 h-4 text-blue-600 shrink-0" />
              <span>Отпустите файл .board.json для импорта проекта</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

