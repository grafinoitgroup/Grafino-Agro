import React from 'react';
import { GRAFINO_AGRO_BRAND, GrafinoAgroMark } from '../lib/branding.tsx';
import { fmt } from '../lib/format.ts';
import { resolveReceiptSettings } from '../lib/receiptPrint.ts';
import type { PaperSizeOption, ReceiptData, ReceiptPartnerLogo, ReceiptSettings } from '../types/domain.ts';

interface KisanShopReceiptProps {
  receipt: ReceiptData;
  settings?: Partial<ReceiptSettings> | null;
  paperSize?: PaperSizeOption;
  shopLogoDataUrl?: string;
  receiptFooter?: string;
  showPaymentSummary?: boolean;
}

function PartnerLogoMark({ logo, compact }: { logo: ReceiptPartnerLogo; compact: boolean }) {
  if (logo.dataUrl) {
    return (
      <img
        src={logo.dataUrl}
        alt={logo.name}
        referrerPolicy="no-referrer"
        style={{
          height: compact ? '22px' : '40px',
          maxWidth: compact ? '44px' : '84px',
          objectFit: 'contain',
          display: 'block',
          filter: 'grayscale(100%) contrast(160%)',
        }}
      />
    );
  }

  const key = logo.name.toLowerCase();

  // 1. ALTIGA: two curved dark leaves over bold wordmark
  if (key.includes('altiga')) {
    return (
      <svg
        width={compact ? 42 : 76}
        height={compact ? 26 : 48}
        viewBox="0 0 110 72"
        aria-label="ALTIGA"
        style={{ display: 'block', overflow: 'visible' }}
      >
        {/* Left smaller curved leaf */}
        <path
          d="M42 46 C26 42 15 32 14 20 C27 22 39 29 44 43 Z"
          fill="#000000"
        />
        {/* Inner leaf vein accent */}
        <path
          d="M21 25 C29 30 35 35 41 42"
          stroke="#ffffff"
          strokeWidth="1.4"
          fill="none"
        />
        {/* Right larger sweeping leaf */}
        <path
          d="M44 46 C44 26 57 10 86 5 C84 26 70 43 46 46 Z"
          fill="#000000"
        />
        <path
          d="M78 12 C67 22 57 32 48 43"
          stroke="#ffffff"
          strokeWidth="1.5"
          fill="none"
        />
        {/* Stem swoosh */}
        <path
          d="M41 46 Q45 50 48 45"
          stroke="#000000"
          strokeWidth="2.5"
          fill="none"
        />
        <text
          x="55"
          y="65"
          textAnchor="middle"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="900"
          fontSize="18"
          letterSpacing="1.8"
          fill="#000000"
        >
          ALTIGA
        </text>
      </svg>
    );
  }

  // 2. Arysta LifeScience: circular wave emblem over serif Arysta + LifeScience
  if (key.includes('arysta')) {
    return (
      <svg
        width={compact ? 46 : 82}
        height={compact ? 26 : 48}
        viewBox="0 0 118 72"
        aria-label="Arysta LifeScience"
        style={{ display: 'block', overflow: 'visible' }}
      >
        <g transform="translate(59, 19)">
          <circle cx="0" cy="0" r="15.5" fill="none" stroke="#000000" strokeWidth="1.6" />
          <path d="M-14 -3 Q-6 -9 1 -4 T14 -6" fill="none" stroke="#000000" strokeWidth="2.8" />
          <path d="M-15 2 Q-6 -4 2 1 T15 -1" fill="#000000" stroke="none" opacity="0.95" />
          <path d="M-14 6 Q-4 0 3 5 T14 4 L12 10 Q0 16 -12 10 Z" fill="#000000" />
          <path d="M-11 -9 Q-2 -14 10 -10" fill="none" stroke="#000000" strokeWidth="2.2" />
        </g>
        <text
          x="59"
          y="54"
          textAnchor="middle"
          fontFamily="Georgia, Times New Roman, serif"
          fontWeight="700"
          fontSize="24"
          letterSpacing="-0.3"
          fill="#000000"
        >
          Arysta
        </text>
        <text
          x="74"
          y="65"
          textAnchor="middle"
          fontFamily="Georgia, Times New Roman, serif"
          fontWeight="600"
          fontSize="9.5"
          letterSpacing="0.4"
          fill="#000000"
        >
          LifeScience
        </text>
      </svg>
    );
  }

  // 3. FMC shop: heavy FMC with left cross/plus bar + italic shop with swoosh underline
  if (key.includes('fmc')) {
    return (
      <svg
        width={compact ? 44 : 80}
        height={compact ? 26 : 48}
        viewBox="0 0 116 72"
        aria-label="FMC shop"
        style={{ display: 'block', overflow: 'visible' }}
      >
        {/* Left cross bar attached to F */}
        <rect x="6" y="21" width="14" height="6" rx="1" fill="#000000" />
        <text
          x="15"
          y="37"
          fontFamily="Arial Black, Arial, sans-serif"
          fontWeight="900"
          fontSize="31"
          letterSpacing="-1.2"
          fill="#000000"
        >
          FMC
        </text>
        <text
          x="69"
          y="57"
          textAnchor="middle"
          fontFamily="Georgia, Times New Roman, serif"
          fontStyle="italic"
          fontWeight="700"
          fontSize="22"
          fill="#000000"
        >
          shop
        </text>
        <path
          d="M78 63 Q93 58 103 60"
          stroke="#000000"
          strokeWidth="2.4"
          strokeLinecap="round"
          fill="none"
        />
      </svg>
    );
  }

  // 4. JAFFER GROUP: tilted oval ring containing stylized 1/J mark + JAFFER GROUP below
  if (key.includes('jaffer')) {
    return (
      <svg
        width={compact ? 48 : 88}
        height={compact ? 26 : 48}
        viewBox="0 0 126 72"
        aria-label="JAFFER GROUP"
        style={{ display: 'block', overflow: 'visible' }}
      >
        <g transform="translate(63, 27) rotate(-14)">
          <ellipse cx="0" cy="0" rx="40" ry="20" fill="none" stroke="#000000" strokeWidth="2.1" />
          {/* Inner curved crescent highlight on bottom-right */}
          <path d="M-24 12 Q4 19 30 6" fill="none" stroke="#000000" strokeWidth="4.2" />
          {/* Stylized bold 1 / J geometric mark */}
          <path d="M-20 4 L-6 -7 L-6 1 L-11 2 L-20 4 Z" fill="#000000" />
          <path d="M-2 -12 L9 -12 L9 12 L-1 12 L-1 -5 L-7 -1 L-7 -8 Z" fill="#000000" />
        </g>
        <text
          x="63"
          y="65"
          textAnchor="middle"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="700"
          fontSize="11.5"
          letterSpacing="0.8"
          fill="#000000"
        >
          JAFFER GROUP
        </text>
      </svg>
    );
  }

  // 5. BAYER: classic oval ring with vertical + horizontal cross wordmark
  if (key.includes('bayer')) {
    return (
      <svg
        width={compact ? 46 : 82}
        height={compact ? 26 : 48}
        viewBox="0 0 118 72"
        aria-label="BAYER"
        style={{ display: 'block', overflow: 'visible' }}
      >
        <ellipse cx="59" cy="36" rx="48" ry="31" fill="none" stroke="#000000" strokeWidth="4.2" />
        {/* Horizontal BAYER */}
        <text
          x="59"
          y="40.5"
          textAnchor="middle"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="800"
          fontSize="14.5"
          letterSpacing="2.8"
          fill="#000000"
        >
          BAYER
        </text>
        {/* Vertical BAYER letters aligned through the middle A */}
        <text x="59" y="18" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="11.5" fill="#000000">B</text>
        <text x="59" y="28.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="11.5" fill="#000000">A</text>
        <text x="59" y="51.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="11.5" fill="#000000">E</text>
        <text x="59" y="61.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="11.5" fill="#000000">R</text>
      </svg>
    );
  }

  // Custom partner name fallback
  return (
    <div style={{ direction: 'ltr', textAlign: 'center' }}>
      <span
        style={{
          fontWeight: 900,
          fontSize: compact ? '8px' : '12px',
          letterSpacing: '0.06em',
          color: '#000000',
        }}
      >
        {logo.name}
      </span>
    </div>
  );
}

/**
 * Double-border black rounded pill badge matching the original Kisan Shop bill table header.
 */
function HeaderPillBadge({
  label,
  showUrdu,
  is58,
  isThermal,
}: {
  label: string;
  showUrdu: boolean;
  is58: boolean;
  isThermal: boolean;
}) {
  return (
    <div
      style={{
        border: '1.5px solid #000000',
        borderRadius: isThermal ? '5px' : '8px',
        padding: isThermal ? '1.5px' : '2px',
        backgroundColor: '#ffffff',
      }}
    >
      <div
        dir={showUrdu ? 'rtl' : 'ltr'}
        className={showUrdu ? 'kisan-label-urdu' : ''}
        style={{
          backgroundColor: '#000000',
          color: '#ffffff',
          borderRadius: isThermal ? '3px' : '5px',
          padding: is58 ? '3px 2px 4px' : isThermal ? '4px 4px 5px' : '3px 6px 5px',
          fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
          fontWeight: 700,
          fontSize: is58 ? '8px' : isThermal ? '9.5px' : '13px',
          lineHeight: showUrdu ? 1.85 : 1.25,
          textAlign: 'center',
          whiteSpace: 'nowrap',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: is58 ? '22px' : isThermal ? '26px' : '34px',
        }}
      >
        {label}
      </div>
    </div>
  );
}

/**
 * Pixel-faithful clone of the printed Kisan Shop Urdu bill pad.
 * Uses pure inline layout styles so preview, Electron silent print, and printToPDF match 1:1.
 */
export const KisanShopReceipt = React.forwardRef<HTMLDivElement, KisanShopReceiptProps>(
  function KisanShopReceipt(
    { receipt, settings, paperSize, shopLogoDataUrl, receiptFooter, showPaymentSummary = false },
    ref
  ) {
    const cfg = resolveReceiptSettings(settings);
    const activePaper: PaperSizeOption = paperSize || cfg.paperSize;
    const isThermal = activePaper === '80mm' || activePaper === '58mm';
    const is58 = activePaper === '58mm';
    const showUrdu = cfg.showUrduLabels;

    const lblInvoice = showUrdu ? 'نمبر' : 'No.';
    const lblDate = showUrdu ? 'تاریخ' : 'Date';
    const lblParty = showUrdu ? 'بنام' : 'Customer';
    const lblShop = showUrdu ? 'دکان:' : 'Ph:';
    const lblQty = showUrdu ? 'تعداد' : 'Qty';
    const lblDesc = showUrdu ? 'تفصیل' : 'Description';
    const lblRate = showUrdu ? 'نرخ' : 'Rate';
    const lblAmt = showUrdu ? 'روپے' : 'Amount';
    const lblTotal = showUrdu ? 'میزان' : 'Total';
    const lblSig = showUrdu ? 'دستخط' : 'Signature';

    const containerWidth = is58 ? '54mm' : isThermal ? '74mm' : '100%';
    const padX = is58 ? '3px' : isThermal ? '5px' : '10px';
    const padY = is58 ? '4px' : isThermal ? '6px' : '10px';

    // Keep authentic tall blank bill-pad body area on A5/A4 sheets
    const minBodyHeight = is58 ? '90px' : isThermal ? '110px' : activePaper === 'A4' ? '440px' : '315px';

    // Column proportions (RTL right-to-left: تعداد, تفصیل, نرخ, روپے)
    const colQtyW = isThermal ? '15%' : '12%';
    const colDescW = isThermal ? '45%' : '52%';
    const colRateW = isThermal ? '19%' : '16%';
    const colAmtW = isThermal ? '21%' : '20%';

    return (
      <div
        ref={ref}
        dir="rtl"
        style={{
          width: containerWidth,
          margin: '0 auto',
          backgroundColor: '#ffffff',
          color: '#000000',
          padding: `${padY} ${padX}`,
          fontFamily: '"Plus Jakarta Sans", Arial, sans-serif',
          boxSizing: 'border-box',
        }}
      >
        {/* TOP HEADER (no outer border, no thick divider line below) */}
        <div
          style={{
            display: 'flex',
            flexDirection: is58 ? 'column' : 'row',
            alignItems: is58 ? 'stretch' : 'flex-start',
            justifyContent: 'space-between',
            gap: isThermal ? '6px' : '12px',
          }}
        >
          {/* RIGHT SIDE (first in RTL): Heavy Solid Black Urdu Title + Rounded Address Box */}
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: is58 ? 'center' : 'center',
              justifyContent: 'flex-start',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                width: '100%',
              }}
            >
              {shopLogoDataUrl && !is58 && (
                <img
                  src={shopLogoDataUrl}
                  alt="Shop logo"
                  style={{
                    width: isThermal ? '22px' : '34px',
                    height: isThermal ? '22px' : '34px',
                    objectFit: 'contain',
                  }}
                />
              )}
              <div
                className="kisan-title-urdu"
                style={{
                  fontFamily: '"Noto Sans Arabic", "Noto Naskh Arabic", sans-serif',
                  fontSize: is58 ? '26px' : isThermal ? '30px' : activePaper === 'A4' ? '58px' : '46px',
                  fontWeight: 900,
                  lineHeight: 1.08,
                  letterSpacing: '-0.02em',
                  color: '#000000',
                  textAlign: 'center',
                  WebkitTextStroke: isThermal ? '0.4px #000000' : '0.8px #000000',
                }}
              >
                {cfg.urduTitle}
              </div>
            </div>

            <div
              dir="rtl"
              className="kisan-label-urdu"
              style={{
                display: 'inline-block',
                marginTop: isThermal ? '3px' : '5px',
                border: '1.5px solid #000000',
                borderRadius: '6px',
                padding: isThermal ? '2px 9px 4px' : '3px 15px 5px',
                fontFamily: '"Noto Nastaliq Urdu", serif',
                fontSize: is58 ? '8.5px' : isThermal ? '10px' : activePaper === 'A4' ? '15.5px' : '13px',
                fontWeight: 700,
                lineHeight: 1.9,
                color: '#000000',
                textAlign: 'center',
              }}
            >
              {cfg.urduAddress}
            </div>
          </div>

          {/* LEFT SIDE (second in RTL): Slanted Black KISAN SHOP Banner + Stacked Bold Phones */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: is58 ? 'center' : 'flex-end',
              minWidth: is58 ? '100%' : isThermal ? '122px' : activePaper === 'A4' ? '265px' : '212px',
              direction: 'ltr',
            }}
          >
            <div
              style={{
                backgroundColor: '#000000',
                color: '#ffffff',
                padding: is58 ? '4px 10px' : isThermal ? '4px 14px 4px 10px' : activePaper === 'A4' ? '7px 34px 7px 18px' : '5px 26px 5px 14px',
                fontFamily: 'Arial, Helvetica, sans-serif',
                fontWeight: 800,
                fontSize: is58 ? '12px' : isThermal ? '13.5px' : activePaper === 'A4' ? '26px' : '21px',
                letterSpacing: '0.03em',
                lineHeight: 1.1,
                textAlign: 'center',
                width: is58 ? '100%' : '100%',
                clipPath: is58 ? 'none' : 'polygon(0 0, 100% 0, 91% 100%, 0 100%)',
                whiteSpace: 'nowrap',
              }}
            >
              {cfg.shopBoxTitle}
            </div>

            <div
              style={{
                marginTop: isThermal ? '3px' : '4px',
                width: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: is58 ? 'center' : 'flex-start',
                gap: '1px',
                paddingLeft: is58 ? '0' : '2px',
              }}
            >
              <div
                className="tabular-nums"
                style={{
                  fontFamily: 'Arial, Helvetica, sans-serif',
                  fontWeight: 800,
                  fontSize: is58 ? '10.5px' : isThermal ? '12px' : activePaper === 'A4' ? '21px' : '17.5px',
                  lineHeight: 1.15,
                  color: '#000000',
                  letterSpacing: '0.01em',
                }}
              >
                {cfg.phonePrimary}
              </div>

              {cfg.phoneSecondary && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: isThermal ? '4px' : '6px',
                  }}
                >
                  <span
                    className="tabular-nums"
                    style={{
                      fontFamily: 'Arial, Helvetica, sans-serif',
                      fontWeight: 800,
                      fontSize: is58 ? '10.5px' : isThermal ? '12px' : activePaper === 'A4' ? '21px' : '17.5px',
                      lineHeight: 1.15,
                      color: '#000000',
                      letterSpacing: '0.01em',
                    }}
                  >
                    {cfg.phoneSecondary}
                  </span>
                  <span
                    dir={showUrdu ? 'rtl' : 'ltr'}
                    className={showUrdu ? 'kisan-label-urdu' : ''}
                    style={{
                      fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
                      fontSize: is58 ? '8.5px' : isThermal ? '9.5px' : activePaper === 'A4' ? '13.5px' : '11.5px',
                      fontWeight: 700,
                      lineHeight: showUrdu ? 1.85 : 1.2,
                      color: '#000000',
                    }}
                  >
                    {lblShop}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* BILL META ROWS (RTL, crisp underlines, no extra divider above) */}
        <div
          style={{
            marginTop: isThermal ? '7px' : '12px',
            display: 'flex',
            flexDirection: 'column',
            gap: isThermal ? '6px' : '10px',
            fontSize: is58 ? '9.5px' : isThermal ? '10.5px' : activePaper === 'A4' ? '16px' : '13.5px',
          }}
        >
          {/* Row 1: Right = نمبر, Left = تاریخ */}
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: isThermal ? '8px' : '18px' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flex: '1.15' }}>
              <span
                dir={showUrdu ? 'rtl' : 'ltr'}
                className={showUrdu ? 'kisan-label-urdu' : ''}
                style={{
                  fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
                  fontWeight: 700,
                  fontSize: is58 ? '9px' : isThermal ? '10px' : activePaper === 'A4' ? '15.5px' : '13px',
                  lineHeight: showUrdu ? 1.9 : 1.25,
                  whiteSpace: 'nowrap',
                }}
              >
                {lblInvoice}
              </span>
              <span
                className="tabular-nums"
                style={{
                  flex: 1,
                  borderBottom: '1.25px solid #000000',
                  paddingBottom: '1px',
                  paddingInline: '4px',
                  fontWeight: 700,
                  direction: 'ltr',
                  textAlign: 'center',
                  minHeight: '14px',
                }}
              >
                {receipt.voucherNo}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flex: '1' }}>
              <span
                dir={showUrdu ? 'rtl' : 'ltr'}
                className={showUrdu ? 'kisan-label-urdu' : ''}
                style={{
                  fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
                  fontWeight: 700,
                  fontSize: is58 ? '9px' : isThermal ? '10px' : activePaper === 'A4' ? '15.5px' : '13px',
                  lineHeight: showUrdu ? 1.9 : 1.25,
                  whiteSpace: 'nowrap',
                }}
              >
                {lblDate}
              </span>
              <span
                className="tabular-nums"
                style={{
                  flex: 1,
                  borderBottom: '1.25px solid #000000',
                  paddingBottom: '1px',
                  paddingInline: '4px',
                  fontWeight: 700,
                  direction: 'ltr',
                  textAlign: 'center',
                  minHeight: '14px',
                }}
              >
                {receipt.date}
              </span>
            </div>
          </div>

          {/* Row 2: Full-width بنام */}
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px' }}>
            <span
              dir={showUrdu ? 'rtl' : 'ltr'}
              className={showUrdu ? 'kisan-label-urdu' : ''}
              style={{
                fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
                fontWeight: 700,
                fontSize: is58 ? '9px' : isThermal ? '10px' : activePaper === 'A4' ? '15.5px' : '13px',
                lineHeight: showUrdu ? 1.9 : 1.25,
                whiteSpace: 'nowrap',
              }}
            >
              {lblParty}
            </span>
            <span
              dir="auto"
              style={{
                flex: 1,
                borderBottom: '1.25px solid #000000',
                paddingBottom: '2px',
                paddingInline: '6px',
                fontFamily: '"Plus Jakarta Sans", "Noto Nastaliq Urdu", serif',
                lineHeight: 1.75,
                fontWeight: 700,
                textAlign: 'right',
                minHeight: '14px',
              }}
            >
              {receipt.customerName}
              {receipt.customerPhone ? ` (${receipt.customerPhone})` : ''}
            </span>
          </div>
        </div>

        {/* ITEMS TABLE: Double-border black rounded pill headers, double rule below, vertical dividers ONLY */}
        <div style={{ marginTop: isThermal ? '7px' : '10px' }}>
          {/* Header Badges Row */}
          <div
            style={{
              display: 'flex',
              width: '100%',
              gap: isThermal ? '2px' : '3px',
              paddingBottom: isThermal ? '3px' : '4px',
            }}
          >
            <div style={{ width: colQtyW }}>
              <HeaderPillBadge label={lblQty} showUrdu={showUrdu} is58={is58} isThermal={isThermal} />
            </div>
            <div style={{ width: colDescW }}>
              <HeaderPillBadge label={lblDesc} showUrdu={showUrdu} is58={is58} isThermal={isThermal} />
            </div>
            <div style={{ width: colRateW }}>
              <HeaderPillBadge label={lblRate} showUrdu={showUrdu} is58={is58} isThermal={isThermal} />
            </div>
            <div style={{ width: colAmtW }}>
              <HeaderPillBadge label={lblAmt} showUrdu={showUrdu} is58={is58} isThermal={isThermal} />
            </div>
          </div>

          {/* Double horizontal black rule directly underneath the header */}
          <div style={{ borderTop: '1.5px solid #000000', marginBottom: '2.5px' }} />
          <div style={{ borderTop: '1.5px solid #000000' }} />

          {/* Body Area: NO horizontal row lines, only 3 continuous vertical 1.5px black divider lines */}
          <div
            style={{
              display: 'flex',
              width: '100%',
              minHeight: minBodyHeight,
              fontSize: is58 ? '8.5px' : isThermal ? '9.5px' : activePaper === 'A4' ? '14px' : '12.5px',
            }}
          >
            {/* Column 1 (Right): تعداد */}
            <div
              style={{
                width: colQtyW,
                borderLeft: '1.5px solid #000000',
                padding: isThermal ? '4px 2px' : '6px 4px',
                display: 'flex',
                flexDirection: 'column',
                gap: isThermal ? '6px' : '9px',
              }}
            >
              {receipt.items.map((item, idx) => (
                <div
                  key={`qty-${idx}`}
                  className="tabular-nums"
                  style={{
                    direction: 'ltr',
                    textAlign: 'center',
                    fontWeight: 700,
                    lineHeight: 1.35,
                    minHeight: item.batchNo || item.discPct ? (isThermal ? '22px' : '30px') : 'auto',
                  }}
                >
                  {item.qty}
                  {item.unitLabel ? ` ${item.unitLabel}` : ' pcs'}
                </div>
              ))}
            </div>

            {/* Column 2: تفصیل */}
            <div
              style={{
                width: colDescW,
                borderLeft: '1.5px solid #000000',
                padding: isThermal ? '4px 4px' : '6px 8px',
                display: 'flex',
                flexDirection: 'column',
                gap: isThermal ? '6px' : '9px',
              }}
            >
              {receipt.items.map((item, idx) => (
                <div
                  key={`desc-${idx}`}
                  style={{
                    direction: 'ltr',
                    textAlign: 'left',
                    lineHeight: 1.35,
                    minHeight: item.batchNo || item.discPct ? (isThermal ? '22px' : '30px') : 'auto',
                  }}
                >
                  <div style={{ fontWeight: 700, color: '#000000', wordBreak: 'break-word' }}>{item.name}</div>
                  {(item.batchNo || item.discPct) ? (
                    <div
                      className="tabular-nums"
                      style={{
                        fontSize: is58 ? '6.5px' : '0.8em',
                        color: '#262626',
                        lineHeight: 1.2,
                      }}
                    >
                      {item.batchNo ? `B:${item.batchNo}` : ''}
                      {item.batchNo && item.discPct ? ' · ' : ''}
                      {item.discPct ? `Disc ${item.discPct}%` : ''}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>

            {/* Column 3: نرخ */}
            <div
              style={{
                width: colRateW,
                borderLeft: '1.5px solid #000000',
                padding: isThermal ? '4px 2px' : '6px 5px',
                display: 'flex',
                flexDirection: 'column',
                gap: isThermal ? '6px' : '9px',
              }}
            >
              {receipt.items.map((item, idx) => (
                <div
                  key={`rate-${idx}`}
                  className="tabular-nums"
                  style={{
                    direction: 'ltr',
                    textAlign: 'center',
                    fontWeight: 600,
                    lineHeight: 1.35,
                    minHeight: item.batchNo || item.discPct ? (isThermal ? '22px' : '30px') : 'auto',
                  }}
                >
                  {fmt(item.rate)}
                </div>
              ))}
            </div>

            {/* Column 4 (Left): روپے */}
            <div
              style={{
                width: colAmtW,
                padding: isThermal ? '4px 2px' : '6px 5px',
                display: 'flex',
                flexDirection: 'column',
                gap: isThermal ? '6px' : '9px',
              }}
            >
              {receipt.items.map((item, idx) => (
                <div
                  key={`amt-${idx}`}
                  className="tabular-nums"
                  style={{
                    direction: 'ltr',
                    textAlign: 'center',
                    fontWeight: 700,
                    lineHeight: 1.35,
                    minHeight: item.batchNo || item.discPct ? (isThermal ? '22px' : '30px') : 'auto',
                  }}
                >
                  {fmt(item.amount)}
                </div>
              ))}
            </div>
          </div>

          {/* FOOTER BAND: Top & bottom 1.5px horizontal black rules; میزان under نرخ, bold total under روپے, دستخط bottom-right */}
          <div
            style={{
              display: 'flex',
              alignItems: 'stretch',
              width: '100%',
              borderTop: '1.5px solid #000000',
              borderBottom: '1.5px solid #000000',
              minHeight: is58 ? '28px' : isThermal ? '34px' : activePaper === 'A4' ? '52px' : '42px',
            }}
          >
            {/* Bottom-right spanning تعداد + تفصیل: دستخط with horizontal signature underline */}
            <div
              style={{
                width: `calc(${colQtyW} + ${colDescW})`,
                borderLeft: '1.5px solid #000000',
                display: 'flex',
                alignItems: 'flex-end',
                gap: isThermal ? '4px' : '8px',
                padding: isThermal ? '4px 4px 6px 10px' : '6px 6px 9px 18px',
              }}
            >
              <span
                dir={showUrdu ? 'rtl' : 'ltr'}
                className={showUrdu ? 'kisan-label-urdu' : ''}
                style={{
                  fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
                  fontSize: is58 ? '9px' : isThermal ? '10px' : activePaper === 'A4' ? '15.5px' : '13px',
                  fontWeight: 700,
                  lineHeight: showUrdu ? 1.85 : 1.2,
                  whiteSpace: 'nowrap',
                }}
              >
                {lblSig}
              </span>
              <span
                style={{
                  flex: 1,
                  borderBottom: '1.25px solid #000000',
                  height: '4px',
                  marginBottom: '6px',
                }}
              />
            </div>

            {/* Under نرخ: میزان centered between vertical divider lines */}
            <div
              dir={showUrdu ? 'rtl' : 'ltr'}
              className={showUrdu ? 'kisan-label-urdu' : ''}
              style={{
                width: colRateW,
                borderLeft: '1.5px solid #000000',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontFamily: showUrdu ? '"Noto Nastaliq Urdu", serif' : 'inherit',
                fontSize: is58 ? '9px' : isThermal ? '10.5px' : activePaper === 'A4' ? '16px' : '13.5px',
                fontWeight: 700,
                lineHeight: showUrdu ? 1.9 : 1.2,
                paddingBlock: isThermal ? '2px' : '3px',
                color: '#000000',
              }}
            >
              {lblTotal}
            </div>

            {/* Under روپے: Bold grand total without Rs. prefix */}
            <div
              className="tabular-nums"
              style={{
                width: colAmtW,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                direction: 'ltr',
                fontWeight: 800,
                fontSize: is58 ? '10.5px' : isThermal ? '12.5px' : activePaper === 'A4' ? '19px' : '16px',
                color: '#000000',
              }}
            >
              {fmt(receipt.grandTotal)}
            </div>
          </div>
        </div>

        {/* Optional payment breakdown (OFF by default to stay faithful to original printed pad) */}
        {showPaymentSummary && (
          <div
            className="tabular-nums"
            style={{
              marginTop: '6px',
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              gap: '6px',
              fontSize: is58 ? '7.5px' : isThermal ? '8.5px' : '10.5px',
              color: '#111827',
              direction: 'ltr',
              paddingInline: '2px',
            }}
          >
            {receipt.discountTotal > 0 && <span>Disc: {fmt(receipt.discountTotal)}</span>}
            <span>Paid: {fmt(receipt.cashReceived)}</span>
            {receipt.updatedBalance !== undefined && (
              <span style={{ fontWeight: 700 }}>Bal: {fmt(receipt.updatedBalance)}</span>
            )}
          </div>
        )}

        {/* FOOTER MONOCHROME PARTNER LOGOS STRIP (exact left-to-right order) */}
        <div
          dir="ltr"
          style={{
            marginTop: isThermal ? '8px' : '14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: isThermal ? '3px' : '8px',
            width: '100%',
          }}
        >
          {cfg.partnerLogos.map((logo, i) => (
            <div
              key={`${logo.name}-${i}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flex: '1 1 0',
                minWidth: 0,
              }}
            >
              <PartnerLogoMark logo={logo} compact={isThermal} />
            </div>
          ))}
        </div>

        {showPaymentSummary && receiptFooter && (
          <div
            style={{
              marginTop: '5px',
              textAlign: 'center',
              fontSize: is58 ? '7px' : isThermal ? '8px' : '9.5px',
              color: '#374151',
            }}
          >
            {receiptFooter}
          </div>
        )}

        {/* Compact non-overlapping Grafino Agro branding strip (always shown in preview, print, Auto-Print, and PDF) */}
        <div
          dir="ltr"
          className="grafino-brand-strip"
          style={{
            marginTop: isThermal ? '6px' : '8px',
            paddingTop: isThermal ? '3px' : '4px',
            borderTop: '0.75px solid #cbd5e1',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: is58 ? '3px' : '5px',
            fontSize: is58 ? '6.5px' : isThermal ? '7.5px' : '8.5px',
            lineHeight: 1.2,
            color: '#1f2937',
            fontFamily: '"Plus Jakarta Sans", Arial, sans-serif',
            width: '100%',
            boxSizing: 'border-box',
          }}
        >
          <GrafinoAgroMark size={is58 ? 10 : isThermal ? 11 : 12} monochrome />
          <span style={{ fontWeight: 700, letterSpacing: '0.02em', color: '#000000' }}>
            {GRAFINO_AGRO_BRAND.name}
          </span>
          <span style={{ color: '#64748b' }}>·</span>
          <span>{GRAFINO_AGRO_BRAND.generatedBy}</span>
        </div>
      </div>
    );
  }
);
