import type { ReactElement } from "react";

const base = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2.2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export const IconMarkets = (): ReactElement => (
  <svg {...base} aria-hidden="true">
    <path d="M2 20l7-12 4 6 3-4 6 10z" />
    <path d="M7.3 11l1.7 1.6 1.6-1.4" />
  </svg>
);
export const IconBets = (): ReactElement => (
  <svg {...base} aria-hidden="true">
    <path d="M3 7h18v3a2 2 0 000 4v3H3v-3a2 2 0 000-4z" />
    <path d="M14 7v10" strokeDasharray="2 2" />
  </svg>
);
export const IconSeason = (): ReactElement => (
  <svg {...base} aria-hidden="true">
    <path d="M5 21V4M5 4h12l-2.5 4L17 12H5" />
  </svg>
);
export const IconBack = (): ReactElement => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M15 5l-7 7 7 7" />
  </svg>
);
export const IconExt = (): ReactElement => (
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
  </svg>
);
export const IconClock = (): ReactElement => (
  <svg className="ic-clock" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </svg>
);
/** The POW flake (brand kit), in the current colour. */
export const IconLogo = (): ReactElement => (
  <svg viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" aria-hidden="true">
    <path d="M20 4v32M6.1 12l27.8 16M6.1 28l27.8-16" />
  </svg>
);
export const IconMap = (): ReactElement => (
  <svg {...base} aria-hidden="true">
    <path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2z" />
    <path d="M9 4v14M15 6v14" />
  </svg>
);
/** The X (Twitter) mark, filled. */
export const IconX = (): ReactElement => (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.78zm-1.08 16.2h1.7L7.4 4.73H5.58z" />
  </svg>
);
