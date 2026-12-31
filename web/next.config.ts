import type { NextConfig } from 'next';

// What a page may load, where it may send, and who may show it. Scripts, styles and
// images come from this site only, requests go to this site
// only, but for the provider's live updates (lib/channel.ts), which are on its own site, a form posts to this site only, and nobody can put the site in a frame (a
// person could be led to press a button without seeing it). Next.js writes its own
// scripts into the page, hence 'unsafe-inline': the policy does not stop a script that
// got onto a page from running, or from sending the browser to another address.
// A form that the site answers by sending the browser to another one counts as posted
// there. So signing in with Google and the like (app/login) goes through the page's
// scripts, and is refused where they are off.
const provider = process.env.SF_PROVIDER;
const live = provider && URL.canParse(provider) ? new URL(provider).origin.replace(/^http/, 'ws') : '';
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  `connect-src 'self' ${live}`.trim(),
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const config: NextConfig = {
  // This folder, not the repository above it, which has a lockfile of its own.
  turbopack: { root: import.meta.dirname },
  outputFileTracingRoot: import.meta.dirname,
  // The local provider keeps only what the app runs with (providers/local/src/install.ts), a tenth of what it is built with.
  output: process.env.SF_LOCAL_URL ? 'standalone' : undefined,
  poweredByHeader: false,
  // Next.js would add its own notes to AGENTS.md on every start.
  agentRules: false,
  experimental: { agentUpgrade: false },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: csp },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    }];
  },
};

export default config;
