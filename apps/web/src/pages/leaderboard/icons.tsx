/** Small Material-style vector icons used by LeaderboardPage (Figma 09. Leaderboard). */
type IconProps = { size?: number };

function Icon({ size = 16, d }: IconProps & { d: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={d} fill="currentColor" />
    </svg>
  );
}

export const IconTrophy = (p: IconProps) => (
  <Icon
    {...p}
    d="M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94A5.01 5.01 0 0 0 11 15.9V19H7v2h10v-2h-4v-3.1a5.01 5.01 0 0 0 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2zM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1z"
  />
);

export const IconMedal = (p: IconProps) => (
  <Icon
    {...p}
    d="M12 2L9.5 7H6l3 5.5A5.5 5.5 0 0 0 12 22a5.5 5.5 0 0 0 3-9.5L18 7h-3.5L12 2zm0 17a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"
  />
);

export const IconUser = (p: IconProps) => (
  <Icon
    {...p}
    d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"
  />
);

export const IconSearch = (p: IconProps) => (
  <Icon
    {...p}
    d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"
  />
);

export const IconChevron = (p: IconProps) => (
  <Icon {...p} d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z" />
);

export const IconClose = (p: IconProps) => (
  <Icon
    {...p}
    d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
  />
);

export const IconCrown = (p: IconProps) => (
  <Icon {...p} d="M5 16L3 5l5.5 5L12 4l3.5 6L21 5l-2 11H5zm0 2h14v2H5v-2z" />
);
