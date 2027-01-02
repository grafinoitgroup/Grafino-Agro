export const APP_VERSION = '1.0.0';
const UPDATE_MANIFEST_KEY = 'grafino_update_manifest_url';

export interface AppUpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error';
  platform: 'electron' | 'android' | 'web';
  currentVersion: string;
  latestVersion?: string;
  percent?: number;
  downloadUrl?: string;
  notes?: string;
  message?: string;
}

export interface ReleaseManifestJson {
  version: string;
  apkUrl?: string;
  url?: string;
  releaseNotes?: string;
  notes?: string;
}

function readEnvManifestUrl(): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const val = env?.VITE_UPDATE_MANIFEST_URL;
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

export function getSavedUpdateManifestUrl(): string {
  try {
    const saved = window.localStorage.getItem(UPDATE_MANIFEST_KEY);
    if (saved && saved.trim()) return saved.trim();
  } catch {
    // ignore
  }
  return readEnvManifestUrl();
}

export function saveUpdateManifestUrl(url: string): void {
  const trimmed = url.trim();
  try {
    if (!trimmed) {
      window.localStorage.removeItem(UPDATE_MANIFEST_KEY);
    } else {
      window.localStorage.setItem(UPDATE_MANIFEST_KEY, trimmed);
    }
  } catch {
    // ignore
  }
}

export function isSafeHttpsUrl(raw: string): boolean {
  if (!raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function isElectronUpdaterAvailable(): boolean {
  return Boolean(typeof window !== 'undefined' && window.grafinoDesktop?.checkForUpdates);
}

/**
 * Checks for app updates without ever blocking POS/Khata:
 *  - On packaged Electron builds: delegates to `electron-updater` via IPC.
 *  - On Android APK / Web: checks an optional HTTPS release JSON manifest.
 */
export async function checkForAppUpdate(manifestUrlOverride?: string): Promise<AppUpdateStatus> {
  if (isElectronUpdaterAvailable() && window.grafinoDesktop?.checkForUpdates) {
    const res = await window.grafinoDesktop.checkForUpdates();
    if (!res.ok) {
      return {
        state: res.state === 'disabled' ? 'up-to-date' : 'error',
        platform: 'electron',
        currentVersion: APP_VERSION,
        message: res.message || res.error || 'Update check unavailable.',
      };
    }
    return {
      state: (res.state as AppUpdateStatus['state']) || 'up-to-date',
      platform: 'electron',
      currentVersion: APP_VERSION,
      message: res.message || 'Checked for updates.',
    };
  }

  const manifestUrl = (manifestUrlOverride ?? getSavedUpdateManifestUrl()).trim();
  const platform: 'android' | 'web' =
    typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent) ? 'android' : 'web';

  if (!manifestUrl) {
    return {
      state: 'idle',
      platform,
      currentVersion: APP_VERSION,
      message: 'No update feed URL configured (optional). App continues running normally.',
    };
  }

  if (!isSafeHttpsUrl(manifestUrl)) {
    return {
      state: 'error',
      platform,
      currentVersion: APP_VERSION,
      message: 'Update feed URL must use https://.',
    };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      state: 'idle',
      platform,
      currentVersion: APP_VERSION,
      message: 'Offline — update check skipped.',
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = setTimeout(() => controller?.abort(), 7000);
  try {
    const res = await fetch(manifestUrl, {
      method: 'GET',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      return {
        state: 'error',
        platform,
        currentVersion: APP_VERSION,
        message: `Update check failed (HTTP ${res.status}).`,
      };
    }
    const data = (await res.json()) as ReleaseManifestJson;
    if (!data || typeof data.version !== 'string' || !data.version.trim()) {
      return {
        state: 'error',
        platform,
        currentVersion: APP_VERSION,
        message: 'Invalid release manifest JSON (missing "version").',
      };
    }
    const latestVersion = data.version.trim().replace(/^v/i, '');
    const rawDownloadUrl = (data.apkUrl || data.url || '').trim();
    const downloadUrl = isSafeHttpsUrl(rawDownloadUrl) ? rawDownloadUrl : undefined;

    if (compareSemver(latestVersion, APP_VERSION) > 0) {
      return {
        state: 'available',
        platform,
        currentVersion: APP_VERSION,
        latestVersion,
        downloadUrl,
        notes: data.releaseNotes || data.notes,
        message: `Version ${latestVersion} is available.`,
      };
    }
    return {
      state: 'up-to-date',
      platform,
      currentVersion: APP_VERSION,
      latestVersion,
      message: `You are on the latest version (${APP_VERSION}).`,
    };
  } catch (err) {
    return {
      state: 'error',
      platform,
      currentVersion: APP_VERSION,
      message:
        err instanceof Error && err.name === 'AbortError'
          ? 'Update check timed out (non-blocking).'
          : 'Could not reach update feed URL (non-blocking).',
    };
  } finally {
    clearTimeout(timer);
  }
}
