import type { DesktopPrinter, PaperSizeOption, ReceiptSettings } from '../types/domain.ts';

export const DEFAULT_PARTNER_LOGOS = [
  { name: 'ALTIGA' },
  { name: 'Arysta LifeScience' },
  { name: 'FMC shop' },
  { name: 'JAFFER GROUP' },
  { name: 'BAYER' },
];

export const DEFAULT_RECEIPT_SETTINGS: ReceiptSettings = {
  shopBoxTitle: 'KISAN SHOP',
  urduTitle: 'کسان شاپ',
  urduAddress: 'چمن بازار ہارون آباد',
  phonePrimary: '0300-5099088',
  phoneSecondary: '0306-6312233',
  showUrduLabels: true,
  printerName: '',
  paperSize: 'A5',
  autoPrint: false,
  partnerLogos: DEFAULT_PARTNER_LOGOS,
};

export function resolveReceiptSettings(input?: Partial<ReceiptSettings> | null): ReceiptSettings {
  return {
    shopBoxTitle: input?.shopBoxTitle?.trim() || DEFAULT_RECEIPT_SETTINGS.shopBoxTitle,
    urduTitle: input?.urduTitle?.trim() || DEFAULT_RECEIPT_SETTINGS.urduTitle,
    urduAddress: input?.urduAddress?.trim() || DEFAULT_RECEIPT_SETTINGS.urduAddress,
    phonePrimary: input?.phonePrimary?.trim() || DEFAULT_RECEIPT_SETTINGS.phonePrimary,
    phoneSecondary: input?.phoneSecondary?.trim() || DEFAULT_RECEIPT_SETTINGS.phoneSecondary,
    showUrduLabels: input?.showUrduLabels !== undefined ? Boolean(input.showUrduLabels) : true,
    printerName: input?.printerName || '',
    paperSize:
      input?.paperSize === '80mm' ||
      input?.paperSize === '58mm' ||
      input?.paperSize === 'A5' ||
      input?.paperSize === 'A4'
        ? input.paperSize
        : 'A5',
    autoPrint: Boolean(input?.autoPrint),
    partnerLogos:
      Array.isArray(input?.partnerLogos) && input.partnerLogos.length > 0
        ? input.partnerLogos
        : DEFAULT_PARTNER_LOGOS,
  };
}

interface GrafinoDesktopBridge {
  isDesktop: boolean;
  platform: string;
  listPrinters?: () => Promise<DesktopPrinter[]>;
  printReceipt?: (payload: {
    html: string;
    deviceName?: string;
    paperSize: PaperSizeOption;
    silent: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  saveReceiptPdf?: (payload: {
    html: string;
    defaultFileName: string;
    paperSize: PaperSizeOption;
  }) => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>;
  getBackupConfig?: () => Promise<{
    oneDriveBackupDir: string;
    autoSaveEnabled?: boolean;
    autoSaveIntervalMin?: number;
    lastBackupAt?: string;
    lastBackupFile?: string;
  }>;
  setBackupConfig?: (next: {
    oneDriveBackupDir?: string;
    autoSaveEnabled?: boolean;
    autoSaveIntervalMin?: number;
  }) => Promise<{
    oneDriveBackupDir: string;
    autoSaveEnabled?: boolean;
    autoSaveIntervalMin?: number;
  }>;
  pickBackupFolder?: () => Promise<{ ok: boolean; canceled?: boolean; folderPath?: string; backupsDir?: string; error?: string }>;
  writeOneDriveBackup?: (payload: { folderPath: string; jsonText: string; fileName?: string }) => Promise<{
    ok: boolean;
    fileName?: string;
    filePath?: string;
    backupsDir?: string;
    savedAt?: string;
    error?: string;
  }>;
  writeAutoOneDriveBackup?: (payload: { reason?: string; jsonText: string; fileName?: string }) => Promise<{
    ok: boolean;
    skipped?: boolean;
    fileName?: string;
    filePath?: string;
    backupsDir?: string;
    savedAt?: string;
    error?: string;
  }>;
  listOneDriveBackups?: (folderPath?: string) => Promise<{
    ok: boolean;
    backupsDir?: string;
    files: Array<{ name: string; sizeBytes: number; modifiedAt: string }>;
    error?: string;
  }>;
  readOneDriveBackup?: (payload: { folderPath?: string; fileName: string }) => Promise<{
    ok: boolean;
    fileName?: string;
    jsonText?: string;
    error?: string;
  }>;
  checkForUpdates?: () => Promise<{ ok: boolean; state?: string; message?: string; error?: string }>;
  downloadUpdate?: () => Promise<{ ok: boolean; error?: string }>;
  installUpdate?: () => Promise<{ ok: boolean; error?: string }>;
  onUpdateStatus?: (
    cb: (payload: { state: string; version?: string; percent?: number; message?: string }) => void
  ) => () => void;
}

declare global {
  interface Window {
    grafinoDesktop?: GrafinoDesktopBridge;
  }
}

export function isElectronDesktop(): boolean {
  return Boolean(typeof window !== 'undefined' && window.grafinoDesktop?.isDesktop);
}

export async function listDesktopPrinters(): Promise<DesktopPrinter[]> {
  if (window.grafinoDesktop?.listPrinters) {
    return window.grafinoDesktop.listPrinters();
  }
  return [];
}

function getPaperCss(paperSize: PaperSizeOption): { pageRule: string; bodyWidth: string; padding: string } {
  switch (paperSize) {
    case '58mm':
      return { pageRule: 'size: 58mm auto; margin: 2mm;', bodyWidth: '54mm', padding: '2mm' };
    case '80mm':
      return { pageRule: 'size: 80mm auto; margin: 3mm;', bodyWidth: '74mm', padding: '2.5mm' };
    case 'A4':
      return { pageRule: 'size: A4 portrait; margin: 8mm;', bodyWidth: '194mm', padding: '4mm' };
    case 'A5':
    default:
      return { pageRule: 'size: A5 portrait; margin: 6mm;', bodyWidth: '136mm', padding: '3mm' };
  }
}

/**
 * Collects locally bundled @font-face rules (including @fontsource/noto-nastaliq-urdu)
 * so offline Electron print/PDF windows render crisp Urdu without internet access.
 */
function collectLocalFontFaceCss(): string {
  const origin = window.location.origin;
  const rules: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const cssRules = sheet.cssRules;
      if (!cssRules) continue;
      for (const rule of Array.from(cssRules)) {
        if (rule.type === CSSRule.FONT_FACE_RULE) {
          const text = rule.cssText.replace(/url\((['"]?)\/(?!\/)/g, `url($1${origin}/`);
          rules.push(text);
        }
      }
    } catch {
      // Cross-origin stylesheet skipped intentionally
    }
  }
  return rules.join('\n');
}

export function buildReceiptStandaloneHtml(
  receiptInnerHtml: string,
  paperSize: PaperSizeOption,
  title = 'Kisan Shop Receipt'
): string {
  const { pageRule, bodyWidth, padding } = getPaperCss(paperSize);
  const localFonts = collectLocalFontFaceCss();
  const origin = window.location.origin;

  return `<!doctype html>
<html lang="ur" dir="rtl">
<head>
<meta charset="utf-8" />
<base href="${origin}/" />
<title>${title.replace(/[<>&]/g, '')}</title>
<style>
${localFonts}
* { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
@page { ${pageRule} }
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #000000;
  font-family: "Plus Jakarta Sans", Arial, sans-serif;
}
.receipt-sheet-host {
  width: ${bodyWidth};
  margin: 0 auto;
  padding: ${padding};
  background: #ffffff;
}
.kisan-urdu {
  font-family: "Noto Nastaliq Urdu", serif;
  line-height: 1.95;
  direction: rtl;
}
.kisan-title-urdu {
  font-family: "Noto Sans Arabic", "Noto Naskh Arabic", sans-serif;
  font-weight: 900;
  line-height: 1.05;
  direction: rtl;
}
.kisan-label-urdu {
  font-family: "Noto Nastaliq Urdu", serif;
  font-weight: 700;
  line-height: 1.95;
  direction: rtl;
}
.tabular-nums { font-variant-numeric: tabular-nums; }
.grafino-brand-strip { page-break-inside: avoid; break-inside: avoid; overflow: visible; }
</style>
</head>
<body>
  <div class="receipt-sheet-host">${receiptInnerHtml}</div>
</body>
</html>`;
}

function printViaHiddenIframe(html: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.setAttribute('aria-hidden', 'true');
    document.body.appendChild(iframe);

    const cleanup = () => {
      setTimeout(() => {
        iframe.remove();
      }, 1500);
    };

    iframe.onload = async () => {
      try {
        const win = iframe.contentWindow;
        if (!win) {
          cleanup();
          resolve({ ok: false, error: 'Print frame failed to initialize.' });
          return;
        }
        try {
          await win.document.fonts.ready;
        } catch {
          // proceed even if fonts.ready unavailable
        }
        win.focus();
        win.print();
        cleanup();
        resolve({ ok: true });
      } catch (err) {
        cleanup();
        resolve({ ok: false, error: err instanceof Error ? err.message : 'Print failed.' });
      }
    };

    iframe.srcdoc = html;
  });
}

export async function printKisanReceipt(params: {
  receiptHtml: string;
  paperSize: PaperSizeOption;
  deviceName?: string;
  silent?: boolean;
  title?: string;
}): Promise<{ ok: boolean; mode: 'electron' | 'browser'; error?: string }> {
  const fullHtml = buildReceiptStandaloneHtml(params.receiptHtml, params.paperSize, params.title);

  if (window.grafinoDesktop?.printReceipt) {
    const res = await window.grafinoDesktop.printReceipt({
      html: fullHtml,
      deviceName: params.deviceName || undefined,
      paperSize: params.paperSize,
      silent: Boolean(params.silent),
    });
    return { ...res, mode: 'electron' };
  }

  const res = await printViaHiddenIframe(fullHtml);
  return { ...res, mode: 'browser' };
}

export async function saveKisanReceiptPdf(params: {
  receiptHtml: string;
  paperSize: PaperSizeOption;
  defaultFileName: string;
  title?: string;
}): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; mode: 'electron' | 'browser'; error?: string }> {
  const fullHtml = buildReceiptStandaloneHtml(params.receiptHtml, params.paperSize, params.title);

  if (window.grafinoDesktop?.saveReceiptPdf) {
    const res = await window.grafinoDesktop.saveReceiptPdf({
      html: fullHtml,
      defaultFileName: params.defaultFileName,
      paperSize: params.paperSize,
    });
    return { ...res, mode: 'electron' };
  }

  // Browser fallback: opens print frame so user can select "Save as PDF"
  const res = await printViaHiddenIframe(fullHtml);
  return { ...res, mode: 'browser' };
}
