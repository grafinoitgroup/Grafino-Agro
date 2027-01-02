import { contextBridge, ipcRenderer } from 'electron';

type PaperSize = '80mm' | '58mm' | 'A5' | 'A4';

contextBridge.exposeInMainWorld('grafinoDesktop', {
  isDesktop: true,
  platform: process.platform,
  listPrinters: () => ipcRenderer.invoke('printers:list'),
  printReceipt: (payload: {
    html: string;
    deviceName?: string;
    paperSize: PaperSize;
    silent: boolean;
  }) => ipcRenderer.invoke('receipt:print', payload),
  saveReceiptPdf: (payload: {
    html: string;
    defaultFileName: string;
    paperSize: PaperSize;
  }) => ipcRenderer.invoke('receipt:save-pdf', payload),
  getBackupConfig: () => ipcRenderer.invoke('backup:get-config'),
  setBackupConfig: (next: {
    oneDriveBackupDir?: string;
    autoSaveEnabled?: boolean;
    autoSaveIntervalMin?: number;
  }) => ipcRenderer.invoke('backup:set-config', next),
  pickBackupFolder: () => ipcRenderer.invoke('backup:pick-folder'),
  writeOneDriveBackup: (payload: { folderPath: string; jsonText: string; fileName?: string }) =>
    ipcRenderer.invoke('backup:write-onedrive', payload),
  writeAutoOneDriveBackup: (payload: { reason?: string; jsonText: string; fileName?: string }) =>
    ipcRenderer.invoke('backup:write-auto-snapshot', payload),
  listOneDriveBackups: (folderPath?: string) => ipcRenderer.invoke('backup:list-onedrive', folderPath),
  readOneDriveBackup: (payload: { folderPath?: string; fileName: string }) =>
    ipcRenderer.invoke('backup:read-onedrive', payload),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdateStatus: (
    cb: (payload: { state: string; version?: string; percent?: number; message?: string }) => void
  ) => {
    const listener = (
      _event: unknown,
      payload: { state: string; version?: string; percent?: number; message?: string }
    ) => cb(payload);
    ipcRenderer.on('updater:status', listener);
    return () => {
      ipcRenderer.removeListener('updater:status', listener);
    };
  },
});
