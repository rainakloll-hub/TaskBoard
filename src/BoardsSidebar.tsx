import React, { useCallback, useRef, useState } from 'react';
import {
  Check,
  ClipboardPaste,
  GripVertical,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { Board } from './projectStorage';
import {
  BoardThumbnailCropModal,
  ClipboardPasteFallbackModal,
  encodeSmallThumbnailDirect,
  loadImageFromDataUrl,
  PendingThumbnailCrop,
  readBlobAsDataUrl,
  THUMBNAIL_MAX_SIZE,
} from './BoardThumbnailCropModal';
import { AppUpdateButton } from './AppUpdateButton';

const BOARD_DRAG_MIME = 'application/x-listboard-board';

type ClipboardReadResult =
  | { status: 'ok'; blob: Blob }
  | { status: 'empty' }
  | { status: 'fallback_paste' };

const readImageFromClipboard = async (): Promise<ClipboardReadResult> => {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.read !== 'function'
  ) {
    return { status: 'fallback_paste' };
  }

  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const preferredType =
        item.types.find((t) => t === 'image/png') ??
        item.types.find((t) => t === 'image/webp') ??
        item.types.find((t) => t === 'image/jpeg') ??
        item.types.find((t) => t.startsWith('image/'));

      if (preferredType) {
        const blob = await item.getType(preferredType);
        return { status: 'ok', blob };
      }
    }
    return { status: 'empty' };
  } catch (error: unknown) {
    const errName = error instanceof Error ? error.name : '';
    // Empty clipboard in some Chromium builds throws NotFoundError / DataError
    if (errName === 'NotFoundError' || errName === 'DataError') {
      return { status: 'empty' };
    }
    // Permission denied / iframe permissions policy / unsupported -> graceful Ctrl+V modal
    return { status: 'fallback_paste' };
  }
};

export interface BoardsSidebarProps {
  boards: Board[];
  activeBoardId: string;
  editingBoardId: string | null;
  editingBoardName: string;
  confirmDeleteBoardId: string | null;
  googleUserEmail?: string | null;
  showGoogleAccountFooter?: boolean;
  onCreateBoard: () => void;
  onSelectBoard: (boardId: string) => void;
  onStartRenameBoard: (board: Board) => void;
  onEditingBoardNameChange: (value: string) => void;
  onCommitRenameBoard: (boardId: string) => void;
  onCancelRenameBoard: () => void;
  onRequestDeleteBoard: (boardId: string) => void;
  onConfirmDeleteBoard: (boardId: string) => void;
  onCancelDeleteBoard: () => void;
  onReorderBoards: (fromIndex: number, toIndex: number) => void;
  onUpdateBoardThumbnail: (boardId: string, thumbnail: string | undefined) => void;
  onNotify: (text: string, tone?: 'neutral' | 'success' | 'error') => void;
  onGoogleSignOut: () => void;
}

export const BoardsSidebar: React.FC<BoardsSidebarProps> = React.memo(({
  boards,
  activeBoardId,
  editingBoardId,
  editingBoardName,
  confirmDeleteBoardId,
  googleUserEmail,
  showGoogleAccountFooter,
  onCreateBoard,
  onSelectBoard,
  onStartRenameBoard,
  onEditingBoardNameChange,
  onCommitRenameBoard,
  onCancelRenameBoard,
  onRequestDeleteBoard,
  onConfirmDeleteBoard,
  onCancelDeleteBoard,
  onReorderBoards,
  onUpdateBoardThumbnail,
  onNotify,
  onGoogleSignOut,
}) => {
  // Board reorder drag state
  const [draggingBoardId, setDraggingBoardId] = useState<string | null>(null);
  const [dropInsertIndex, setDropInsertIndex] = useState<number | null>(null);
  const draggingBoardIdRef = useRef<string | null>(null);
  const dropInsertIndexRef = useRef<number | null>(null);
  const pointerDownNoDragRef = useRef<boolean>(false);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Clipboard thumbnail paste & crop state
  const [loadingThumbnailBoardId, setLoadingThumbnailBoardId] = useState<string | null>(null);
  const [pendingCrop, setPendingCrop] = useState<PendingThumbnailCrop | null>(null);
  const [pasteFallbackTarget, setPasteFallbackTarget] = useState<{
    boardId: string;
    boardName: string;
  } | null>(null);

  const resetBoardDragState = useCallback(() => {
    draggingBoardIdRef.current = null;
    dropInsertIndexRef.current = null;
    pointerDownNoDragRef.current = false;
    setDraggingBoardId(null);
    setDropInsertIndex(null);
  }, []);

  const computeInsertIndex = useCallback(
    (clientY: number): number => {
      for (let i = 0; i < boards.length; i += 1) {
        const el = rowRefs.current[boards[i].id];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          return i;
        }
      }
      return boards.length;
    },
    [boards]
  );

  /* ───────────────────────── Board Reorder Drag Handlers ───────────────────────── */

  const handleRowPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    pointerDownNoDragRef.current = Boolean(target?.closest('[data-no-board-drag="true"]'));
  };

  const handleRowDragStart = (event: React.DragEvent<HTMLDivElement>, board: Board) => {
    if (
      boards.length <= 1 ||
      editingBoardId === board.id ||
      confirmDeleteBoardId === board.id ||
      pointerDownNoDragRef.current
    ) {
      event.preventDefault();
      return;
    }

    draggingBoardIdRef.current = board.id;
    dropInsertIndexRef.current = null;
    setDraggingBoardId(board.id);
    setDropInsertIndex(null);

    event.dataTransfer.effectAllowed = 'move';
    try {
      event.dataTransfer.setData(BOARD_DRAG_MIME, board.id);
    } catch {
      // Ignore restricted dataTransfer environments
    }
  };

  const handleListDragOver = (event: React.DragEvent<HTMLElement>) => {
    const draggedId = draggingBoardIdRef.current;
    if (!draggedId) return;

    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';

    const fromIndex = boards.findIndex((b) => b.id === draggedId);
    if (fromIndex === -1) return;

    const nextInsert = computeInsertIndex(event.clientY);
    if (nextInsert === fromIndex || nextInsert === fromIndex + 1) {
      if (dropInsertIndexRef.current !== null) {
        dropInsertIndexRef.current = null;
        setDropInsertIndex(null);
      }
    } else if (dropInsertIndexRef.current !== nextInsert) {
      dropInsertIndexRef.current = nextInsert;
      setDropInsertIndex(nextInsert);
    }
  };

  const handleListDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (!draggingBoardIdRef.current) return;
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      dropInsertIndexRef.current = null;
      setDropInsertIndex(null);
    }
  };

  const handleListDrop = (event: React.DragEvent<HTMLElement>) => {
    const draggedId = draggingBoardIdRef.current;
    if (!draggedId) return;

    event.preventDefault();
    event.stopPropagation();

    const fromIndex = boards.findIndex((b) => b.id === draggedId);
    const insertIndex = dropInsertIndexRef.current ?? computeInsertIndex(event.clientY);

    resetBoardDragState();

    if (fromIndex !== -1 && insertIndex !== fromIndex && insertIndex !== fromIndex + 1) {
      onReorderBoards(fromIndex, insertIndex);
    }
  };

  const handleRowDragEnd = () => {
    resetBoardDragState();
  };

  /* ───────────────────────── Clipboard Thumbnail Paste & Crop Flow ───────────────────────── */

  const processClipboardImageBlob = useCallback(
    async (boardId: string, boardName: string, blob: Blob) => {
      setLoadingThumbnailBoardId(boardId);
      try {
        const rawDataUrl = await readBlobAsDataUrl(blob);
        const img = await loadImageFromDataUrl(rawDataUrl);
        const naturalWidth = img.naturalWidth || img.width;
        const naturalHeight = img.naturalHeight || img.height;

        if (naturalWidth <= 0 || naturalHeight <= 0) {
          throw new Error('Не удалось определить размеры изображения.');
        }

        // Fits within required icon size -> insert directly without crop dialog
        if (naturalWidth <= THUMBNAIL_MAX_SIZE && naturalHeight <= THUMBNAIL_MAX_SIZE) {
          const compact = encodeSmallThumbnailDirect(
            img,
            naturalWidth,
            naturalHeight,
            blob.type || 'image/png'
          );
          setPendingCrop(null);
          onUpdateBoardThumbnail(boardId, compact);
          return;
        }

        // Larger than icon size -> open interactive square area selector
        setPendingCrop({
          boardId,
          boardName,
          src: rawDataUrl,
          img,
          naturalWidth,
          naturalHeight,
          mimeType: blob.type || 'image/png',
        });
      } catch (error: unknown) {
        const message =
          error instanceof Error
            ? error.message
            : 'Не удалось вставить изображение из буфера обмена.';
        onNotify(message, 'error');
      } finally {
        setLoadingThumbnailBoardId((current) => (current === boardId ? null : current));
      }
    },
    [onNotify, onUpdateBoardThumbnail]
  );

  const handleThumbnailButtonClick = async (board: Board) => {
    setLoadingThumbnailBoardId(board.id);
    const result = await readImageFromClipboard();

    if (result.status === 'ok') {
      await processClipboardImageBlob(board.id, board.name, result.blob);
      return;
    }

    setLoadingThumbnailBoardId((current) => (current === board.id ? null : current));

    if (result.status === 'empty') {
      onNotify(
        'В буфере обмена нет изображения. Сначала сделайте скриншот (PrintScreen) или скопируйте картинку.',
        'neutral'
      );
      return;
    }

    // Direct clipboard.read() blocked by browser/iframe -> prompt Ctrl+V capture modal
    setPasteFallbackTarget({ boardId: board.id, boardName: board.name });
  };

  return (
    <>
      <aside className="w-[272px] shrink-0 bg-[#F8F9FA] border-r border-zinc-200 flex flex-col select-none">
        <div className="p-3 border-b border-zinc-200/80 space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-medium text-zinc-500">Доски проекта</span>
            <span className="text-xs text-zinc-400 font-mono-tabular">{boards.length}</span>
          </div>

          <button
            type="button"
            onClick={onCreateBoard}
            className="w-full h-9 px-3 rounded-md bg-white border border-zinc-200 hover:border-zinc-300 hover:bg-zinc-50 text-zinc-900 text-sm font-medium inline-flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer"
          >
            <Plus className="w-4 h-4 text-zinc-600" />
            <span>Новая доска</span>
          </button>
        </div>

        <nav
          aria-label="Список досок"
          onDragOver={handleListDragOver}
          onDragLeave={handleListDragLeave}
          onDrop={handleListDrop}
          className="flex-1 overflow-y-auto p-2 space-y-1"
        >
          {boards.map((board, index) => {
            const isActive = board.id === activeBoardId;
            const isEditing = editingBoardId === board.id;
            const isConfirmingDelete = confirmDeleteBoardId === board.id;
            const isDraggingThis = draggingBoardId === board.id;
            const isLoadingThumb = loadingThumbnailBoardId === board.id;
            const canDragBoard = boards.length > 1 && !isEditing && !isConfirmingDelete;

            const showDropLineBefore = dropInsertIndex === index;
            const showDropLineAfter =
              index === boards.length - 1 && dropInsertIndex === boards.length;

            return (
              <div
                key={board.id}
                ref={(el) => {
                  rowRefs.current[board.id] = el;
                }}
                draggable={canDragBoard}
                onPointerDown={handleRowPointerDown}
                onPointerUp={() => {
                  pointerDownNoDragRef.current = false;
                }}
                onDragStart={(e) => handleRowDragStart(e, board)}
                onDragEnd={handleRowDragEnd}
                className={`relative group flex items-center gap-1.5 rounded-md px-1.5 min-h-11 py-1.5 transition-[background-color,border-color,opacity,transform,box-shadow] ${
                  isDraggingThis
                    ? 'opacity-45 scale-[0.98] bg-zinc-100 border border-dashed border-zinc-400'
                    : isActive
                    ? 'bg-white text-zinc-950 border border-zinc-200/90 shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
                    : 'text-zinc-700 border border-transparent hover:bg-zinc-200/50'
                }`}
              >
                {/* Insertion indicator above this board */}
                {showDropLineBefore && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute left-1.5 right-1.5 -top-[3px] z-20 flex items-center"
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-600 shrink-0 -ml-0.5" />
                    <span className="flex-1 h-0.5 bg-blue-600 rounded-full" />
                  </div>
                )}

                {/* Insertion indicator below last board */}
                {showDropLineAfter && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute left-1.5 right-1.5 -bottom-[3px] z-20 flex items-center"
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-600 shrink-0 -ml-0.5" />
                    <span className="flex-1 h-0.5 bg-blue-600 rounded-full" />
                  </div>
                )}

                {isConfirmingDelete ? (
                  <div
                    data-no-board-drag="true"
                    className="flex items-center justify-between w-full gap-1 px-1"
                  >
                    <span className="text-xs text-red-700 truncate">Удалить доску?</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => onConfirmDeleteBoard(board.id)}
                        title="Подтвердить удаление"
                        aria-label="Подтвердить удаление"
                        className="p-1 rounded bg-red-600 text-white hover:bg-red-700 cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={onCancelDeleteBoard}
                        title="Отмена"
                        aria-label="Отмена"
                        className="p-1 rounded text-zinc-500 hover:bg-zinc-200 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Drag Handle */}
                    {boards.length > 1 && (
                      <span
                        title="Перетащить для изменения порядка"
                        aria-hidden="true"
                        className={`shrink-0 flex items-center justify-center w-3.5 text-zinc-300 transition-colors ${
                          canDragBoard
                            ? 'group-hover:text-zinc-500 cursor-grab active:cursor-grabbing'
                            : 'opacity-40 cursor-default'
                        }`}
                      >
                        <GripVertical className="w-3.5 h-3.5" />
                      </span>
                    )}

                    {/* Compact Square Clipboard Icon Slot */}
                    <div
                      data-no-board-drag="true"
                      className="relative group/thumb w-8 h-8 shrink-0"
                    >
                      <button
                        type="button"
                        disabled={isLoadingThumb}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleThumbnailButtonClick(board);
                        }}
                        title={
                          board.thumbnail
                            ? 'Заменить иконку из буфера обмена (PrintScreen)'
                            : 'Вставить иконку из буфера обмена (PrintScreen)'
                        }
                        aria-label={
                          board.thumbnail
                            ? `Заменить иконку доски ${board.name} из буфера обмена`
                            : `Вставить иконку для доски ${board.name} из буфера обмена`
                        }
                        className={`relative w-full h-full rounded-md overflow-hidden flex items-center justify-center transition-all focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer disabled:opacity-60 ${
                          board.thumbnail
                            ? 'border border-zinc-200/90 bg-white hover:border-zinc-400'
                            : 'border border-dashed border-zinc-300 bg-zinc-100/80 text-zinc-400 hover:border-zinc-400 hover:bg-white hover:text-zinc-600'
                        }`}
                      >
                        {isLoadingThumb ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                        ) : board.thumbnail ? (
                          <>
                            <img
                              src={board.thumbnail}
                              alt=""
                              decoding="async"
                              draggable={false}
                              className="w-full h-full object-cover pointer-events-none select-none"
                            />
                            <span
                              aria-hidden="true"
                              className="absolute inset-0 flex items-center justify-center bg-zinc-900/45 text-white opacity-0 group-hover/thumb:opacity-100 transition-opacity"
                            >
                              <ClipboardPaste className="w-3.5 h-3.5" />
                            </span>
                          </>
                        ) : (
                          <ClipboardPaste className="w-3.5 h-3.5" />
                        )}
                      </button>

                      {board.thumbnail && !isLoadingThumb && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onUpdateBoardThumbnail(board.id, undefined);
                          }}
                          title="Удалить иконку"
                          aria-label={`Удалить иконку доски ${board.name}`}
                          className="absolute -top-1.5 -right-1.5 z-10 w-4 h-4 rounded-full bg-zinc-800/90 hover:bg-red-600 text-white shadow-sm flex items-center justify-center opacity-0 group-hover/thumb:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer"
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      )}
                    </div>

                    {/* Board Title or Inline Rename Input */}
                    {isEditing ? (
                      <input
                        data-no-board-drag="true"
                        type="text"
                        autoFocus
                        value={editingBoardName}
                        onChange={(e) => onEditingBoardNameChange(e.target.value)}
                        onBlur={() => onCommitRenameBoard(board.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') onCommitRenameBoard(board.id);
                          if (e.key === 'Escape') onCancelRenameBoard();
                        }}
                        className="flex-1 min-w-0 text-sm bg-white border border-blue-500 rounded px-1.5 py-0.5 text-zinc-900 focus:outline-none"
                      />
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => onSelectBoard(board.id)}
                          onDoubleClick={() => onStartRenameBoard(board)}
                          className={`flex-1 min-w-0 text-left text-sm truncate cursor-pointer py-1 ${
                            isActive ? 'font-medium text-zinc-950' : 'font-normal text-zinc-700'
                          }`}
                        >
                          {board.name}
                        </button>

                        <div
                          data-no-board-drag="true"
                          className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity shrink-0"
                        >
                          <button
                            type="button"
                            title="Переименовать доску"
                            aria-label="Переименовать доску"
                            onClick={(e) => {
                              e.stopPropagation();
                              onStartRenameBoard(board);
                            }}
                            className="p-1 rounded text-zinc-400 hover:text-zinc-900 hover:bg-zinc-200/70 cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Удалить доску"
                            aria-label="Удалить доску"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRequestDeleteBoard(board.id);
                            }}
                            className="p-1 rounded text-zinc-400 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </nav>

        {showGoogleAccountFooter && googleUserEmail && (
          <div className="px-3 py-2.5 border-t border-zinc-200/80 flex items-center justify-between gap-2 text-xs text-zinc-500">
            <span className="truncate" title={googleUserEmail}>
              {googleUserEmail}
            </span>
            <button
              type="button"
              onClick={onGoogleSignOut}
              className="text-zinc-500 hover:text-zinc-900 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Выйти
            </button>
          </div>
        )}

        <AppUpdateButton />
      </aside>

      {/* Interactive Crop Modal when clipboard image exceeds icon size */}
      {pendingCrop && (
        <BoardThumbnailCropModal
          pending={pendingCrop}
          onConfirm={(dataUrl) => {
            onUpdateBoardThumbnail(pendingCrop.boardId, dataUrl);
            setPendingCrop(null);
          }}
          onCancel={() => setPendingCrop(null)}
          onReplaceFromPaste={(blob) => {
            void processClipboardImageBlob(pendingCrop.boardId, pendingCrop.boardName, blob);
          }}
        />
      )}

      {/* Fallback Ctrl+V Modal when direct Clipboard API read is restricted */}
      {pasteFallbackTarget && (
        <ClipboardPasteFallbackModal
          boardName={pasteFallbackTarget.boardName}
          onImageBlob={(blob) => {
            const target = pasteFallbackTarget;
            setPasteFallbackTarget(null);
            void processClipboardImageBlob(target.boardId, target.boardName, blob);
          }}
          onNoImagePasted={() => {
            onNotify(
              'В буфере обмена нет изображения. Сначала сделайте скриншот (PrintScreen) или скопируйте картинку.',
              'neutral'
            );
          }}
          onCancel={() => setPasteFallbackTarget(null)}
        />
      )}
    </>
  );
});

BoardsSidebar.displayName = 'BoardsSidebar';
