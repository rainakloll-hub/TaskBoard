'use strict';

const fs = require('fs');
const path = require('path');

const SESSION_FILE_NAME = 'google-session.enc';
const SESSION_SCHEMA_VERSION = 1;
const MAX_SESSION_JSON_BYTES = 16 * 1024;
const MAX_TOKEN_LENGTH = 4096;
const MAX_FIELD_LENGTH = 256;
const MAX_URL_LENGTH = 2048;

function sanitizeOptionalString(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\x00-\x1F\x7F]+/g, '').trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function sanitizePhotoUrl(value) {
  const cleaned = sanitizeOptionalString(value, MAX_URL_LENGTH);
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
}

function sanitizeAccessToken(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH || /[\x00-\x1F\x7F\s]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeSessionPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawUser = raw.user;
  if (!rawUser || typeof rawUser !== 'object') return null;

  const uid = sanitizeOptionalString(rawUser.uid, MAX_FIELD_LENGTH);
  if (!uid) return null;

  const user = {
    uid,
    email: sanitizeOptionalString(rawUser.email, 254),
    displayName: sanitizeOptionalString(rawUser.displayName, MAX_FIELD_LENGTH),
    photoURL: sanitizePhotoUrl(rawUser.photoURL),
  };

  const accessToken = sanitizeAccessToken(raw.accessToken);
  const rawExpiresAt = Number(raw.expiresAt);
  const expiresAt =
    accessToken && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0
      ? Math.floor(rawExpiresAt)
      : 0;

  return {
    user,
    accessToken,
    expiresAt,
  };
}

function resolveSessionFilePath(getAppDataRootDir) {
  const rootDir = path.resolve(getAppDataRootDir());
  const targetPath = path.resolve(rootDir, SESSION_FILE_NAME);
  if (!targetPath.startsWith(rootDir + path.sep)) {
    throw new Error('Invalid session storage path.');
  }
  return { rootDir, targetPath };
}

async function writeEncryptedFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.promises.rename(tmpPath, targetPath);
  } catch (renameError) {
    try {
      await fs.promises.writeFile(targetPath, content, { encoding: 'utf8', mode: 0o600 });
    } finally {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
    if (!fs.existsSync(targetPath)) {
      throw renameError;
    }
  }
}

function setupGoogleSessionStore({ ipcMain, safeStorage, getAppDataRootDir, isTrustedIpcEvent }) {
  const canEncrypt = () => {
    try {
      return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };

  const readSessionFromDisk = async () => {
    const { targetPath } = resolveSessionFilePath(getAppDataRootDir);
    let rawText;
    try {
      rawText = await fs.promises.readFile(targetPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return null;
      }
      return null;
    }

    if (!rawText || Buffer.byteLength(rawText, 'utf8') > MAX_SESSION_JSON_BYTES * 2) {
      await fs.promises.unlink(targetPath).catch(() => {});
      return null;
    }

    let envelope;
    try {
      envelope = JSON.parse(rawText);
    } catch {
      await fs.promises.unlink(targetPath).catch(() => {});
      return null;
    }

    if (!envelope || typeof envelope !== 'object' || envelope.version !== SESSION_SCHEMA_VERSION) {
      await fs.promises.unlink(targetPath).catch(() => {});
      return null;
    }

    if (envelope.encrypted === true) {
      if (!canEncrypt() || typeof envelope.data !== 'string' || !envelope.data) {
        return null;
      }
      try {
        const decryptedText = safeStorage.decryptString(Buffer.from(envelope.data, 'base64'));
        const parsed = JSON.parse(decryptedText);
        const sanitized = sanitizeSessionPayload(parsed);
        if (!sanitized) {
          await fs.promises.unlink(targetPath).catch(() => {});
        }
        return sanitized;
      } catch {
        // Key changed or corrupted file: remove stale encrypted blob
        await fs.promises.unlink(targetPath).catch(() => {});
        return null;
      }
    }

    // Fallback when OS keystore was unavailable at write time: only non-secret profile is stored
    if (envelope.encrypted === false && envelope.user) {
      return sanitizeSessionPayload({
        user: envelope.user,
        accessToken: null,
        expiresAt: 0,
      });
    }

    return null;
  };

  const saveSessionToDisk = async (payload) => {
    const sanitized = sanitizeSessionPayload(payload);
    if (!sanitized) {
      return { ok: false, error: 'Некорректные данные сессии Google.' };
    }

    const serialized = JSON.stringify(sanitized);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_JSON_BYTES) {
      return { ok: false, error: 'Размер данных сессии превышает допустимый лимит.' };
    }

    const { rootDir, targetPath } = resolveSessionFilePath(getAppDataRootDir);
    await fs.promises.mkdir(rootDir, { recursive: true });

    let envelope;
    if (canEncrypt()) {
      const encryptedBuf = safeStorage.encryptString(serialized);
      envelope = {
        version: SESSION_SCHEMA_VERSION,
        encrypted: true,
        data: encryptedBuf.toString('base64'),
      };
    } else {
      // Never write plaintext OAuth access tokens to disk when OS encryption is unavailable
      envelope = {
        version: SESSION_SCHEMA_VERSION,
        encrypted: false,
        user: sanitized.user,
      };
    }

    await writeEncryptedFileAtomic(targetPath, JSON.stringify(envelope));
    return { ok: true, encrypted: envelope.encrypted };
  };

  const clearSessionOnDisk = async () => {
    const { targetPath } = resolveSessionFilePath(getAppDataRootDir);
    try {
      await fs.promises.unlink(targetPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
    return { ok: true };
  };

  ipcMain.handle('list:google-session-load', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    try {
      const session = await readSessionFromDisk();
      return { ok: true, session };
    } catch (error) {
      return {
        ok: false,
        session: null,
        error: error instanceof Error ? error.message : 'Не удалось прочитать сессию Google.',
      };
    }
  });

  ipcMain.handle('list:google-session-save', async (event, payload) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    try {
      return await saveSessionToDisk(payload);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Не удалось сохранить сессию Google.',
      };
    }
  });

  ipcMain.handle('list:google-session-clear', async (event) => {
    if (!isTrustedIpcEvent(event)) {
      return { ok: false, error: 'Недопустимый источник запроса.' };
    }
    try {
      return await clearSessionOnDisk();
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Не удалось очистить сессию Google.',
      };
    }
  });
}

module.exports = {
  setupGoogleSessionStore,
};
