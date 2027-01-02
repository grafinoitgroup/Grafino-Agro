import React from 'react';

export const BRANDING_TEXT = 'Grafino Pesticide software powered by grafino it group 03336305066';

interface BrandingFooterProps {
  onActivate?: () => void;
  className?: string;
}

export function BrandingFooter({ onActivate, className = '' }: BrandingFooterProps) {
  return (
    <button
      type="button"
      onClick={onActivate}
      className={`text-left text-[10px] leading-snug tracking-wide transition-opacity hover:opacity-90 cursor-default select-none ${className}`}
    >
      {BRANDING_TEXT}
    </button>
  );
}
