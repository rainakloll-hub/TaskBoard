'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol, safeStorage, shell } = require('electron');
const { setupAppUpdater } = require('./updater.cjs');
const { setupGoogleSessionStore } = require('./googleSessionStore.cjs');

const APP_SCHEME = 'app';
const APP_HOST = 'list.local';
const DIST_DIR = path.resolve(__dirname, '../dist');
const APP_DATA_FOLDER_NAME = 'Лист';
const AUTOSAVE_SUBDIR_NAME = 'autosave';
const ALLOWED_FOLDERS_FILE_NAME = 'allowed-folders.json';
const MAX_PROJECT_JSON_BYTES = 200 * 1024 * 1024;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const GOOGLE_CLIENT_ID_RE = /^[0-9]+-[a-z0-9_.-]+\.apps\.googleusercontent\.com$/i;
const GOOGLE_AUTH_TIMEOUT_MS = 3 * 60 * 1000;
// Authorized JavaScript origins registered on the Firebase/Google Web OAuth client
const GOOGLE_AUTH_LOOPBACK_PORTS = [5000, 80];
const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let mainWindow = null;
let appUpdater = null;
let allowedFoldersMap = null;
let activeGoogleAuthSession = null;
let lastLoopbackCleanupPromise = Promise.resolve();
const lastAutosaveFileByProjectId = new Map();

function buildCleanChromeUserAgent(rawUa) {
  const fallbackChrome = process.versions.chrome || '134.0.0.0';
  const base =
    typeof rawUa === 'string' && rawUa.trim()
      ? rawUa
      : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fallbackChrome} Safari/537.36`;
  return base
    .replace(/\s+Electron\/[\d.]+/gi, '')
    .replace(/\s+[^\s/]+\/[\d.]+(?=\s+Chrome\/)/u, '')
    .replace(/[^\x20-\x7E]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function formatLoopbackOrigin(port) {
  return port === 80 ? 'http://localhost' : `http://localhost:${port}`;
}

function closeHttpServerAsync(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const fallbackTimer = setTimeout(finish, 400);
    fallbackTimer.unref?.();
    try {
      server.once('close', () => {
        clearTimeout(fallbackTimer);
        finish();
      });
      server.close(() => {
        clearTimeout(fallbackTimer);
        finish();
      });
      server.closeAllConnections?.();
    } catch {
      clearTimeout(fallbackTimer);
      finish();
    }
  });
}

function listenServerOnce(server, listenOptions) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenOptions);
  });
}

async function bindAuthorizedLoopbackPort(requestHandler) {
  const errors = [];

  for (const candidatePort of GOOGLE_AUTH_LOOPBACK_PORTS) {
    const ipv4Server = http.createServer(requestHandler);
    try {
      await listenServerOnce(ipv4Server, { port: candidatePort, host: '127.0.0.1' });
    } catch (err) {
      await closeHttpServerAsync(ipv4Server);
      errors.push({
        port: candidatePort,
        code: err && err.code ? err.code : 'ERR',
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    let ipv6Server = http.createServer(requestHandler);
    try {
      await listenServerOnce(ipv6Server, { port: candidatePort, host: '::1', ipv6Only: true });
    } catch (err) {
      await closeHttpServerAsync(ipv6Server);
      ipv6Server = null;
      const code = err && err.code ? err.code : '';
      // If another app occupies [::1]:port, browsers resolving "localhost" to ::1 would hit it -> try next port
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        await closeHttpServerAsync(ipv4Server);
        errors.push({
          port: candidatePort,
          code,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      // EAFNOSUPPORT / EADDRNOTAVAIL means IPv6 loopback is unavailable -> IPv4 alone is sufficient
    }

    ipv4Server.on('error', () => {});
    if (ipv6Server) {
      ipv6Server.on('error', () => {});
    }

    return { port: candidatePort, ipv4Server, ipv6Server };
  }

  const detail = errors.map((e) => `:${e.port} (${e.code})`).join(', ');
  const error = new Error(
    `Локальные порты для входа через Google (5000 и 80) заняты или недоступны (${detail}). Освободите порт 5000 и повторите вход.`
  );
  error.code = 'auth/loopback-port-busy';
  throw error;
}

function buildLoopbackAuthHtml({ clientId, scopes, nonce, origin, loginHint }) {
  const safeConfigJson = JSON.stringify({
    clientId,
    scope: scopes.join(' '),
    driveScope: DRIVE_FILE_SCOPE,
    nonce,
    callbackUrl: `${origin}/callback`,
    loginHint: loginHint || '',
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Лист — Вход через Google</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #F8F9FA;
      color: #18181B;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #FFFFFF;
      border: 1px solid #E4E4E7;
      border-radius: 14px;
      box-shadow: 0 12px 32px rgba(9, 9, 11, 0.08);
      padding: 28px 24px;
    }
    .badge {
      display: inline-block;
      font-size: 12px;
      font-weight: 600;
      color: #52525B;
      background: #F4F4F5;
      border: 1px solid #E4E4E7;
      border-radius: 6px;
      padding: 3px 8px;
      margin-bottom: 12px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 19px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    p {
      margin: 0 0 20px;
      font-size: 14px;
      line-height: 1.55;
      color: #52525B;
    }
    .status {
      display: none;
      margin-bottom: 16px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      line-height: 1.45;
    }
    .status.error {
      display: block;
      background: #FEF2F2;
      border: 1px solid #FECACA;
      color: #991B1B;
    }
    .status.success {
      display: block;
      background: #ECFDF5;
      border: 1px solid #A7F3D0;
      color: #065F46;
    }
    .btn-google {
      width: 100%;
      height: 42px;
      border-radius: 8px;
      border: 1px solid #D4D4D8;
      background: #FFFFFF;
      color: #18181B;
      font-size: 14px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s;
    }
    .btn-google:hover:not(:disabled) {
      background: #F8F9FA;
      border-color: #A1A1AA;
    }
    .btn-google:disabled {
      opacity: 0.6;
      cursor: default;
    }
    .btn-cancel {
      margin-top: 10px;
      width: 100%;
      height: 36px;
      border-radius: 8px;
      border: none;
      background: transparent;
      color: #71717A;
      font-size: 13px;
      cursor: pointer;
    }
    .btn-cancel:hover {
      background: #F4F4F5;
      color: #18181B;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">Приложение «Лист»</div>
    <h1 id="title">Вход через Google</h1>
    <p id="desc">Выберите аккаунт Google и подтвердите доступ только к файлам проектов «Листа» в Google Диске (<code>drive.file</code>).</p>
    <div id="status" class="status" role="status"></div>
    <button id="loginBtn" type="button" class="btn-google" disabled>
      <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
      </svg>
      <span id="btnText">Загрузка Google OAuth…</span>
    </button>
    <button id="cancelBtn" type="button" class="btn-cancel">Отменить вход</button>
  </div>

  <script>
    const CFG = ${safeConfigJson};
    const statusEl = document.getElementById('status');
    const loginBtn = document.getElementById('loginBtn');
    const btnText = document.getElementById('btnText');
    const cancelBtn = document.getElementById('cancelBtn');
    let tokenClient = null;
    let finished = false;
    let forceConsent = false;

    function showStatus(kind, text) {
      statusEl.className = 'status ' + kind;
      statusEl.textContent = text;
    }

    async function sendResult(payload) {
      try {
        await fetch(CFG.callbackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({ nonce: CFG.nonce }, payload)),
        });
      } catch (e) {
        // App may have already closed the server
      }
    }

    function initGis() {
      if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
        showStatus('error', 'Не удалось инициализировать Google Identity Services.');
        return;
      }
      tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: CFG.clientId,
        scope: CFG.scope,
        include_granted_scopes: false,
        prompt: CFG.loginHint ? '' : 'select_account',
        hint: CFG.loginHint || undefined,
        callback: async (resp) => {
          if (resp && resp.error) {
            loginBtn.disabled = false;
            btnText.textContent = 'Продолжить через Google';
            if (resp.error === 'access_denied') {
              showStatus('error', 'Доступ отклонён. Нажмите кнопку ниже, чтобы попробовать снова, или отмените вход.');
            } else {
              showStatus('error', 'Ошибка Google OAuth: ' + (resp.error_description || resp.error));
            }
            return;
          }
          const granted =
            resp &&
            resp.access_token &&
            (window.google.accounts.oauth2.hasGrantedAllScopes
              ? window.google.accounts.oauth2.hasGrantedAllScopes(resp, CFG.driveScope)
              : String(resp.scope || '').split(/\\s+/).includes(CFG.driveScope));

          if (!granted) {
            forceConsent = true;
            if (resp && resp.access_token && window.google.accounts.oauth2.revoke) {
              try { window.google.accounts.oauth2.revoke(resp.access_token); } catch (e) {}
            }
            loginBtn.disabled = false;
            btnText.textContent = 'Продолжить через Google';
            showStatus(
              'error',
              'Для синхронизации необходимо разрешить доступ к файлам Google Диска (drive.file). Нажмите кнопку ещё раз и подтвердите разрешение.'
            );
            return;
          }

          finished = true;
          loginBtn.style.display = 'none';
          cancelBtn.style.display = 'none';
          showStatus('success', 'Вход выполнен! Вернитесь в приложение «Лист» — эту вкладку можно закрыть.');
          await sendResult({
            status: 'ok',
            accessToken: resp.access_token,
            scope: resp.scope || '',
            expiresIn: resp.expires_in || 3600,
          });
          setTimeout(() => {
            try { window.close(); } catch (e) {}
          }, 600);
        },
        error_callback: (err) => {
          loginBtn.disabled = false;
          btnText.textContent = 'Продолжить через Google';
          const errType = err && err.type ? err.type : 'popup_error';
          if (errType === 'popup_failed_to_open') {
            showStatus('error', 'Браузер заблокировал всплывающее окно Google. Разрешите всплывающие окна и нажмите кнопку снова.');
          } else if (errType === 'popup_closed') {
            showStatus('error', 'Окно выбора аккаунта было закрыто. Нажмите «Продолжить через Google» ещё раз или отмените вход.');
          } else {
            showStatus('error', 'Ошибка окна авторизации (' + errType + '). Попробуйте ещё раз.');
          }
        },
      });
      loginBtn.disabled = false;
      btnText.textContent = 'Продолжить через Google';
    }

    loginBtn.addEventListener('click', () => {
      if (!tokenClient || finished) return;
      statusEl.className = 'status';
      loginBtn.disabled = true;
      btnText.textContent = 'Ожидание ответа Google…';
      tokenClient.requestAccessToken({
        prompt: forceConsent ? 'consent' : CFG.loginHint ? '' : 'select_account',
        include_granted_scopes: false,
        hint: CFG.loginHint || undefined,
      });
    });

    cancelBtn.addEventListener('click', async () => {
      if (finished) return;
      finished = true;
      loginBtn.disabled = true;
      cancelBtn.disabled = true;
      showStatus('error', 'Вход отменён. Эту вкладку можно закрыть.');
      await sendResult({
        status: 'error',
        code: 'auth/user-cancelled',
        error: 'Вход в Google отменён пользователем в браузере.',
      });
      setTimeout(() => {
        try { window.close(); } catch (e) {}
      }, 400);
    });
  </script>
  <script
    src="https://accounts.google.com/gsi/client"
    async
    defer
    onload="initGis()"
    onerror="(function(){ showStatus('error', 'Не удалось загрузить accounts.google.com/gsi/client. Проверьте интернет или блокировщики.'); sendResult({ status: 'error', code: 'auth/network-request-failed', error: 'Не удалось загрузить скрипт авторизации Google (accounts.google.com).' }); })()"
  ></script>
</body>
</html>`;
}

function cancelActiveGoogleAuth(reasonCode = 'auth/user-cancelled', reasonMessage = 'Вход в Google отменён.') {
  if (!activeGoogleAuthSession) return false;
  const session = activeGoogleAuthSession;
  activeGoogleAuthSession = null;
  session.finish({
    ok: false,
    code: reasonCode,
    error: reasonMessage,
  });
  return true;
}

async function startLoopbackGoogleAuth({ oAuthClientId, scopes, loginHint }) {
  cancelActiveGoogleAuth('auth/cancelled-popup-request', 'Предыдущий запрос входа в Google заменён новым.');
  await lastLoopbackCleanupPromise;

  return new Promise((resolve) => {
    const nonce = crypto.randomBytes(24).toString('hex');
    let settled = false;
    let origin = '';
    let ipv4Server = null;
    let ipv6Server = null;
    let timeoutId = null;

    const cleanupServers = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      const s4 = ipv4Server;
      const s6 = ipv6Server;
      ipv4Server = null;
      ipv6Server = null;
      const cleanup = Promise.all([closeHttpServerAsync(s4), closeHttpServerAsync(s6)]).then(
        () => undefined
      );
      lastLoopbackCleanupPromise = cleanup;
      return cleanup;
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (activeGoogleAuthSession && activeGoogleAuthSession.nonce === nonce) {
        activeGoogleAuthSession = null;
      }
      void cleanupServers();
      resolve(result);
    };

    const handleHttpRequest = (req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
      res.setHeader('Connection', 'close');

      let reqUrl;
      try {
        reqUrl = new URL(req.url || '/', origin || 'http://localhost');
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/auth') {
        if (reqUrl.searchParams.get('nonce') !== nonce) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const html = buildLoopbackAuthHtml({
          clientId: oAuthClientId,
          scopes,
          nonce,
          origin,
          loginHint,
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/callback') {
        if (req.headers.origin && req.headers.origin !== origin) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }

        let rawBody = '';
        let aborted = false;
        req.on('data', (chunk) => {
          rawBody += chunk.toString('utf8');
          if (Buffer.byteLength(rawBody, 'utf8') > 16 * 1024) {
            aborted = true;
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false }));
            req.destroy();
          }
        });

        req.on('end', () => {
          if (aborted) return;
          let parsed;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false }));
            return;
          }

          if (!parsed || parsed.nonce !== nonce) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));

          focusMainWindow();

          if (parsed.status === 'ok' && typeof parsed.accessToken === 'string' && parsed.accessToken) {
            const rawExpiresIn = Number(parsed.expiresIn);
            const expiresIn =
              Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
                ? Math.min(Math.floor(rawExpiresIn), 86400)
                : 3600;
            finish({
              ok: true,
              accessToken: parsed.accessToken,
              scope: typeof parsed.scope === 'string' ? parsed.scope : '',
              expiresIn,
            });
          } else {
            finish({
              ok: false,
              code: typeof parsed.code === 'string' ? parsed.code : 'auth/unknown',
              error:
                typeof parsed.error === 'string'
                  ? parsed.error
                  : 'Не удалось завершить вход через системный браузер.',
            });
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    };

    bindAuthorizedLoopbackPort(handleHttpRequest)
      .then((bound) => {
        if (settled) {
          void closeHttpServerAsync(bound.ipv4Server);
          void closeHttpServerAsync(bound.ipv6Server);
          return;
        }

        ipv4Server = bound.ipv4Server;
        ipv6Server = bound.ipv6Server;
        origin = formatLoopbackOrigin(bound.port);
        activeGoogleAuthSession = { nonce, finish };

        timeoutId = setTimeout(() => {
          finish({
            ok: false,
            code: 'auth/timeout',
            error: 'Время ожидания входа в браузере истекло (3 мин). Попробуйте войти снова.',
          });
        }, GOOGLE_AUTH_TIMEOUT_MS);
        timeoutId.unref?.();

        const authPageUrl = `${origin}/auth?nonce=${encodeURIComponent(nonce)}`;
        shell.openExternal(authPageUrl).catch((openErr) => {
          finish({
            ok: false,
            code: 'auth/external-browser-failed',
            error:
              openErr instanceof Error
                ? `Не удалось открыть системный браузер: ${openErr.message}`
                : 'Не удалось открыть системный браузер для входа в Google.',
          });
        });
      })
      .catch((bindErr) => {
        finish({
          ok: false,
          code: (bindErr && bindErr.code) || 'auth/loopback-server-failed',
          error:
            bindErr instanceof Error
              ? bindErr.message
              : 'Не удалось запустить локальный сервер авторизации Google.',
        });
      });
  });
}

function getAppDataRootDir() {
  return path.join(app.getPath('appData'), APP_DATA_FOLDER_NAME);
}

function getAutosaveDir() {
  return path.join(getAppDataRootDir(), AUTOSAVE_SUBDIR_NAME);
}

function getAllowedFoldersPath() {
  return path.join(getAppDataRootDir(), ALLOWED_FOLDERS_FILE_NAME);
}

function normalizePathKey(dirPath) {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function ensureDirectory(dirPath) {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

function ensureAutosaveDirSync() {
  try {
    fs.mkdirSync(getAutosaveDir(), { recursive: true });
  } catch {
    // Will be retried lazily during IPC operations
  }
}

function loadAllowedFoldersMap() {
  if (allowedFoldersMap) return allowedFoldersMap;
  allowedFoldersMap = new Map();
  try {
    const raw = fs.readFileSync(getAllowedFoldersPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && path.isAbsolute(item)) {
          const resolved = path.resolve(item);
          allowedFoldersMap.set(normalizePathKey(resolved), resolved);
        }
      }
    }
  } catch {
    // Missing or unreadable allowlist starts empty
  }
  return allowedFoldersMap;
}

async function persistAllowedFoldersMap() {
  if (!allowedFoldersMap) return;
  try {
    await ensureDirectory(getAppDataRootDir());
    const list = Array.from(allowedFoldersMap.values());
    await writeFileAtomic(getAllowedFoldersPath(), JSON.stringify(list, null, 2));
  } catch {
    // Non-fatal; allowlist remains in memory for the current session
  }
}

function registerAllowedFolder(dirPath) {
  const resolved = path.resolve(dirPath);
  const map = loadAllowedFoldersMap();
  map.set(normalizePathKey(resolved), resolved);
  void persistAllowedFoldersMap();
  return resolved;
}

function isAllowedProjectFolder(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || !path.isAbsolute(dirPath)) {
    return false;
  }
  const key = normalizePathKey(dirPath);
  return loadAllowedFoldersMap().has(key);
}

function isTrustedIpcEvent(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  const frameUrl = event.senderFrame?.url || event.sender.getURL();
  if (!frameUrl) return false;
  try {
    const parsed = new URL(frameUrl);
    if (parsed.protocol === `${APP_SCHEME}:` && parsed.hostname === APP_HOST) {
      return true;
    }
    const devUrl = process.env.ELECTRON_DEV_URL;
    if (devUrl) {
      const devOrigin = new URL(devUrl).origin;
      if (parsed.origin === devOrigin) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function sanitizeBaseName(rawName) {
  const withoutExt = String(rawName || '')
    .replace(/\.board\.json$/i, '')
    .replace(/\.json$/i, '');
  let cleaned = withoutExt
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = 'проект';
  }
  return cleaned.slice(0, 120);
}

function sanitizeBoardFileName(rawName) {
  return `${sanitizeBaseName(rawName)}.board.json`;
}

function sanitizeProjectIdSuffix(projectId) {
  const cleaned = String(projectId || '')
    .replace(/^proj_/i, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .slice(0, 24);
  return cleaned || 'project';
}

function buildAutosaveFileName(projectName, projectId) {
  const base = sanitizeBaseName(projectName);
  const suffix = sanitizeProjectIdSuffix(projectId);
  return `${base} (${suffix}).board.json`;
}

async function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmpPath, content, 'utf8');
  try {
    await fs.promises.rename(tmpPath, targetPath);
  } catch (renameError) {
    try {
      await fs.promises.writeFile(targetPath, content, 'utf8');
    } finally {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
    if (!fs.existsSync(targetPath)) {
      throw renameError;
    }
  }
}

function registerIpcHandlers() {
  ipcMain.handle('list:get-autosave-dir', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    try {
      const autosaveDir = getAutosaveDir();
      await ensureDirectory(autosaveDir);
      return { ok: true, path: autosaveDir };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Не удалось подготовить папку автосохранений.',
      };
    }
  });

  ipcMain.handle('list:open-autosave-dir', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    try {
      const autosaveDir = getAutosaveDir();
      await ensureDirectory(autosaveDir);
      const openError = await shell.openPath(autosaveDir);
      if (openError) {
        return { ok: false, path: autosaveDir, error: openError };
      }
      return { ok: true, path: autosaveDir };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Не удалось открыть папку автосохранений.',
      };
    }
  });

  ipcMain.handle('list:open-folder', async (event, dirPath) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    if (typeof dirPath !== 'string' || !dirPath.trim() || !path.isAbsolute(dirPath)) {
      return { ok: false, error: 'Некорректный путь папки.' };
    }
    const resolvedDir = path.resolve(dirPath);
    const autosaveDir = path.resolve(getAutosaveDir());
    const isAutosave = normalizePathKey(resolvedDir) === normalizePathKey(autosaveDir);

    if (!isAutosave && !isAllowedProjectFolder(resolvedDir)) {
      return { ok: false, code: 'FOLDER_NOT_AUTHORIZED', error: 'Папка не подтверждена на этом ПК.' };
    }

    try {
      const stat = await fs.promises.stat(resolvedDir);
      if (!stat.isDirectory()) {
        return { ok: false, code: 'FOLDER_NOT_FOUND', error: 'Указанная папка не найдена.' };
      }
      const openError = await shell.openPath(resolvedDir);
      if (openError) {
        return { ok: false, error: openError };
      }
      return { ok: true, path: resolvedDir };
    } catch {
      return { ok: false, code: 'FOLDER_NOT_FOUND', error: 'Указанная папка не найдена.' };
    }
  });

  ipcMain.handle('list:select-project-folder', async (event, defaultPath) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, canceled: true, error: 'Недопустимый источник запроса.' };
    }

    let resolvedDefault;
    if (typeof defaultPath === 'string' && defaultPath.trim() && path.isAbsolute(defaultPath)) {
      try {
        const candidate = path.resolve(defaultPath);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          resolvedDefault = candidate;
        }
      } catch {
        // Ignore invalid defaultPath
      }
    }

    try {
      const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
        title: 'Выберите папку для сохранения проекта',
        defaultPath: resolvedDefault,
        properties: ['openDirectory', 'createDirectory'],
      });

      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { ok: true, canceled: true };
      }

      const selectedPath = registerAllowedFolder(result.filePaths[0]);
      return { ok: true, canceled: false, path: selectedPath };
    } catch (error) {
      return {
        ok: false,
        canceled: true,
        error: error instanceof Error ? error.message : 'Не удалось выбрать папку.',
      };
    }
  });

  ipcMain.handle('list:write-autosave', async (event, payload) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: 'Некорректные данные автосохранения.' };
    }

    const { projectId, projectName, json } = payload;
    if (
      typeof projectId !== 'string' ||
      !projectId.trim() ||
      typeof projectName !== 'string' ||
      typeof json !== 'string'
    ) {
      return { ok: false, error: 'Некорректные параметры файла автосохранения.' };
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_PROJECT_JSON_BYTES) {
      return { ok: false, error: 'Размер файла проекта превышает допустимый лимит.' };
    }

    try {
      const autosaveDir = path.resolve(getAutosaveDir());
      await ensureDirectory(autosaveDir);

      const fileName = buildAutosaveFileName(projectName, projectId);
      const targetPath = path.resolve(autosaveDir, fileName);
      if (path.dirname(targetPath) !== autosaveDir) {
        return { ok: false, error: 'Недопустимое имя файла.' };
      }

      await writeFileAtomic(targetPath, json);

      // Remove stale autosave file only on first save in session or if project was renamed
      const safeProjectKey = sanitizeProjectIdSuffix(projectId);
      const prevFileName = lastAutosaveFileByProjectId.get(safeProjectKey);
      if (prevFileName !== fileName) {
        const suffixTag = ` (${safeProjectKey}).board.json`;
        try {
          const entries = await fs.promises.readdir(autosaveDir);
          for (const entry of entries) {
            if (entry !== fileName && entry.endsWith(suffixTag)) {
              await fs.promises.unlink(path.join(autosaveDir, entry)).catch(() => {});
            }
          }
        } catch {
          // Ignore cleanup errors
        }
        lastAutosaveFileByProjectId.set(safeProjectKey, fileName);
      }

      return { ok: true, filePath: targetPath, fileName };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Ошибка записи автосохранения.',
      };
    }
  });

  ipcMain.handle('list:write-project-to-folder', async (event, payload) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: 'Некорректные данные сохранения.' };
    }

    const { dirPath, fileName, json } = payload;
    if (
      typeof dirPath !== 'string' ||
      !dirPath.trim() ||
      !path.isAbsolute(dirPath) ||
      typeof fileName !== 'string' ||
      typeof json !== 'string'
    ) {
      return { ok: false, error: 'Некорректные параметры сохранения в папку.' };
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_PROJECT_JSON_BYTES) {
      return { ok: false, error: 'Размер файла проекта превышает допустимый лимит.' };
    }

    const resolvedDir = path.resolve(dirPath);
    if (!isAllowedProjectFolder(resolvedDir)) {
      return {
        ok: false,
        code: 'FOLDER_NOT_AUTHORIZED',
        error: 'Выберите папку сохранения заново на этом устройстве.',
      };
    }

    try {
      const stat = await fs.promises.stat(resolvedDir);
      if (!stat.isDirectory()) {
        return {
          ok: false,
          code: 'FOLDER_NOT_FOUND',
          error: 'Выбранная папка сохранения не найдена.',
        };
      }
    } catch {
      return {
        ok: false,
        code: 'FOLDER_NOT_FOUND',
        error: 'Выбранная папка сохранения не найдена.',
      };
    }

    try {
      const safeFileName = sanitizeBoardFileName(fileName);
      const targetPath = path.resolve(resolvedDir, safeFileName);
      if (path.dirname(targetPath) !== resolvedDir) {
        return { ok: false, error: 'Недопустимое имя файла.' };
      }

      await writeFileAtomic(targetPath, json);
      return { ok: true, filePath: targetPath, fileName: safeFileName };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Не удалось записать файл в папку проекта.',
      };
    }
  });

  ipcMain.handle('list:google-sign-in', async (event, payload) => {
    if (!isTrustedIpcEvent(event)) {
      return {
        ok: false,
        code: 'auth/untrusted-ipc',
        error: 'Недопустимый источник запроса авторизации.',
      };
    }

    const oAuthClientId =
      payload && typeof payload.oAuthClientId === 'string' ? payload.oAuthClientId.trim() : '';
    if (!oAuthClientId || !GOOGLE_CLIENT_ID_RE.test(oAuthClientId)) {
      return {
        ok: false,
        code: 'auth/invalid-oauth-client-id',
        error: 'Некорректный или отсутствующий oAuthClientId в конфигурации приложения.',
      };
    }

    const rawScopes = Array.isArray(payload?.scopes) ? payload.scopes : [];
    const scopes = Array.from(
      new Set([
        DRIVE_FILE_SCOPE,
        ...rawScopes.filter((s) => typeof s === 'string' && s.trim()),
      ])
    );

    const rawHint = typeof payload?.loginHint === 'string' ? payload.loginHint : '';
    const loginHint = rawHint.replace(/[\x00-\x1F\x7F]+/g, '').trim().slice(0, 254);

    return startLoopbackGoogleAuth({ oAuthClientId, scopes, loginHint });
  });

  ipcMain.handle('list:google-sign-in-cancel', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false };
    }
    const cancelled = cancelActiveGoogleAuth(
      'auth/user-cancelled',
      'Вход в Google отменён пользователем.'
    );
    return { ok: cancelled };
  });

  ipcMain.handle('list:read-clipboard', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false };
    }
    try {
      const text = clipboard.readText() || '';
      const html = clipboard.readHTML() || '';
      let imagePngBase64 = '';
      if (!text.trim()) {
        const img = clipboard.readImage();
        if (img && !img.isEmpty()) {
          const pngBuf = img.toPNG();
          if (pngBuf && pngBuf.length > 0 && pngBuf.length <= 25 * 1024 * 1024) {
            imagePngBase64 = pngBuf.toString('base64');
          }
        }
      }
      return {
        ok: true,
        text,
        html,
        imagePngBase64,
      };
    } catch {
      return { ok: false };
    }
  });
}

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    const reqUrl = new URL(request.url);
    const decodedPath = decodeURIComponent(reqUrl.pathname || '/');
    const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let targetPath = path.resolve(DIST_DIR, relativePath);

    const isInsideDist =
      targetPath === DIST_DIR || targetPath.startsWith(DIST_DIR + path.sep);

    if (!isInsideDist) {
      targetPath = path.join(DIST_DIR, 'index.html');
    } else {
      try {
        const stat = await fs.promises.stat(targetPath);
        if (stat.isDirectory()) {
          targetPath = path.join(DIST_DIR, 'index.html');
        }
      } catch {
        targetPath = path.join(DIST_DIR, 'index.html');
      }
    }

    return net.fetch(pathToFileURL(targetPath).toString());
  });
}

function isAuthPopupUrl(rawUrl) {
  if (!rawUrl || rawUrl === 'about:blank') {
    return true;
  }
  try {
    const { protocol, hostname } = new URL(rawUrl);
    if (protocol === 'about:') return true;
    return (
      hostname === 'accounts.google.com' ||
      hostname.endsWith('.google.com') ||
      hostname.endsWith('.firebaseapp.com') ||
      hostname.endsWith('.web.app')
    );
  } catch {
    return false;
  }
}

function resolveWindowIcon() {
  const candidates = [
    path.join(DIST_DIR, 'pwa-512x512.png'),
    path.resolve(__dirname, '../public/pwa-512x512.png'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function createMainWindow() {
  const cleanUserAgent = buildCleanChromeUserAgent(app.userAgentFallback);

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Лист — Доски и проекты',
    backgroundColor: '#FFFFFF',
    autoHideMenuBar: true,
    icon: resolveWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
    },
  });

  win.webContents.setUserAgent(cleanUserAgent);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          autoHideMenuBar: true,
          parent: win,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('did-create-window', (childWindow) => {
    childWindow.webContents.setUserAgent(cleanUserAgent);
  });

  const devUrl = process.env.ELECTRON_DEV_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadURL(`${APP_SCHEME}://${APP_HOST}/`);
  }

  win.on('closed', () => {
    cancelActiveGoogleAuth('auth/window-closed', 'Главное окно приложения было закрыто.');
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mainWindow = win;
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(() => {
  app.userAgentFallback = buildCleanChromeUserAgent(app.userAgentFallback);
  ensureAutosaveDirSync();
  loadAllowedFoldersMap();
  registerAppProtocol();
  registerIpcHandlers();
  setupGoogleSessionStore({
    ipcMain,
    safeStorage,
    getAppDataRootDir,
    isTrustedIpcEvent,
  });
  appUpdater = setupAppUpdater({
    app,
    ipcMain,
    dialog,
    getMainWindow: () => mainWindow,
    isTrustedIpcEvent,
  });
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  cancelActiveGoogleAuth('auth/window-closed', 'Приложение закрыто.');
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  appUpdater?.dispose?.();
  appUpdater = null;
  cancelActiveGoogleAuth('auth/app-quit', 'Приложение завершает работу.');
});

