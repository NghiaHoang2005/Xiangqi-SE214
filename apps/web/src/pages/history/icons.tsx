/** Small Material Symbols outlines used by the history screen (Figma 05. History). */
type IconProps = { size?: number };

function Icon({ size = 16, d }: IconProps & { d: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={d} fill="currentColor" />
    </svg>
  );
}

export const IconBack = (p: IconProps) => (
  <Icon {...p} d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z" />
);
export const IconArrow = (p: IconProps) => (
  <Icon {...p} d="M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z" />
);
export const IconDownload = (p: IconProps) => (
  <Icon {...p} d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" />
);
export const IconHistory = (p: IconProps) => (
  <Icon
    {...p}
    d="M13 3a9 9 0 0 0-9 9H1l3.89 3.89.07.14L9 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.954 8.954 0 0 0 13 21a9 9 0 0 0 0-18zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z"
  />
);
export const IconTrend = (p: IconProps) => (
  <Icon {...p} d="M16 6l2.29 2.29-4.88 4.88-4-4L2 16.59 3.41 18l6-6 4 4 6.3-6.29L22 12V6z" />
);
export const IconTrophy = (p: IconProps) => (
  <Icon
    {...p}
    d="M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94A5.01 5.01 0 0 0 11 15.9V19H7v2h10v-2h-4v-3.1a5.01 5.01 0 0 0 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2zM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1z"
  />
);
export const IconDonut = (p: IconProps) => (
  <Icon
    {...p}
    d="M13 2.05v3.03c3.39.49 6 3.39 6 6.92 0 .9-.18 1.75-.48 2.54l2.6 1.53c.56-1.24.88-2.62.88-4.07 0-5.18-3.95-9.45-9-9.95zM12 19c-3.87 0-7-3.13-7-7 0-3.53 2.61-6.43 6-6.92V2.05c-5.06.5-9 4.76-9 9.95 0 5.52 4.47 10 9.99 10 3.31 0 6.24-1.61 8.06-4.09l-2.6-1.53A6.95 6.95 0 0 1 12 19z"
  />
);
export const IconClock = (p: IconProps) => (
  <Icon
    {...p}
    d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"
  />
);
export const IconSearch = (p: IconProps) => (
  <Icon
    {...p}
    d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"
  />
);
export const IconCalendar = (p: IconProps) => (
  <Icon
    {...p}
    d="M19 4h-1V2h-2v2H8V2H6v2H5c-1.11 0-1.99.9-1.99 2L3 20a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 16H5V10h14v10zm0-12H5V6h14v2z"
  />
);
export const IconCheck = (p: IconProps) => (
  <Icon {...p} d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
);
export const IconClose = (p: IconProps) => (
  <Icon
    {...p}
    d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
  />
);
export const IconEqual = (p: IconProps) => <Icon {...p} d="M19 10H5V8h14v2zm0 6H5v-2h14v2z" />;
export const IconRobot = (p: IconProps) => (
  <Icon
    {...p}
    d="M20 9V7c0-1.1-.9-2-2-2h-3c0-1.66-1.34-3-3-3S9 3.34 9 5H6c-1.1 0-2 .9-2 2v2c-1.66 0-3 1.34-3 3s1.34 3 3 3v4c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2v-4c1.66 0 3-1.34 3-3s-1.34-3-3-3zM7.5 11.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5S9.83 13 9 13s-1.5-.67-1.5-1.5zM16 17H8v-2h8v2zm-1-4c-.83 0-1.5-.67-1.5-1.5S14.17 10 15 10s1.5.67 1.5 1.5S15.83 13 15 13z"
  />
);
export const IconInsights = (p: IconProps) => (
  <Icon
    {...p}
    d="M21 8c-1.45 0-2.26 1.44-1.93 2.51l-3.55 3.56c-.3-.09-.74-.09-1.04 0l-2.55-2.55C12.27 10.45 11.46 9 10 9c-1.45 0-2.27 1.44-1.93 2.52l-4.56 4.55C2.44 15.74 1 16.55 1 18c0 1.1.9 2 2 2 1.45 0 2.26-1.44 1.93-2.51l4.55-4.56c.3.09.74.09 1.04 0l2.55 2.55C12.73 16.55 13.54 18 15 18c1.45 0 2.27-1.44 1.93-2.52l3.56-3.55c1.07.33 2.51-.48 2.51-1.93 0-1.1-.9-2-2-2z"
  />
);
export const IconChevron = (p: IconProps) => (
  <Icon {...p} d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z" />
);
export const IconFlag = (p: IconProps) => <Icon {...p} d="M14.4 6L14 4H5v17h2v-7h5.6l.4 2h7V6z" />;
export const IconMedal = (p: IconProps) => (
  <Icon
    {...p}
    d="M12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM7 2h10v3.6l-2.4 1.6a6.5 6.5 0 0 0-5.2 0L7 5.6z"
  />
);
export const IconStar = (p: IconProps) => (
  <Icon
    {...p}
    d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"
  />
);
export const IconScroll = (p: IconProps) => (
  <Icon
    {...p}
    d="M19 3H8a3 3 0 0 0-3 3v11H3v1a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3V6h2V5a2 2 0 0 0-2-2zm-1 15a1 1 0 0 1-1 1H8.83c.11-.31.17-.65.17-1V6a1 1 0 0 1 2 0v1h7v11zM12 10h5v2h-5zm0 3h5v2h-5z"
  />
);
export const IconInfo = (p: IconProps) => (
  <Icon
    {...p}
    d="M11 7h2v2h-2zm0 4h2v6h-2zm1-9C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z"
  />
);
export const IconGroup = (p: IconProps) => (
  <Icon
    {...p}
    d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"
  />
);
export const IconSwords = (p: IconProps) => (
  <Icon
    {...p}
    d="M6.92 5H5l7 7-1.06 1.06-1.4-1.4-1.42 1.42 1.41 1.41-2.12 2.12L5.97 15.2l-1.42 1.42 1.41 1.41L4.55 19.44l1.41 1.41 1.41-1.41 1.41 1.41 1.42-1.42-1.41-1.41 2.12-2.12 1.41 1.41 1.42-1.42-1.41-1.41L19 5h-1.92L12 10.08z"
  />
);
