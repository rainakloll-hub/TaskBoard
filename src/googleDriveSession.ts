import {
  clearDesktopGoogleSession,
  DesktopGoogleSessionData,
  DesktopGoogleSessionUser,
  getDesktopBridge,
  loadDesktopGoogleSession,
  saveDesktopGoogleSession,
} from './projectFileSystem';

const WEB_SESSION_STORAGE_KEY = 'list_google_drive_session_v1';
const DEFAULT_TOKEN_LIFETIME_SEC = 3600;
const MIN_TOKEN_LIFETIME_SEC = 60;
const MAX_TOKEN_LIFETIME_SEC = 86400;
export const TOKEN_EXPIRY_SAFETY_BUFFER_MS = 60 * 1000;

export type PersistedGoogleUser = DesktopGoogleSessionUser;
export type PersistedGoogleSession = DesktopGoogleSessionData;

const sanitizeString = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\x00-\x1F\x7F]+/g, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
};

const sanitizePhotoUrl = (value: unknown): string | null => {
  const cleaned = sanitizeString(value, 2048);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
};

const sanitizeAccessToken = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1F\x7F\s]/.test(trimmed)) {
    return null;
  }
  return trimmed;
};

export const normalizePersistedGoogleSession = (raw: unknown): PersistedGoogleSession | null => {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const rawUser = record.user;
  if (!rawUser || typeof rawUser !== 'object') return null;
  const userObj = rawUser as Record<string, unknown>;

  const uid = sanitizeString(userObj.uid, 256);
  if (!uid) return null;

  const user: PersistedGoogleUser = {
    uid,
    email: sanitizeString(userObj.email, 254),
    displayName: sanitizeString(userObj.displayName, 256),
    photoURL: sanitizePhotoUrl(userObj.photoURL),
  };

  const accessToken = sanitizeAccessToken(record.accessToken);
  const rawExpiresAt = Number(record.expiresAt);
  const expiresAt =
    accessToken && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0
      ? Math.floor(rawExpiresAt)
      : 0;

  return {
    user,
    accessToken,
    expiresAt,
  };
};

export const computeTokenExpiresAt = (expiresInSeconds?: number | null): number => {
  const raw = Number(expiresInSeconds);
  const safeSeconds =
    Number.isFinite(raw) && raw > 0
      ? Math.min(Math.max(Math.floor(raw), MIN_TOKEN_LIFETIME_SEC), MAX_TOKEN_LIFETIME_SEC)
      : DEFAULT_TOKEN_LIFETIME_SEC;
  return Date.now() + safeSeconds * 1000;
};

export const isAccessTokenFresh = (
  accessToken: string | null,
  expiresAt: number,
  now = Date.now()
): boolean => {
  if (!accessToken) return false;
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return now < expiresAt - TOKEN_EXPIRY_SAFETY_BUFFER_MS;
};

export const loadWebGoogleSessionSync = (): PersistedGoogleSession | null => {
  if (typeof window === 'undefined' || getDesktopBridge()) {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(WEB_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const normalized = normalizePersistedGoogleSession(parsed);
    if (!normalized) {
      window.localStorage.removeItem(WEB_SESSION_STORAGE_KEY);
    }
    return normalized;
  } catch {
    try {
      window.localStorage.removeItem(WEB_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage access failures
    }
    return null;
  }
};

export const loadPersistedGoogleSession = async (): Promise<PersistedGoogleSession | null> => {
  if (getDesktopBridge()) {
    const desktopSession = await loadDesktopGoogleSession();
    return normalizePersistedGoogleSession(desktopSession);
  }
  return loadWebGoogleSessionSync();
};

export const savePersistedGoogleSession = async (
  session: PersistedGoogleSession
): Promise<void> => {
  const normalized = normalizePersistedGoogleSession(session);
  if (!normalized) return;

  if (getDesktopBridge()) {
    await saveDesktopGoogleSession(normalized);
    return;
  }

  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WEB_SESSION_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore quota or storage restriction errors
  }
};

export const clearPersistedGoogleSession = async (): Promise<void> => {
  if (getDesktopBridge()) {
    await clearDesktopGoogleSession();
    return;
  }

  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(WEB_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage restriction errors
  }
};
