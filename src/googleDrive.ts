import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  User,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';
import {
  clearPersistedGoogleSession,
  computeTokenExpiresAt,
  isAccessTokenFresh,
  loadPersistedGoogleSession,
  loadWebGoogleSessionSync,
  PersistedGoogleSession,
  savePersistedGoogleSession,
} from './googleDriveSession';
import { getDesktopBridge } from './projectFileSystem';
import { parseProjectFromJsonText, Project } from './projectStorage';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const SCOPES = [DRIVE_FILE_SCOPE];
const GIS_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';

export type DriveAuthUser = Pick<User, 'uid' | 'email' | 'displayName' | 'photoURL'>;

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
  error_uri?: string;
}

interface GisErrorResponse {
  type?: 'popup_failed_to_open' | 'popup_closed' | 'unknown' | string;
  message?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: {
    prompt?: string;
    include_granted_scopes?: boolean;
    hint?: string;
  }) => void;
}

interface GoogleIdentityOAuth2 {
  initTokenClient: (config: {
    client_id: string;
    scope: string;
    include_granted_scopes?: boolean;
    prompt?: string;
    hint?: string;
    callback: (response: GisTokenResponse) => void;
    error_callback?: (error: GisErrorResponse) => void;
  }) => GisTokenClient;
  hasGrantedAllScopes?: (tokenResponse: GisTokenResponse, ...scopes: string[]) => boolean;
  revoke?: (accessToken: string, done?: () => void) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: GoogleIdentityOAuth2;
      };
    };
  }
}

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
SCOPES.forEach((scope) => provider.addScope(scope));
provider.setCustomParameters({ prompt: 'select_account' });

const SILENT_REFRESH_TIMEOUT_MS = 8000;

let isSigningIn = false;
let isRestoringSession = false;
let sessionGeneration = 0;
let cachedAccessToken: string | null = null;
let cachedAccessTokenExpiresAt = 0;
let cachedFallbackUser: DriveAuthUser | null = null;
let gisLoadPromise: Promise<GoogleIdentityOAuth2 | null> | null = null;
let inFlightSilentRefresh: Promise<string | null> | null = null;
let forceConsentPrompt = false;
const authStateListeners = new Set<(user: DriveAuthUser | null, hasAccessToken: boolean) => void>();

const toDriveAuthUser = (user: Pick<User, 'uid' | 'email' | 'displayName' | 'photoURL'>): DriveAuthUser => ({
  uid: user.uid,
  email: user.email ?? null,
  displayName: user.displayName ?? null,
  photoURL: user.photoURL ?? null,
});

const notifyAuthStateListeners = (user: DriveAuthUser | null, hasAuthorizedAccount: boolean): void => {
  authStateListeners.forEach((listener) => {
    try {
      listener(user, hasAuthorizedAccount);
    } catch {
      // Ignore individual listener errors
    }
  });
};

const invalidateCachedAccessToken = (): void => {
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  if (cachedFallbackUser) {
    void savePersistedGoogleSession({
      user: cachedFallbackUser,
      accessToken: null,
      expiresAt: 0,
    });
  }
};

export class GoogleSignInError extends Error {
  code: string;
  causeDetail?: unknown;

  constructor(code: string, message: string, causeDetail?: unknown) {
    super(message);
    this.name = 'GoogleSignInError';
    this.code = code;
    this.causeDetail = causeDetail;
  }
}

export interface FormattedGoogleSignInError {
  code: string;
  rawMessage: string;
  userMessage: string;
  isCancellation: boolean;
}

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

const isHttpOrHttpsWindow = (): boolean => {
  if (typeof window === 'undefined') return false;
  const proto = window.location?.protocol;
  return proto === 'http:' || proto === 'https:';
};

export const preloadGoogleIdentityScript = (): Promise<GoogleIdentityOAuth2 | null> => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  if (!isHttpOrHttpsWindow() || getDesktopBridge()) {
    return Promise.resolve(null);
  }
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve(window.google.accounts.oauth2);
  }
  if (gisLoadPromise) {
    return gisLoadPromise;
  }

  gisLoadPromise = new Promise<GoogleIdentityOAuth2 | null>((resolve) => {
    let settled = false;
    const finish = (oauth2: GoogleIdentityOAuth2 | null) => {
      if (settled) return;
      settled = true;
      if (!oauth2) {
        gisLoadPromise = null;
      }
      resolve(oauth2);
    };

    const timeoutId = window.setTimeout(() => {
      finish(window.google?.accounts?.oauth2 ?? null);
    }, 6000);

    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${GIS_SCRIPT_SRC}"]`
    );
    if (existing) {
      existing.addEventListener(
        'load',
        () => {
          window.clearTimeout(timeoutId);
          finish(window.google?.accounts?.oauth2 ?? null);
        },
        { once: true }
      );
      existing.addEventListener(
        'error',
        () => {
          window.clearTimeout(timeoutId);
          finish(null);
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      window.clearTimeout(timeoutId);
      finish(window.google?.accounts?.oauth2 ?? null);
    };
    script.onerror = () => {
      window.clearTimeout(timeoutId);
      finish(null);
    };
    document.head.appendChild(script);
  });

  return gisLoadPromise;
};

export const initDriveAuth = (
  onAuthState: (user: DriveAuthUser | null, hasAccessToken: boolean) => void
) => {
  let disposed = false;
  const listener = (user: DriveAuthUser | null, hasAccessToken: boolean) => {
    if (!disposed) {
      onAuthState(user, hasAccessToken);
    }
  };
  authStateListeners.add(listener);

  const isDesktop = Boolean(getDesktopBridge());
  if (isHttpOrHttpsWindow() && !isDesktop && firebaseConfig.oAuthClientId) {
    void preloadGoogleIdentityScript();
  }

  const applyRestoredSession = (session: PersistedGoogleSession) => {
    cachedFallbackUser = session.user;
    if (isAccessTokenFresh(session.accessToken, session.expiresAt)) {
      cachedAccessToken = session.accessToken;
      cachedAccessTokenExpiresAt = session.expiresAt;
    } else {
      cachedAccessToken = null;
      cachedAccessTokenExpiresAt = 0;
    }

    // Keep user authorized in UI even if the 1-hour access token has expired
    listener(session.user, true);

    if (!isDesktop && !cachedAccessToken) {
      void trySilentWebTokenRefresh(session.user.email);
    }
  };

  if (cachedFallbackUser) {
    listener(cachedFallbackUser, true);
    if (!isDesktop && !isAccessTokenFresh(cachedAccessToken, cachedAccessTokenExpiresAt)) {
      void trySilentWebTokenRefresh(cachedFallbackUser.email);
    }
  } else if (!isDesktop) {
    const webSession = loadWebGoogleSessionSync();
    if (webSession) {
      applyRestoredSession(webSession);
    }
  } else {
    const restoreGen = sessionGeneration;
    isRestoringSession = true;
    void loadPersistedGoogleSession()
      .then((desktopSession) => {
        isRestoringSession = false;
        if (disposed || sessionGeneration !== restoreGen) {
          return;
        }
        if (desktopSession) {
          applyRestoredSession(desktopSession);
        } else if (!isSigningIn && !cachedFallbackUser) {
          const currentFbUser = auth.currentUser;
          if (currentFbUser && isAccessTokenFresh(cachedAccessToken, cachedAccessTokenExpiresAt)) {
            listener(toDriveAuthUser(currentFbUser), true);
          } else {
            listener(null, false);
          }
        }
      })
      .catch(() => {
        isRestoringSession = false;
      });
  }

  const unsubscribeFirebase = onAuthStateChanged(auth, (user) => {
    if (disposed || isRestoringSession || isSigningIn) {
      return;
    }
    if (cachedFallbackUser) {
      listener(cachedFallbackUser, true);
      return;
    }
    if (user && isAccessTokenFresh(cachedAccessToken, cachedAccessTokenExpiresAt)) {
      listener(toDriveAuthUser(user), true);
    } else {
      listener(null, false);
    }
  });

  return () => {
    disposed = true;
    authStateListeners.delete(listener);
    unsubscribeFirebase();
  };
};

const fetchGoogleDriveUserProfile = async (accessToken: string): Promise<DriveAuthUser> => {
  const response = await fetch(
    'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink,permissionId)',
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  if (!response.ok) {
    let detail = '';
    try {
      const errJson = await response.json();
      detail = errJson?.error?.message || '';
    } catch {
      detail = response.statusText;
    }

    if (response.status === 401 || response.status === 403) {
      cachedAccessToken = null;
      cachedAccessTokenExpiresAt = 0;
      throw new GoogleSignInError(
        'auth/drive-api-unavailable',
        detail || `Google Drive API отклонил доступ (HTTP ${response.status}).`
      );
    }

    throw new GoogleSignInError(
      'auth/userinfo-failed',
      detail || `Не удалось проверить доступ к Google Диску (HTTP ${response.status}).`
    );
  }

  const data = (await response.json()) as {
    user?: {
      displayName?: string;
      emailAddress?: string;
      photoLink?: string;
      permissionId?: string;
    };
  };

  return {
    uid: data.user?.permissionId || data.user?.emailAddress || 'google-drive-user',
    email: data.user?.emailAddress ?? null,
    displayName: data.user?.displayName ?? null,
    photoURL: data.user?.photoLink ?? null,
  };
};

const finalizeAccessTokenSignIn = async (
  accessToken: string,
  expiresInSeconds?: number
): Promise<{ user: DriveAuthUser; accessToken: string }> => {
  const expiresAt = computeTokenExpiresAt(expiresInSeconds);
  const profile = await fetchGoogleDriveUserProfile(accessToken);
  sessionGeneration += 1;
  cachedAccessToken = accessToken;
  cachedAccessTokenExpiresAt = expiresAt;
  cachedFallbackUser = profile;
  await savePersistedGoogleSession({
    user: profile,
    accessToken,
    expiresAt,
  });
  notifyAuthStateListeners(profile, true);
  return {
    user: profile,
    accessToken,
  };
};

const hasGrantedDriveScope = (
  oauth2: GoogleIdentityOAuth2,
  response: GisTokenResponse
): boolean => {
  if (typeof oauth2.hasGrantedAllScopes === 'function') {
    return oauth2.hasGrantedAllScopes(response, DRIVE_FILE_SCOPE);
  }
  const grantedList = String(response.scope || '')
    .split(/\s+/)
    .filter(Boolean);
  return grantedList.includes(DRIVE_FILE_SCOPE);
};

const requestTokenViaGis = (
  oauth2: GoogleIdentityOAuth2,
  clientId: string,
  options?: { silent?: boolean; loginHint?: string | null }
): Promise<{ accessToken: string; expiresIn: number }> =>
  new Promise<{ accessToken: string; expiresIn: number }>((resolve, reject) => {
    let settled = false;
    let timeoutId: number | null = null;
    const clearPendingTimeout = () => {
      if (timeoutId !== null && typeof window !== 'undefined') {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    const settleResolve = (result: { accessToken: string; expiresIn: number }) => {
      if (settled) return;
      settled = true;
      clearPendingTimeout();
      resolve(result);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearPendingTimeout();
      reject(err);
    };

    try {
      const isSilent = Boolean(options?.silent);
      const hint = options?.loginHint?.trim() || undefined;
      const promptMode = isSilent
        ? ''
        : forceConsentPrompt
          ? 'consent'
          : hint
            ? ''
            : 'select_account';

      if (isSilent && typeof window !== 'undefined') {
        timeoutId = window.setTimeout(() => {
          settleReject(
            new GoogleSignInError(
              'auth/silent-refresh-timeout',
              'Тихое обновление токена Google не завершилось вовремя.'
            )
          );
        }, SILENT_REFRESH_TIMEOUT_MS);
      }

      const tokenClient = oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPES.join(' '),
        include_granted_scopes: false,
        prompt: promptMode,
        hint,
        callback: (response: GisTokenResponse) => {
          if (response.error) {
            const mappedCode =
              response.error === 'access_denied'
                ? 'auth/access-denied'
                : `auth/${response.error}`;
            settleReject(
              new GoogleSignInError(
                mappedCode,
                response.error_description || response.error,
                response
              )
            );
            return;
          }

          if (!response.access_token) {
            settleReject(
              new GoogleSignInError(
                'auth/missing-access-token',
                'Google не вернул токен доступа OAuth.',
                response
              )
            );
            return;
          }

          if (!hasGrantedDriveScope(oauth2, response)) {
            forceConsentPrompt = true;
            if (typeof oauth2.revoke === 'function') {
              try {
                oauth2.revoke(response.access_token);
              } catch {
                // Ignore token revoke failure
              }
            }
            settleReject(
              new GoogleSignInError(
                'auth/insufficient-scopes',
                'Не предоставлен доступ к файлам Google Диска (drive.file).',
                response
              )
            );
            return;
          }

          forceConsentPrompt = false;
          settleResolve({
            accessToken: response.access_token,
            expiresIn: Number(response.expires_in) || 3600,
          });
        },
        error_callback: (err: GisErrorResponse) => {
          const errType = err?.type || 'unknown';
          if (errType === 'popup_failed_to_open') {
            settleReject(
              new GoogleSignInError(
                'auth/popup-blocked',
                err?.message || 'Всплывающее окно авторизации Google было заблокировано браузером.',
                err
              )
            );
            return;
          }
          if (errType === 'popup_closed') {
            settleReject(
              new GoogleSignInError(
                'auth/popup-closed-by-user',
                err?.message || 'Окно входа в Google было закрыто пользователем.',
                err
              )
            );
            return;
          }
          settleReject(
            new GoogleSignInError(
              `auth/${errType}`,
              err?.message || `Ошибка окна авторизации Google (${errType}).`,
              err
            )
          );
        },
      });

      tokenClient.requestAccessToken({
        prompt: promptMode,
        include_granted_scopes: false,
        hint,
      });
    } catch (err) {
      settleReject(
        err instanceof Error
          ? err
          : new GoogleSignInError('auth/gis-init-failed', String(err), err)
      );
    }
  });

const trySilentWebTokenRefresh = async (loginHint?: string | null): Promise<string | null> => {
  if (getDesktopBridge() || !isHttpOrHttpsWindow()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  const clientId = (firebaseConfig.oAuthClientId || '').trim();
  if (!clientId) return null;

  if (inFlightSilentRefresh) {
    return inFlightSilentRefresh;
  }

  const startGeneration = sessionGeneration;
  const run = (async (): Promise<string | null> => {
    try {
      const oauth2 =
        window.google?.accounts?.oauth2 ?? (await preloadGoogleIdentityScript());
      if (!oauth2 || sessionGeneration !== startGeneration || !cachedFallbackUser) {
        return null;
      }

      const hint = loginHint ?? cachedFallbackUser.email ?? undefined;
      const tokenResult = await requestTokenViaGis(oauth2, clientId, {
        silent: true,
        loginHint: hint,
      });

      if (sessionGeneration !== startGeneration || !cachedFallbackUser) {
        return null;
      }

      cachedAccessToken = tokenResult.accessToken;
      cachedAccessTokenExpiresAt = computeTokenExpiresAt(tokenResult.expiresIn);
      await savePersistedGoogleSession({
        user: cachedFallbackUser,
        accessToken: cachedAccessToken,
        expiresAt: cachedAccessTokenExpiresAt,
      });
      notifyAuthStateListeners(cachedFallbackUser, true);
      return tokenResult.accessToken;
    } catch {
      return null;
    }
  })();

  inFlightSilentRefresh = run;
  void run.finally(() => {
    if (inFlightSilentRefresh === run) {
      inFlightSilentRefresh = null;
    }
  });
  return run;
};

export const signInWithGoogleDrive = async (options?: {
  loginHint?: string | null;
}): Promise<{
  user: DriveAuthUser;
  accessToken: string;
}> => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new GoogleSignInError(
      'auth/network-request-failed',
      'Отсутствует подключение к интернету.'
    );
  }

  const effectiveHint = options?.loginHint ?? cachedFallbackUser?.email ?? undefined;

  try {
    isSigningIn = true;

    // 1. Electron Desktop App (app://list.local): authenticate via system browser loopback OAuth
    const desktopBridge = getDesktopBridge();
    if (desktopBridge) {
      if (typeof desktopBridge.signInWithGoogle !== 'function') {
        throw new GoogleSignInError(
          'auth/electron-bridge-outdated',
          'Мост авторизации Electron недоступен. Перезапустите приложение.'
        );
      }
      const clientId = (firebaseConfig.oAuthClientId || '').trim();
      if (!clientId) {
        throw new GoogleSignInError(
          'auth/missing-oauth-client-id',
          'В firebase-applet-config.json отсутствует oAuthClientId.'
        );
      }

      const desktopResult = await desktopBridge.signInWithGoogle({
        oAuthClientId: clientId,
        scopes: SCOPES,
        loginHint: effectiveHint,
      });

      if (!desktopResult.ok || !desktopResult.accessToken) {
        throw new GoogleSignInError(
          desktopResult.code || 'auth/electron-oauth-failed',
          desktopResult.error || 'Не удалось выполнить вход через системный браузер.',
          desktopResult
        );
      }

      return await finalizeAccessTokenSignIn(desktopResult.accessToken, desktopResult.expiresIn);
    }

    // 2. Localhost IPv4 check: Google OAuth JavaScript Origins allow http://localhost:<port>, not 127.0.0.1
    if (typeof window !== 'undefined' && window.location.hostname === '127.0.0.1') {
      const portPart = window.location.port ? `:${window.location.port}` : '';
      throw new GoogleSignInError(
        'auth/unauthorized-domain',
        `Домен 127.0.0.1 не авторизован в Google OAuth. Откройте приложение по адресу http://localhost${portPart}.`
      );
    }

    // 3. Browser / AI Studio Preview: prefer Google Identity Services token client (works in cross-site iframes without 3P cookies & on localhost)
    const clientId = (firebaseConfig.oAuthClientId || '').trim();
    if (clientId && isHttpOrHttpsWindow()) {
      const oauth2 =
        window.google?.accounts?.oauth2 ?? (await preloadGoogleIdentityScript());
      if (oauth2) {
        const tokenResult = await requestTokenViaGis(oauth2, clientId, {
          loginHint: effectiveHint,
        });
        return await finalizeAccessTokenSignIn(tokenResult.accessToken, tokenResult.expiresIn);
      }
    }

    // 4. Fallback: standard Firebase signInWithPopup if GIS script could not be loaded
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new GoogleSignInError(
        'auth/missing-access-token',
        'Firebase Auth не вернул OAuth accessToken для Google Drive.'
      );
    }
    const driveUser = toDriveAuthUser(result.user);
    const expiresAt = computeTokenExpiresAt(3600);
    sessionGeneration += 1;
    cachedAccessToken = credential.accessToken;
    cachedAccessTokenExpiresAt = expiresAt;
    cachedFallbackUser = driveUser;
    await savePersistedGoogleSession({
      user: driveUser,
      accessToken: cachedAccessToken,
      expiresAt,
    });
    notifyAuthStateListeners(driveUser, true);
    return { user: driveUser, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
};

export const cancelGoogleDriveSignIn = async (): Promise<void> => {
  const desktopBridge = getDesktopBridge();
  if (desktopBridge && typeof desktopBridge.cancelGoogleSignIn === 'function') {
    await desktopBridge.cancelGoogleSignIn();
  }
};

export const formatGoogleSignInError = (error: unknown): FormattedGoogleSignInError => {
  const errObj = error as { code?: unknown; message?: unknown } | null | undefined;
  const rawCode =
    typeof errObj?.code === 'string' && errObj.code.trim()
      ? errObj.code.trim()
      : 'auth/unknown';
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error ?? 'Неизвестная ошибка');

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
  const port = typeof window !== 'undefined' && window.location.port ? `:${window.location.port}` : '';

  switch (rawCode) {
    case 'auth/popup-closed-by-user':
    case 'auth/user-cancelled':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: true,
        userMessage: 'Вход в Google отменён: окно авторизации было закрыто до завершения входа.',
      };

    case 'auth/cancelled-popup-request':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: true,
        userMessage: 'Предыдущий запрос входа отменён из-за открытия нового окна авторизации.',
      };

    case 'auth/access-denied':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: true,
        userMessage: 'Доступ отклонён: вы не подтвердили вход или доступ к Google Диску.',
      };

    case 'auth/insufficient-scopes':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          'Не предоставлен доступ к файлам Google Диска (drive.file). Нажмите «Войти через Google» и отметьте галочку доступа.',
      };

    case 'auth/popup-blocked':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          'Браузер заблокировал всплывающее окно входа Google (auth/popup-blocked). Разрешите всплывающие окна для этого сайта и попробуйте снова.',
      };

    case 'auth/unauthorized-domain':
    case 'auth/redirect-uri-mismatch':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          hostname === '127.0.0.1'
            ? `Адрес ${origin} не авторизован в Google OAuth (${rawCode}). Откройте приложение через http://localhost${port}.`
            : `Текущий домен (${origin || 'неизвестный origin'}) не добавлен в список разрешённых доменов OAuth / Firebase (${rawCode}).`,
      };

    case 'auth/web-storage-unsupported':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          'Браузер блокирует сторонние cookie/хранилище во встроенном окне (auth/web-storage-unsupported). Разрешите cookie или откройте приложение в отдельной вкладке.',
      };

    case 'auth/network-request-failed':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          'Сетевая ошибка при подключении к Google (auth/network-request-failed). Проверьте интернет, VPN или блокировщики скриптов для accounts.google.com.',
      };

    case 'auth/operation-not-allowed':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          'Провайдер входа Google отключён в настройках Firebase Authentication (auth/operation-not-allowed).',
      };

    case 'auth/operation-not-supported-in-this-environment':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage: `Среда выполнения (${origin}) не поддерживает стандартный браузерный popup-вход (${rawCode}).`,
      };

    case 'auth/invalid-api-key':
    case 'auth/invalid-oauth-client-id':
    case 'auth/missing-oauth-client-id':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage: `Ошибка конфигурации OAuth / Firebase (${rawCode}): проверьте apiKey и oAuthClientId в firebase-applet-config.json.`,
      };

    case 'auth/timeout':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          'Время ожидания входа в браузере истекло (auth/timeout). Нажмите «Войти через Google» и завершите вход в открывшейся вкладке.',
      };

    case 'auth/external-browser-failed':
    case 'auth/loopback-server-failed':
    case 'auth/loopback-port-busy':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage: `${rawMessage} (${rawCode})`,
      };

    case 'auth/drive-api-unavailable':
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage: `Ошибка доступа к Google Drive API: ${rawMessage}`,
      };

    default:
      return {
        code: rawCode,
        rawMessage,
        isCancellation: false,
        userMessage:
          rawCode !== 'auth/unknown'
            ? `Ошибка входа в Google (${rawCode}): ${rawMessage}`
            : `Ошибка входа в Google: ${rawMessage}`,
      };
  }
};

export const getDriveAccessToken = (): string | null =>
  isAccessTokenFresh(cachedAccessToken, cachedAccessTokenExpiresAt) ? cachedAccessToken : null;

export const hasDriveSession = (): boolean =>
  Boolean(cachedFallbackUser || getDriveAccessToken());

export const signOutGoogleDrive = async (): Promise<void> => {
  const tokenToRevoke = cachedAccessToken;
  sessionGeneration += 1;
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  cachedFallbackUser = null;
  inFlightSilentRefresh = null;

  await clearPersistedGoogleSession();

  try {
    await auth.signOut();
  } catch (err) {
    console.warn('[GoogleDriveAuth] Firebase signOut warning:', err);
  }
  if (tokenToRevoke && typeof window !== 'undefined' && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(tokenToRevoke);
    } catch {
      // Non-fatal token revocation cleanup
    }
  }
  notifyAuthStateListeners(null, false);
};

const ensureValidAccessToken = async (): Promise<string> => {
  const freshToken = getDriveAccessToken();
  if (freshToken) {
    return freshToken;
  }

  if (!cachedFallbackUser && !auth.currentUser) {
    throw new DriveApiError('AUTH_REQUIRED', 'Требуется вход в аккаунт Google.');
  }

  const refreshed = await trySilentWebTokenRefresh(cachedFallbackUser?.email);
  if (refreshed) {
    return refreshed;
  }

  invalidateCachedAccessToken();
  throw new DriveApiError(
    'AUTH_REQUIRED',
    'Срок действия токена Google истёк. Подтвердите доступ, чтобы продолжить.'
  );
};

const fetchDriveWithAuth = async (
  executeRequest: (token: string) => Promise<Response>
): Promise<Response> => {
  const initialToken = await ensureValidAccessToken();
  const initialResponse = await executeRequest(initialToken);
  if (initialResponse.status !== 401) {
    return initialResponse;
  }

  invalidateCachedAccessToken();

  const refreshedToken = await trySilentWebTokenRefresh(cachedFallbackUser?.email);
  if (!refreshedToken) {
    throw new DriveApiError(
      'AUTH_REQUIRED',
      'Срок действия доступа к Google Диску истёк. Подтвердите вход для продолжения.'
    );
  }

  const retryResponse = await executeRequest(refreshedToken);
  if (retryResponse.status === 401) {
    invalidateCachedAccessToken();
    throw new DriveApiError(
      'AUTH_REQUIRED',
      'Срок действия доступа к Google Диску истёк. Подтвердите вход для продолжения.'
    );
  }

  return retryResponse;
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

  const response = await fetchDriveWithAuth((token) =>
    fetch(url, {
      method: isUpdate ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody,
    })
  );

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
  const searchParams = new URLSearchParams({
    q: "trashed = false and mimeType != 'application/vnd.google-apps.folder'",
    orderBy: 'modifiedTime desc',
    pageSize: '100',
    fields: 'files(id,name,modifiedTime,size,webViewLink,appProperties)',
  });

  const response = await fetchDriveWithAuth((token) =>
    fetch(`https://www.googleapis.com/drive/v3/files?${searchParams.toString()}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })
  );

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
    return (
      lower.endsWith('.board.json') ||
      lower.endsWith('.listboard.json') ||
      lower.endsWith('.json')
    );
  });
};

export const downloadDriveProject = async (
  file: DriveProjectFile
): Promise<{ project: Project; file: DriveProjectFile }> => {
  const response = await fetchDriveWithAuth((token) =>
    fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })
  );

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
