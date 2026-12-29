// The few line icons the site uses, drawn on a 24-unit grid like the logo's page.

import { fromAddon } from '@/lib/format';

const PATHS = {
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  external: 'M5 19 19 5M6 5h13v13',
  find: 'M10 3a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm5 12 6 6',
  switch: 'M3 7h18l-4-4M21 17H3l4 4',
  send: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-9l-7 4zM8 9h8M8 13h4',
  agent: 'M5 9l4 3-4 3m6 0h8M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z',
  copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v7a2 2 0 0 0 2 2',
  laptop: 'M6 4h12a2 2 0 0 1 2 2v11H4V6a2 2 0 0 1 2-2ZM2 20h20',
  desktop: 'M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm8 14v4m-5 0h10',
  server: 'M5 3h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 11h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM7 6.5h1M7 17.5h1',
  sessions: 'M4 6h16M4 12h16M4 18h10',
  now: 'M3 12h7m8 0h3M14 8.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7Z',
  book: 'M12 6.5C10 5 7.5 4.5 3.5 4.5v13.5c4 0 6.5.5 8.5 2 2-1.5 4.5-2 8.5-2V4.5c-4 0-6.5.5-8.5 2Zm0 0V20',
  settings: 'M4 7h9m6 0h1M4 17h1m6 0h9M16 4.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5ZM8 14.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z',
  doc: 'M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm8 0v5h5M8.5 13h7m-7 4h5',
  skill: 'M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9ZM19 16v5m-2.5-2.5h5',
  download: 'M12 4v11m-5-5 5 5 5-5M5 20h14',
  upload: 'M12 15V4M7 9l5-5 5 5M5 20h14',
  out: 'M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5M4 12h11m-4-4 4 4-4 4',
  team: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 10c0-4 3-6 7-6s7 2 7 6m0-18a4 4 0 0 1 0 8m6 10c0-3-1.5-5-4-5.7',
  plug: 'M9 2v6m6-6v6M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v5',
  card: 'M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7Zm0 3h20M6 15h4',
  mail: 'M5 4h14a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm-2 2 9 7 9-7',
  pause: 'M8 5v14M16 5v14',
  play: 'M7 5v14l12-7Z',
  up: 'M12 20V5m-6 6 6-6 6 6',
  back: 'M20 12H4m6 6-6-6 6-6',
  chevron: 'm6 9 6 6 6-6',
  check: 'm5 12 5 5 9-10',
  key: 'M15 3a6 6 0 1 1-5.6 8.2L3 17.6V21h3.4l.6-.6V18h2.4l1-1v-2.4l.8-.8A6 6 0 0 1 15 3Zm2 4h.01',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className = 'icon', label }: { name: IconName; className?: string; label?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden={label ? undefined : true} role={label ? 'img' : undefined} aria-label={label}>
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Claude's spark, Codex's prompt, and a speech bubble for what an add-on brought. */
export function AgentMark({ agent, className }: { agent: string; className?: string }) {
  if (fromAddon({ agent })) {
    return <svg className={className} viewBox="0 0 32 32" aria-hidden="true"><path d="M5 27l1.8-6A11 11 0 1 1 11 25.4zM11.5 14h9m-9 5h6" stroke="currentColor" strokeWidth="2.7" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>;
  }
  return agent === 'codex' ? (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true"><path d="M5 9l8 7-8 7m11 0h10" stroke="currentColor" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ) : (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true"><path d="m16 3 1 26M3 16l26-1M6 7l20 18M6 25 25 6M11 4l10 24M4 21l24-10M4 11l24 10M11 28 21 4" stroke="currentColor" strokeWidth="2.7" strokeLinecap="round" /></svg>
  );
}

export function GitHubMark() {
  return (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.49c-2.23.49-2.7-.95-2.7-.95-.36-.93-.89-1.18-.89-1.18-.73-.5.06-.49.06-.49.81.06 1.23.83 1.23.83.71 1.23 1.87.88 2.33.68.07-.52.28-.88.51-1.08-1.78-.2-3.64-.89-3.64-3.96 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.22 2.2.82a7.66 7.66 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.08-1.87 3.76-3.65 3.96.29.25.54.74.54 1.5v2.18c0 .21.15.46.55.38A8 8 0 0 0 8 0Z" />
    </svg>
  );
}
