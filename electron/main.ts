import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type PaperSize = '80mm' | '58mm' | 'A5' | 'A4';

let mainWindow: BrowserWindow | null = null;
let serverProcess: ChildProcess | null = null;

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Could not allocate free port.')));
      }
    });
  });
}

function waitForServer(url: string, timeoutMs = 15000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) {
          resolve();
        } else if (Date.now() - startedAt > timeoutMs) {
          reject(new Error(`Server responded with status ${res.statusCode}`));
        } else {
          setTimeout(attempt, 200);
        }
      });
      req.on('error', () => {
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error('Local backend did not start within 15 seconds.'));
        } else {
          setTimeout(attempt, 200);
        }
      });
      req.setTimeout(1500, () => req.destroy());
    };
    attempt();
  });
}

function stopBackend() {
  if (serverProcess && !serverProcess.killed) {
    try {
      serverProcess.kill('SIGTERM');
    } catch {
      // ignore shutdown race
    }
    serverProcess = null;
  }
}

async function startBackend(port: number): Promise<void> {
  const appRoot = app.getAppPath();
  const userDataDir = app.getPath('userData');
  fs.mkdirSync(userDataDir, { recursive: true });

  const serverEntry = path.join(appRoot, 'dist-server', 'server.mjs');
  const distDir = path.join(appRoot, 'dist');
  const schemaPath = path.join(appRoot, 'server', 'schema.sql');

  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Bundled server not found at ${serverEntry}`);
  }

  serverProcess = spawn(process.execPath, [serverEntry], {
    cwd: userDataDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: String(port),
      AGRILEDGER_BIND_HOST: '127.0.0.1',
      AGRILEDGER_DATA_DIR: userDataDir,
      AGRILEDGER_DIST_DIR: distDir,
      AGRILEDGER_SCHEMA_PATH: schemaPath,
    },
  });

  serverProcess.stdout?.on('data', (chunk) => {
    process.stdout.write(`[backend] ${chunk}`);
  });
  serverProcess.stderr?.on('data', (chunk) => {
    process.stderr.write(`[backend:err] ${chunk}`);
  });

  serverProcess.on('exit', (code) => {
    if (code && code !== 0 && !app.isQuitting) {
      console.error(`Backend exited unexpectedly with code ${code}`);
    }
  });

  await waitForServer(`http://127.0.0.1:${port}/api/catalog/public`);
}

function pxToMicrons(px: number): number {
  // 96 CSS px = 1 inch = 25400 microns
  return Math.round((px / 96) * 25400);
}

function getPrintPageSize(paperSize: PaperSize, heightPx?: number): 'A4' | 'A5' | { width: number; height: number } {
  if (paperSize === 'A4') return 'A4';
  if (paperSize === 'A5') return 'A5';
  const widthMicrons = paperSize === '58mm' ? 58000 : 80000;
  const heightMicrons = Math.max(120000, pxToMicrons((heightPx || 650) + 40));
  return { width: widthMicrons, height: heightMicrons };
}

function getPdfPageSize(paperSize: PaperSize, heightPx?: number): 'A4' | 'A5' | { width: number; height: number } {
  // Electron printToPDF accepts standard names ('A4' | 'A5') or inches ({ width, height })
  if (paperSize === 'A4') return 'A4';
  if (paperSize === 'A5') return 'A5';
  const widthInches = paperSize === '58mm' ? 58 / 25.4 : 80 / 25.4;
  const heightInches = Math.max(4.5, ((heightPx || 650) + 40) / 96);
  return { width: Number(widthInches.toFixed(3)), height: Number(heightInches.toFixed(3)) };
}

async function withHiddenReceiptWindow<T>(
  html: string,
  paperSize: PaperSize,
  fn: (win: BrowserWindow, heightPx: number) => Promise<T>
): Promise<T> {
  const tmpFile = path.join(
    app.getPath('temp'),
    `grafino-receipt-${Date.now()}-${Math.random().toString(36).slice(2)}.html`
  );
  fs.writeFileSync(tmpFile, html, 'utf8');

  const winWidth = paperSize === '58mm' ? 240 : paperSize === '80mm' ? 320 : paperSize === 'A5' ? 600 : 820;
  const printWin = new BrowserWindow({
    show: false,
    width: winWidth,
    height: 900,
    backgroundColor: '#ffffff',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    await printWin.loadFile(tmpFile);
    await printWin.webContents.executeJavaScript(
      'Promise.resolve(document.fonts && document.fonts.ready).then(() => true)'
    );
    const heightPx = await printWin.webContents.executeJavaScript(
      'Math.ceil(Math.max(document.body.scrollHeight, document.documentElement.scrollHeight))'
    );
    return await fn(printWin, Number(heightPx) || 650);
  } finally {
    if (!printWin.isDestroyed()) printWin.destroy();
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore temp cleanup race
    }
  }
}

function registerPrintingIpc() {
  ipcMain.handle('printers:list', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return [];
    const list = await mainWindow.webContents.getPrintersAsync();
    return list.map((p: { name: string; displayName?: string; isDefault?: boolean; status?: number }) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault),
      status: Number(p.status ?? 0),
    }));
  });

  ipcMain.handle(
    'receipt:print',
    async (
      _event: unknown,
      payload: { html: string; deviceName?: string; paperSize: PaperSize; silent: boolean }
    ) => {
      if (!payload?.html || typeof payload.html !== 'string') {
        return { ok: false, error: 'Missing receipt HTML.' };
      }
      const paperSize: PaperSize =
        payload.paperSize === '58mm' ||
        payload.paperSize === '80mm' ||
        payload.paperSize === 'A5' ||
        payload.paperSize === 'A4'
          ? payload.paperSize
          : 'A5';

      try {
        return await withHiddenReceiptWindow(payload.html, paperSize, (printWin, heightPx) => {
          return new Promise<{ ok: boolean; error?: string }>((resolve) => {
            const pageSize = getPrintPageSize(paperSize, heightPx);
            printWin.webContents.print(
              {
                silent: Boolean(payload.silent),
                printBackground: true,
                deviceName: payload.deviceName || undefined,
                pageSize,
                margins: { marginType: 'none' },
              },
              (success: boolean, failureReason: string) => {
                if (success) resolve({ ok: true });
                else resolve({ ok: false, error: failureReason || 'Print job failed or canceled.' });
              }
            );
          });
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Print failed.' };
      }
    }
  );

  ipcMain.handle(
    'receipt:save-pdf',
    async (
      _event: unknown,
      payload: { html: string; defaultFileName?: string; paperSize: PaperSize }
    ) => {
      if (!payload?.html || typeof payload.html !== 'string') {
        return { ok: false, error: 'Missing receipt HTML.' };
      }
      const paperSize: PaperSize =
        payload.paperSize === '58mm' ||
        payload.paperSize === '80mm' ||
        payload.paperSize === 'A5' ||
        payload.paperSize === 'A4'
          ? payload.paperSize
          : 'A5';

      const defaultName = (payload.defaultFileName || 'KisanShop-Receipt.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
      const saveResult = await dialog.showSaveDialog(mainWindow || undefined!, {
        title: 'Save Receipt as PDF',
        defaultPath: path.join(app.getPath('documents'), defaultName.endsWith('.pdf') ? defaultName : `${defaultName}.pdf`),
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
      });

      if (saveResult.canceled || !saveResult.filePath) {
        return { ok: false, canceled: true };
      }

      try {
        const pdfBuffer = await withHiddenReceiptWindow(payload.html, paperSize, async (printWin, heightPx) => {
          const pageSize = getPdfPageSize(paperSize, heightPx);
          return printWin.webContents.printToPDF({
            printBackground: true,
            pageSize,
            preferCSSPageSize: paperSize === 'A4' || paperSize === 'A5',
          });
        });
        fs.writeFileSync(saveResult.filePath, pdfBuffer);
        return { ok: true, filePath: saveResult.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'PDF generation failed.' };
      }
    }
  );
}

function getBackupConfigPath(): string {
  return path.join(app.getPath('userData'), 'backup-config.json');
}

interface BackupConfig {
  oneDriveBackupDir: string;
  autoSaveEnabled: boolean;
  autoSaveIntervalMin: number;
  lastBackupAt?: string;
  lastBackupFile?: string;
}

const AUTO_BACKUP_DEBOUNCE_MS = 5000;
const AUTO_BACKUP_KEEP_COUNT = 30;
let autoBackupLastWriteMs = 0;
let autoBackupInFlight = false;

function readBackupConfig(): BackupConfig {
  try {
    const raw = fs.readFileSync(getBackupConfigPath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawInterval = Number(parsed.autoSaveIntervalMin);
    return {
      oneDriveBackupDir: typeof parsed.oneDriveBackupDir === 'string' ? parsed.oneDriveBackupDir : '',
      autoSaveEnabled: parsed.autoSaveEnabled === true,
      autoSaveIntervalMin:
        Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.min(240, Math.round(rawInterval)) : 10,
      lastBackupAt: typeof parsed.lastBackupAt === 'string' ? parsed.lastBackupAt : undefined,
      lastBackupFile: typeof parsed.lastBackupFile === 'string' ? parsed.lastBackupFile : undefined,
    };
  } catch {
    return { oneDriveBackupDir: '', autoSaveEnabled: false, autoSaveIntervalMin: 10 };
  }
}

function writeBackupConfig(cfg: BackupConfig): void {
  const cfgPath = getBackupConfigPath();
  const tmpPath = `${cfgPath}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmpPath, cfgPath);
}

function resolveBackupsDir(baseFolder: string): string {
  const trimmed = baseFolder.trim();
  if (!trimmed) throw new Error('Select a OneDrive / backup folder first.');
  const baseName = path.basename(trimmed).toLowerCase();
  return baseName === 'agriledgerbackups' ? trimmed : path.join(trimmed, 'AgriLedgerBackups');
}

function pruneOldAutoSnapshots(backupsDir: string): void {
  try {
    const autoFiles = fs
      .readdirSync(backupsDir)
      .filter((f: string) => f.startsWith('agriledger-auto-') && f.endsWith('.json') && !f.endsWith('.tmp'))
      .map((name: string) => {
        const full = path.join(backupsDir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a: { mtimeMs: number }, b: { mtimeMs: number }) => b.mtimeMs - a.mtimeMs);
    for (const stale of autoFiles.slice(AUTO_BACKUP_KEEP_COUNT)) {
      fs.unlinkSync(stale.full);
    }
  } catch {
    // Non-fatal cleanup
  }
}

function writeFileAtomic(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore unlink error
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore unlink error
    }
    throw err;
  }
}

function writeAtomicOneDriveSnapshot(
  folderPath: string,
  jsonText: string,
  fileName?: string,
  isAuto = false
): { ok: true; fileName: string; filePath: string; backupsDir: string; savedAt: string } {
  const backupsDir = resolveBackupsDir(folderPath);
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = isAuto ? 'agriledger-auto' : 'agriledger-backup';
  const safeName = (fileName || `${prefix}-${stamp}.json`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const finalName = safeName.endsWith('.json') ? safeName : `${safeName}.json`;
  const targetPath = path.join(backupsDir, finalName);

  // Atomic snapshot write (temp file -> fsync -> rename): never touches live SQLite DB/WAL files
  writeFileAtomic(targetPath, jsonText);
  writeFileAtomic(path.join(backupsDir, 'latest.json'), jsonText);

  if (isAuto) {
    pruneOldAutoSnapshots(backupsDir);
  }

  const nowIso = new Date().toISOString();
  const cur = readBackupConfig();
  writeBackupConfig({
    ...cur,
    oneDriveBackupDir: folderPath || cur.oneDriveBackupDir,
    lastBackupAt: nowIso,
    lastBackupFile: finalName,
  });

  return { ok: true, fileName: finalName, filePath: targetPath, backupsDir, savedAt: nowIso };
}

function registerBackupIpc() {
  ipcMain.handle('backup:get-config', () => readBackupConfig());

  ipcMain.handle(
    'backup:set-config',
    (_event: unknown, next: { oneDriveBackupDir?: string; autoSaveEnabled?: boolean; autoSaveIntervalMin?: number }) => {
      const cur = readBackupConfig();
      const nextInterval =
        typeof next?.autoSaveIntervalMin === 'number' && Number.isFinite(next.autoSaveIntervalMin)
          ? Math.max(0, Math.min(240, Math.round(next.autoSaveIntervalMin)))
          : cur.autoSaveIntervalMin;
      const updated: BackupConfig = {
        ...cur,
        oneDriveBackupDir: typeof next?.oneDriveBackupDir === 'string' ? next.oneDriveBackupDir.trim() : cur.oneDriveBackupDir,
        autoSaveEnabled: typeof next?.autoSaveEnabled === 'boolean' ? next.autoSaveEnabled : cur.autoSaveEnabled,
        autoSaveIntervalMin: nextInterval,
      };
      writeBackupConfig(updated);
      return updated;
    }
  );

  ipcMain.handle('backup:pick-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow || undefined!, {
      title: 'Select OneDrive Backup Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths?.length) {
      return { ok: false, canceled: true };
    }
    const chosen = res.filePaths[0];
    const cur = readBackupConfig();
    const updated: BackupConfig = { ...cur, oneDriveBackupDir: chosen };
    writeBackupConfig(updated);
    return { ok: true, folderPath: chosen, backupsDir: resolveBackupsDir(chosen) };
  });

  ipcMain.handle(
    'backup:write-onedrive',
    async (_event: unknown, payload: { folderPath: string; jsonText: string; fileName?: string }) => {
      try {
        if (!payload?.jsonText || typeof payload.jsonText !== 'string') {
          return { ok: false, error: 'Backup snapshot payload is empty.' };
        }
        const folderPath = (payload.folderPath || readBackupConfig().oneDriveBackupDir).trim();
        return writeAtomicOneDriveSnapshot(folderPath, payload.jsonText, payload.fileName, false);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Failed to write OneDrive backup.' };
      }
    }
  );

  ipcMain.handle(
    'backup:write-auto-snapshot',
    async (_event: unknown, payload: { reason?: string; jsonText: string; fileName?: string }) => {
      const cfg = readBackupConfig();
      if (!cfg.autoSaveEnabled || !cfg.oneDriveBackupDir) {
        return { ok: true, skipped: true };
      }
      if (!payload?.jsonText || typeof payload.jsonText !== 'string') {
        return { ok: false, error: 'Auto-backup snapshot payload is empty.' };
      }
      const now = Date.now();
      const bypassDebounce = payload.reason === 'day_close';
      if (autoBackupInFlight || (!bypassDebounce && now - autoBackupLastWriteMs < AUTO_BACKUP_DEBOUNCE_MS)) {
        return { ok: true, skipped: true };
      }
      autoBackupInFlight = true;
      try {
        const res = writeAtomicOneDriveSnapshot(cfg.oneDriveBackupDir, payload.jsonText, payload.fileName, true);
        autoBackupLastWriteMs = Date.now();
        return res;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Auto-backup write failed.' };
      } finally {
        autoBackupInFlight = false;
      }
    }
  );

  ipcMain.handle('backup:list-onedrive', async (_event: unknown, folderPath?: string) => {
    try {
      const target = folderPath || readBackupConfig().oneDriveBackupDir;
      if (!target) return { ok: true, backupsDir: '', files: [] };
      const backupsDir = resolveBackupsDir(target);
      if (!fs.existsSync(backupsDir)) return { ok: true, backupsDir, files: [] };
      const entries = fs
        .readdirSync(backupsDir)
        .filter((f: string) => f.endsWith('.json') && !f.endsWith('.tmp'))
        .map((name: string) => {
          const full = path.join(backupsDir, name);
          const stat = fs.statSync(full);
          return { name, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
        })
        .sort((a: { modifiedAt: string }, b: { modifiedAt: string }) => b.modifiedAt.localeCompare(a.modifiedAt));
      return { ok: true, backupsDir, files: entries.slice(0, 20) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not list OneDrive backups.', files: [] };
    }
  });

  ipcMain.handle('backup:read-onedrive', async (_event: unknown, payload: { folderPath?: string; fileName: string }) => {
    try {
      const target = payload?.folderPath || readBackupConfig().oneDriveBackupDir;
      const backupsDir = resolveBackupsDir(target);
      const safeName = path.basename(payload?.fileName || 'latest.json');
      const fullPath = path.join(backupsDir, safeName);
      if (!fs.existsSync(fullPath)) {
        return { ok: false, error: `Backup file "${safeName}" not found.` };
      }
      const jsonText = fs.readFileSync(fullPath, 'utf8');
      return { ok: true, fileName: safeName, jsonText };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not read OneDrive backup.' };
    }
  });
}

function sendUpdaterStatus(payload: { state: string; version?: string; percent?: number; message?: string }) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', payload);
  }
}

function registerUpdaterIpc() {
  let updaterPromise: Promise<{ autoUpdater: typeof import('electron-updater').autoUpdater }> | null = null;
  let listenersAttached = false;

  const getUpdater = async () => {
    if (!app.isPackaged) return null;
    if (!updaterPromise) {
      updaterPromise = import('electron-updater');
    }
    const mod = await updaterPromise;
    const { autoUpdater } = mod;
    if (!listenersAttached) {
      listenersAttached = true;
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.on('checking-for-update', () => {
        sendUpdaterStatus({ state: 'checking', message: 'Checking for desktop updates...' });
      });
      autoUpdater.on('update-available', (info) => {
        sendUpdaterStatus({
          state: 'available',
          version: info.version,
          message: `Desktop version ${info.version} is ready to download.`,
        });
      });
      autoUpdater.on('update-not-available', () => {
        sendUpdaterStatus({ state: 'up-to-date', message: 'You are on the latest desktop version.' });
      });
      autoUpdater.on('download-progress', (progress) => {
        sendUpdaterStatus({
          state: 'downloading',
          percent: progress.percent,
          message: `Downloading update (${Math.round(progress.percent)}%)...`,
        });
      });
      autoUpdater.on('update-downloaded', (info) => {
        sendUpdaterStatus({
          state: 'downloaded',
          version: info.version,
          message: `Version ${info.version} downloaded. Restart to apply.`,
        });
      });
      autoUpdater.on('error', (err) => {
        sendUpdaterStatus({
          state: 'error',
          message: err instanceof Error ? err.message : 'Update check failed.',
        });
      });
    }
    return autoUpdater;
  };

  ipcMain.handle('updater:check', async () => {
    if (!app.isPackaged) {
      return { ok: false, state: 'disabled', message: 'Auto-updater is disabled in development builds.' };
    }
    try {
      const autoUpdater = await getUpdater();
      if (!autoUpdater) return { ok: false, state: 'disabled', message: 'Updater unavailable.' };
      const res = await autoUpdater.checkForUpdates();
      const version = res?.updateInfo?.version;
      return { ok: true, state: version && version !== app.getVersion() ? 'available' : 'up-to-date', message: 'Update check complete.' };
    } catch (err) {
      return { ok: false, state: 'error', error: err instanceof Error ? err.message : 'Update check failed.' };
    }
  });

  ipcMain.handle('updater:download', async () => {
    if (!app.isPackaged) return { ok: false, error: 'Updater disabled in dev.' };
    try {
      const autoUpdater = await getUpdater();
      if (!autoUpdater) return { ok: false, error: 'Updater unavailable.' };
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Download failed.' };
    }
  });

  ipcMain.handle('updater:install', async () => {
    if (!app.isPackaged) return { ok: false, error: 'Updater disabled in dev.' };
    try {
      const autoUpdater = await getUpdater();
      if (!autoUpdater) return { ok: false, error: 'Updater unavailable.' };
      setImmediate(() => autoUpdater.quitAndInstall());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Install failed.' };
    }
  });

  // Gentle non-blocking check 10 seconds after launch (packaged builds only)
  if (app.isPackaged) {
    setTimeout(() => {
      void getUpdater()
        .then((u) => u?.checkForUpdates())
        .catch(() => {});
    }, 10_000);
  }
}

declare global {
  namespace Electron {
    interface App {
      isQuitting?: boolean;
    }
  }
}

async function createWindow(port: number) {
  const preloadPath = path.join(__dirname, 'preload.cjs');
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 820,
    minWidth: 1024,
    minHeight: 640,
    title: 'Grafino Agro',
    autoHideMenuBar: true,
    backgroundColor: '#f1f5f9',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: fs.existsSync(preloadPath) ? preloadPath : undefined,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(`http://127.0.0.1:${port}`);
}

function ensureSafeUserDataPath(): string {
  app.setName('Grafino Agro');
  const defaultUserData = path.resolve(app.getPath('userData'));
  const installDir = path.resolve(path.dirname(process.execPath));
  const rel = path.relative(installDir, defaultUserData);
  const insideInstallDir =
    !rel || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (insideInstallDir) {
    const safeDir = path.join(app.getPath('appData'), 'Grafino Agro');
    fs.mkdirSync(safeDir, { recursive: true });
    app.setPath('userData', safeDir);
    return safeDir;
  }
  fs.mkdirSync(defaultUserData, { recursive: true });
  return defaultUserData;
}

app.setName('Grafino Agro');
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      ensureSafeUserDataPath();
      registerPrintingIpc();
      registerBackupIpc();
      registerUpdaterIpc();
      const port = await findFreePort();
      await startBackend(port);
      await createWindow(port);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox('Grafino Agro: Startup Error', message);
      stopBackend();
      app.quit();
    }
  });

  app.on('before-quit', () => {
    app.isQuitting = true;
    stopBackend();
  });

  app.on('window-all-closed', () => {
    stopBackend();
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
