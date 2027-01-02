import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Grafino Agro Capacitor Configuration
 * - Hardware back button handled in src/lib/capacitor.ts (registerAndroidBackButton)
 *   and wired inside src/App.tsx.
 * - Safe-area insets handled via viewport-fit=cover (index.html) and
 *   env(safe-area-inset-*) utilities (src/index.css).
 * - First-time Android project setup (commit android/ to git once generated):
 *     npm run cap:add:android && npm run cap:sync
 */
const config: CapacitorConfig = {
  appId: 'com.grafinoit.agro',
  appName: 'Grafino Agro',
  webDir: 'dist',
  backgroundColor: '#f1f5f9',
  server: {
    androidScheme: 'https',
  },
  android: {
    backgroundColor: '#f1f5f9',
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
};

export default config;
