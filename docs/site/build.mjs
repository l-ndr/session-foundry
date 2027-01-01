/**
 * The documentation site (npm run docs): README.md, docs/ and SECURITY.md as web pages, and the
 * command reference from `sf <command> --help`. They are written once, here in the repository,
 * and read well on GitHub too. A link to a page or heading that doesn't exist stops the build.
 *
 * The pages have no scripts and take nothing from elsewhere but README.md's badges. Links between
 * them are relative, so the site works under any address and from the folder itself.
 * .github/workflows/docs.yml publishes it from main; no release of sf is needed.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked, Renderer } from 'marked';
import { COMMAND_FLAGS, OVERVIEW, commandHelp } from '../../dist/cli/src/help.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.join(root, 'dist/site');
const REPO = 'https://github.com/l-ndr/session-foundry';

/** In the menu's order. A page without a source is made below. */
const PAGES = [
  { file: 'index.html', source: 'README.md', name: 'Get started', about: 'Install sf, sync your machines, and work with every session in one place.' },
  { file: 'how-it-works.html', source: 'docs/how-it-works.md', name: 'How it works', about: 'What sf uploads, what runs in the background, search, attach and working on other machines.' },
  { file: 'web-app.html', source: 'docs/web-app.md', name: 'The web app', about: 'Your sessions in a browser, on your own computer.' },
  { file: 'agents.html', source: 'docs/agents.md', name: 'For agents', about: 'The sf MCP server and API, saved chats, cloud sessions and skills.' },
  { file: 'teams.html', source: 'docs/teams.md', name: 'Teams', about: 'Share coding agent sessions with the people you work with.' },
  { file: 'addons.html', source: 'docs/addons.md', name: 'Add-ons', about: 'Bring in sessions from anywhere else, such as WhatsApp chats, and make an add-on of your own.' },
  { file: 'providers.html', source: 'docs/providers.md', name: 'Providers', about: 'Where your sessions sync to: the two that come from sf, and how to make another.' },
  { file: 'commands.html', name: 'Commands', about: 'Every sf command and its flags.' },
  { file: 'security.html', source: 'SECURITY.md', name: 'Security', about: 'What sf protects, against whom, and what it does not.' },
];

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const code = (text, dim) => `<pre tabindex="0"><code>${dim ? escape(text).replace(/(^|\s)# .*$/gm, '<i>$&</i>') : escape(text)}</code></pre>\n`;

/** A heading's anchor, as GitHub makes it, so that a link works in both places. */
function slugs() {
  const seen = new Map();
  return (text) => {
    const slug = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    return n ? `${slug}-${n}` : slug;
  };
}

const problems = [];
const links = []; // to check once every page's headings are known

/** A link as written for GitHub, for the site: to a page here if there is one, else to the file on GitHub. */
function href(link, page) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(link)) return link;
  const [file, anchor] = link.split('#');
  const target = file ? path.posix.join(path.posix.dirname(page.source), file) : page.source;
  const to = PAGES.find((p) => p.source === target);
  if (to) {
    if (anchor) links.push({ page, link, to, anchor });
    return (to === page && anchor ? '' : to.file) + (anchor ? `#${anchor}` : '');
  }
  const there = path.join(root, target);
  if (target.startsWith('..') || !existsSync(there)) {
    problems.push(`${page.source}: ${link} is not in the repository`);
    return link;
  }
  return `${REPO}/${statSync(there).isDirectory() ? 'tree' : 'blob'}/main/${target}${anchor ? `#${anchor}` : ''}`;
}

function render(page) {
  const slug = slugs();
  page.headings = [];
  const heading = (depth, text, html = escape(text)) => {
    const id = slug(text);
    page.headings.push({ id, depth, text });
    return depth === 1 ? `<h1 id="${id}">${html}</h1>\n` : `<h${depth} id="${id}"><a href="#${id}">${html}</a></h${depth}>\n`;
  };
  if (!page.source) {
    // commandHelp ends with the way back to sf --help, which here is the top of the page.
    const commands = Object.keys(COMMAND_FLAGS).filter(Boolean).sort();
    return heading(1, page.name) + '<p>What <code>sf --help</code> prints, then every command in full.</p>\n' + code(OVERVIEW.trimEnd())
      + commands.map((c) => heading(2, `sf ${c}`) + code(commandHelp(c).replace(/\nEvery command: .*\n$/, ''))).join('');
  }
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth }) { return heading(depth, this.parser.parseInline(tokens, this.parser.textRenderer), this.parser.parseInline(tokens)); },
      link({ href: to, tokens }) { return `<a href="${escape(href(to, page))}">${this.parser.parseInline(tokens)}</a>`; },
      code({ text, lang }) { return code(text, lang === 'sh'); },
      // Wide tables scroll by themselves on a phone.
      table(token) { return `<div class="table" tabindex="0">${Renderer.prototype.table.call(this, token)}</div>\n`; },
    },
  });
  return marked.parse(readFileSync(path.join(root, page.source), 'utf8'));
}

function menu(current) {
  return `<ul>${PAGES.map((p) => {
    const sections = p === current ? p.headings.filter((h) => h.depth === 2) : [];
    return `<li><a href="${p.file}"${p === current ? ' aria-current="page"' : ''}>${p.name}</a>`
      + (sections.length ? `<ul>${sections.map((h) => `<li><a href="#${h.id}">${escape(h.text)}</a></li>`).join('')}</ul>` : '') + '</li>';
  }).join('')}</ul>`;
}

/** The page to read after this one. */
const next = (page) => {
  const to = PAGES[PAGES.indexOf(page) + 1];
  return to ? `<a href="${to.file}">Next: ${to.name}</a>` : '';
};

const html = (page) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self' https://img.shields.io https://github.com; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="description" content="${escape(page.about)}">
<title>${page.name} · Session Foundry</title>
<link rel="icon" href="logo.svg">
<link rel="stylesheet" href="style.css">
</head>
<body>
<a class="skip" href="#content">Skip to the text</a>
<header>
<a class="brand" href="index.html"><img src="logo.svg" alt="" width="26" height="26">session foundry <span>docs</span></a>
<nav aria-label="Elsewhere"><a href="https://sessionfoundry.ai">sessionfoundry.ai</a><a href="${REPO}">GitHub</a></nav>
</header>
<details class="menu"><summary>${page.name}</summary><nav aria-label="Pages">${menu(page)}</nav></details>
<div class="page">
<aside><nav aria-label="Pages">${menu(page)}</nav></aside>
<main id="content"${page.source ? '' : ' class="wide"'}>
${page.body}<footer><a href="${REPO}/edit/main/${page.source ?? 'cli/src/help.ts'}">Edit this page</a>${next(page)}</footer>
</main>
</div>
</body>
</html>
`;

for (const page of PAGES) page.body = render(page);
for (const { page, link, to, anchor } of links) {
  if (!to.headings.some((h) => h.id === anchor)) problems.push(`${page.source}: ${link} names no heading`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const page of PAGES) writeFileSync(path.join(out, page.file), html(page));
copyFileSync(path.join(root, 'docs/site/style.css'), path.join(out, 'style.css'));
copyFileSync(path.join(root, 'web/public/logo.svg'), path.join(out, 'logo.svg'));
console.log(`${PAGES.length} pages in ${path.relative(process.cwd(), out)}/. Open index.html there.`);
