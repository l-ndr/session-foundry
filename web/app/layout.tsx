import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import './globals.css';

// Geist, Geist Mono and Newsreader (SIL Open Font License), kept in the repo so a build needs no network.
const sans = localFont({ src: './fonts/geist-latin-wght-normal.woff2', variable: '--font-sans', weight: '100 900' });
const mono = localFont({ src: './fonts/geist-mono-latin-wght-normal.woff2', variable: '--font-mono', weight: '100 900' });
const serif = localFont({
  src: [
    { path: './fonts/newsreader-latin-wght-normal.woff2', style: 'normal' },
    { path: './fonts/newsreader-latin-wght-italic.woff2', style: 'italic' },
  ],
  variable: '--font-serif',
  weight: '200 800',
});

export const metadata: Metadata = {
  title: { default: 'Session Foundry · Every session, in one place.', template: '%s · Session Foundry' },
  description: 'Your sessions are the context your agents need: Claude Code, Codex and what add-ons bring, such as WhatsApp chats, from every machine.',
};

export const viewport: Viewport = { themeColor: '#fafcf9' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${serif.variable}`}>
      <body>{children}</body>
    </html>
  );
}
