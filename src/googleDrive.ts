import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  User,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';
import { parseProjectFromJsonText, Project } from './projectStorage';

export const SCOPES = ['https://www.googleapis.com/auth/drive.file'];

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
SCOPES.forEach((scope) => provider.addScope(scope));

let isSigningIn = false;
let cachedAccessToken: string | null = null;

export interface DriveUploadResult {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
  appProperties?: Record<string, string>;
}

export interface DriveProjectFile {
  id: string;
  name: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  appProperties?: Record<string, string>;
}

export class DriveApiError extends Error {
  code: 'AUTH_REQUIRED' | 'FILE_NOT_FOUND' | 'UPLOAD_FAILED' | 'FETCH_FAILED' | 'INVALID_FILE';

  constructor(
    code: 'AUTH_REQUIRED' | 'FILE_NOT_FOUND' | 'UPLOAD_FAILED' | 'FETCH_FAILED' | 'INVALID_FILE',
    message: string
  ) {
    super(message);
    this.code = code;
  }
}

export const initDriveAuth = (
  onAuthState: (user: User | null, hasAccessToken: boolean) => void
) => {
  return onAuthStateChanged(auth, (user) => {
    if (user) {
      if (cachedAccessToken) {
        onAuthState(user, true);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthState(user, false);
      }
    } else {
      cachedAccessToken = null;
      onAuthState(null, false);
    }
  });
};

export const signInWithGoogleDrive = async (): Promise<{
  user: User;
  accessToken: string;
}> => {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Не удалось получить токен доступа Google Drive.');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
};

export const getDriveAccessToken = (): string | null => cachedAccessToken;

export const signOutGoogleDrive = async (): Promise<void> => {
  await auth.signOut();
  cachedAccessToken = null;
};

const requireAccessToken = (): string => {
  const token = cachedAccessToken;
  if (!token) {
    throw new DriveApiError('AUTH_REQUIRED', 'Требуется вход в аккаунт Google.');
  }
  return token;
};

const parseDriveErrorDetail = async (response: Response): Promise<string> => {
  try {
    const errJson = await response.json();
    return errJson?.error?.message || '';
  } catch {
    return response.statusText;
  }
};

export const uploadProjectJsonToDrive = async (params: {
  fileName: string;
  jsonContent: string;
  projectId: string;
  boardCount: number;
  existingFileId?: string;
}): Promise<DriveUploadResult> => {
  const token = requireAccessToken();

  const boundary = `listboard_boundary_${Date.now()}`;
  const metadata = {
    name: params.fileName,
    mimeType: 'application/json',
    appProperties: {
      app: 'list-whiteboard',
      projectId: params.projectId,
      boardCount: String(params.boardCount),
    },
  };

  const multipartBody = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    params.jsonContent,
    `--${boundary}--`,
  ].join('\r\n');

  const isUpdate = Boolean(params.existingFileId);
  const fields = 'id,name,modifiedTime,webViewLink,size,appProperties';
  const url = isUpdate
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(
        params.existingFileId!
      )}?uploadType=multipart&fields=${fields}`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=${fields}`;

  const response = await fetch(url, {
    method: isUpdate ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
  });

  if (response.status === 401) {
    cachedAccessToken = null;
    throw new DriveApiError('AUTH_REQUIRED', 'Сессия Google истекла. Войдите снова.');
  }

  if (response.status === 404 && isUpdate) {
    throw new DriveApiError(
      'FILE_NOT_FOUND',
      'Предыдущий файл на Google Диске не найден. Можно сохранить новую копию.'
    );
  }

  if (!response.ok) {
    const detail = await parseDriveErrorDetail(response);
    throw new DriveApiError(
      'UPLOAD_FAILED',
      detail || 'Не удалось сохранить проект на Google Диск.'
    );
  }

  return (await response.json()) as DriveUploadResult;
};

export const listDriveProjects = async (): Promise<DriveProjectFile[]> => {
  const token = requireAccessToken();

  const searchParams = new URLSearchParams({
    q: "trashed = false and mimeType != 'application/vnd.google-apps.folder'",
    orderBy: 'modifiedTime desc',
    pageSize: '100',
    fields: 'files(id,name,modifiedTime,size,webViewLink,appProperties)',
  });

  const response = await fetch(
    `https://www.googleapis.com/drive/v3/files?${searchParams.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  if (response.status === 401) {
    cachedAccessToken = null;
    throw new DriveApiError('AUTH_REQUIRED', 'Сессия Google истекла. Войдите снова.');
  }

  if (!response.ok) {
    const detail = await parseDriveErrorDetail(response);
    throw new DriveApiError(
      'FETCH_FAILED',
      detail || 'Не удалось загрузить список проектов из Google Диска.'
    );
  }

  const data = (await response.json()) as { files?: DriveProjectFile[] };
  const files = Array.isArray(data.files) ? data.files : [];

  return files.filter((file) => {
    if (file.appProperties?.app === 'list-whiteboard') return true;
    const lower = file.name.toLowerCase();
    return lower.endsWith('.board.json') || lower.endsWith('.listboard.json') || lower.endsWith('.json');
  });
};

export const downloadDriveProject = async (
  file: DriveProjectFile
): Promise<{ project: Project; file: DriveProjectFile }> => {
  const token = requireAccessToken();

  const response = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  if (response.status === 401) {
    cachedAccessToken = null;
    throw new DriveApiError('AUTH_REQUIRED', 'Сессия Google истекла. Войдите снова.');
  }

  if (response.status === 404) {
    throw new DriveApiError('FILE_NOT_FOUND', 'Файл проекта на Google Диске не найден.');
  }

  if (!response.ok) {
    const detail = await parseDriveErrorDetail(response);
    throw new DriveApiError(
      'FETCH_FAILED',
      detail || 'Не удалось скачать проект с Google Диска.'
    );
  }

  const text = await response.text();
  const parsed = parseProjectFromJsonText(text);
  if (!parsed) {
    throw new DriveApiError(
      'INVALID_FILE',
      `Файл «${file.name}» не содержит корректного проекта Листа.`
    );
  }

  const syncedAt = file.modifiedTime || new Date().toISOString();
  return {
    project: {
      ...parsed,
      driveFileId: file.id,
      driveFileName: file.name,
      driveSyncedAt: syncedAt,
      driveSyncedUpdatedAt: parsed.updatedAt,
    },
    file,
  };
};

