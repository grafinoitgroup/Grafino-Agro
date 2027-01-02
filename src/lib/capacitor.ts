import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

export function isNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isNativeAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

/**
 * Registers clean Android hardware back-button handling.
 * Returns an unsubscribe function safe to call on web/Electron as a no-op.
 */
export function registerAndroidBackButton(onBack: () => boolean): () => void {
  if (!isNativeAndroid()) return () => {};

  let disposed = false;
  let removeFn: (() => Promise<void>) | null = null;

  void CapApp.addListener('backButton', () => {
    const handled = onBack();
    if (!handled) {
      void CapApp.exitApp();
    }
  })
    .then((handle) => {
      if (disposed) {
        void handle.remove();
      } else {
        removeFn = () => handle.remove();
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    if (removeFn) void removeFn();
  };
}

/**
 * Saves and shares a text/JSON/HTML/CSV file cleanly on Android via Capacitor
 * Filesystem + Share, or triggers a standard browser download on desktop/web.
 */
export async function shareOrDownloadTextFile(
  fileName: string,
  content: string,
  mimeType = 'application/json',
  title = 'Share File'
): Promise<boolean> {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');

  if (isNativeAndroid()) {
    try {
      const writeRes = await Filesystem.writeFile({
        path: safeName,
        data: content,
        directory: Directory.Cache,
        encoding: Encoding.UTF8,
      });
      await Share.share({
        title,
        text: safeName,
        url: writeRes.uri,
        dialogTitle: title,
      });
      return true;
    } catch {
      return false;
    }
  }

  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    a.click();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Triggers native-friendly receipt/document print on Web/Android WebView.
 */
export function printCurrentWindowSafe(): void {
  if (typeof window !== 'undefined' && typeof window.print === 'function') {
    window.print();
  }
}
