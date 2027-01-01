'use client';

import '@xterm/xterm/css/xterm.css';
import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AskFirst, asksNow, decide, openScreen, Refused, whereIs, whoAmI, type Asked } from '@/lib/live';
import type { Pipe } from '@/lib/wire';
import { Asks } from './asks';
import { Composer, pretend, Talk, useSent, type Item } from './chat';
import { LetIn } from './let-in';
import { Icon } from './icons';

type At =
  | { at: 'off' | 'code' | 'opening' | 'live' }
  /** Over, or it never opened. talk: only this session has no screen, so a message may still reach it. move: it has one once it leaves its terminal. */
  | { at: 'over'; why: string; talk?: boolean; move?: boolean };

/** A screen in a tab that is out of sight closes after this long: it costs messages all the time it is open. */
const AWAY_MS = 60_000;
/** A screen that broke is opened again as sf attach does (AGAIN_MS, RETRY_MS and IDLE_MS in cli/src/remote/screen.ts). */
const AGAIN_MS = 60_000;
const RETRY_MS = 3000;
const IDLE_MS = 5 * 60_000;

const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A session of your own: its conversation with a box to write in, or, once the
 * person attaches, the agent's own screen in its place: what sf attach shows in
 * a terminal, typed into here. For either, one of their machines has to let
 * this browser in the first time (lib/live.ts).
 */
export function Chat({ session, machine, offline, agent, waits, needs, sample, items, more, working }: {
  session: string; machine: string; offline: boolean; agent: string; waits: boolean;
  /** What it needs, as far as the provider can read it: a new one is asked about again. */
  needs?: string;
  /** Demo: what to show in place of a real screen. */
  sample?: string;
  items: Item[]; more?: React.ReactNode; working?: React.ReactNode;
}) {
  const box = useSent(session, items, sample === undefined ? undefined : pretend);
  const [now, setNow] = useState<At>({ at: 'off' });
  /** About a file on its way, or what could not be copied by itself. */
  const [about, setAbout] = useState('');
  const [uncopied, setUncopied] = useState('');
  const pick = useRef<HTMLInputElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal>(undefined);
  const pipe = useRef<Pipe>(undefined);
  const stop = useRef<AbortController>(undefined);
  const on = now.at !== 'off';

  const leave = useCallback(() => {
    stop.current?.abort();
    void pipe.current?.close();
    pipe.current = undefined;
    setAbout('');
    setUncopied('');
    setNow({ at: 'off' });
  }, []);

  /** Gives files to the session, one after the other: each ends as its path in the prompt. */
  const give = useCallback(async (files: File[]) => {
    const to = pipe.current;
    if (!to || !files.length) return;
    for (const f of files) {
      const name = f.name || 'file';
      try {
        await to.file(name, f, (part) => setAbout(`Sending ${name}, ${Math.round(part * 100)}%`));
      } catch (err) {
        if (!to.over) setAbout(`${name} was not sent: ${(err as Error).message}.`);
        return;
      }
    }
    setAbout(`${files.length === 1 ? files[0].name || 'The file' : `${files.length} files`} added to the prompt`);
    setTimeout(() => setAbout((n) => (n.endsWith('added to the prompt') ? '' : n)), 4000);
    term.current?.focus();
  }, []);

  /** again: the one that broke was last used then, and this is tried until then. */
  const start = useCallback(async (move = false, again?: { used: number; until: number }): Promise<void> => {
    stop.current?.abort();
    const { signal } = (stop.current = new AbortController());
    setNow({ at: 'opening' });
    try {
      const me = sample === undefined ? await whoAmI() : undefined;
      if (signal.aborted) return;
      if (!me && sample === undefined) return setNow({ at: 'code' });
      const t = await terminal(frame.current!, () => pipe.current, setUncopied);
      if (signal.aborted) return;
      term.current = t;
      if (!me) {
        t.reset();
        t.write(sample!);
      } else {
        // What a screen that broke showed stays until the new one draws.
        let drawn = false;
        const screen: Pipe = await openScreen(me, await whereIs(session), { cols: t.cols, rows: t.rows, ...(move && { move: true as const }) }, {
          output: (d) => {
            if (!drawn) t.reset();
            drawn = true;
            t.write(d);
          },
          end: (why) => {
            if (signal.aborted) return;
            const at = Date.now();
            if (screen.broke && !document.hidden && at > (again?.until ?? 0) && at - screen.used < IDLE_MS) void start(false, { used: screen.used, until: at + AGAIN_MS });
            else setNow({ at: 'over', why: `${upper(why)}.` });
          },
        }, signal);
        pipe.current = screen;
        // Closed while the machine was answering.
        if (signal.aborted) return void screen.close();
        screen.size(t.cols, t.rows);
        // Opening it again is not using it.
        if (again) screen.used = again.used;
      }
      setNow({ at: 'live' });
      t.focus();
    } catch (err) {
      if (signal.aborted) return;
      const why = (err as Error).message;
      if (again && !(err instanceof AskFirst || err instanceof Refused) && Date.now() + RETRY_MS < again.until) {
        await new Promise((ok) => setTimeout(ok, RETRY_MS));
        if (!signal.aborted) await start(false, again);
        return;
      }
      if (err instanceof AskFirst) return setNow({ at: 'over', move: true, why: `${upper(why)}. To type in it as yourself, it has to leave that terminal: Claude closes there (a line typed but not sent is lost), and the conversation goes on in the background, on its screen here.` });
      // A refusal that names a fix on that machine would refuse a message too.
      setNow(err instanceof Refused ? { at: 'over', why: `${machine} can't show this session's screen: ${why}.`, talk: !/\(sf (remote on|upgrade)/.test(why) } : { at: 'over', why });
    }
  }, [session, machine, sample]);

  // One nobody uses is closed by its machine (IDLE_MS in cli/src/remote/screen.ts), which can't tell that a tab is hidden.
  useEffect(() => {
    if (now.at !== 'live') return;
    let away: ReturnType<typeof setTimeout>;
    const look = () => {
      clearTimeout(away);
      if (document.hidden) away = setTimeout(() => void pipe.current?.close('this page was out of sight for a minute'), AWAY_MS);
    };
    look();
    document.addEventListener('visibilitychange', look);
    return () => {
      clearTimeout(away);
      document.removeEventListener('visibilitychange', look);
    };
  }, [now.at]);

  // Leaving the page leaves the session.
  useEffect(() => () => {
    stop.current?.abort();
    void pipe.current?.close();
    term.current?.dispose();
  }, []);

  // A phone's keyboard covers the page without making it smaller, so the screen is told how much is left.
  useEffect(() => {
    const seen = window.visualViewport;
    if (!on || !seen) return;
    const fit = () => {
      document.documentElement.style.setProperty('--seen', `${seen.height}px`);
      document.documentElement.style.setProperty('--seen-top', `${seen.offsetTop}px`);
    };
    fit();
    seen.addEventListener('resize', fit);
    seen.addEventListener('scroll', fit);
    return () => {
      seen.removeEventListener('resize', fit);
      seen.removeEventListener('scroll', fit);
    };
  }, [on]);

  return (
    <>
      <div className="talk-side" hidden={on}>
        <div className="chat-scroll" tabIndex={0}>
          {/* The box is laid out from its end, so it opens at the latest message and stays there as new ones come. */}
          <Talk items={items} sent={box} machine={machine} offline={offline} more={more} working={working} />
        </div>
        <footer>
          {waits && <Prompt key={needs} session={session} agent={agent} sample={sample === undefined ? undefined : needs} />}
          <Composer sent={box} placeholder={waits ? `Answer ${agent}` : `Message ${agent}`}>
            <button type="button" className="tool" title="Its own screen, live, to type in" onClick={() => void start()}><Icon name="agent" />Attach</button>
          </Composer>
        </footer>
      </div>
      <section className="live" hidden={!on} aria-label="Live screen">
        <div className="live-bar">
          <span className={`dot ${now.at === 'live' ? 's-work' : ''}`} />
          <span className="grow" aria-live="polite">{now.at === 'live' ? about || `Live on ${machine}` : now.at === 'opening' ? `Opening on ${machine}…` : now.at === 'code' ? 'One step first' : 'Not attached'}</span>
          {now.at === 'live' && uncopied && <button type="button" className="button sm" onClick={() => void navigator.clipboard.writeText(uncopied).then(() => setUncopied(''), () => {})}><Icon name="copy" />Copy</button>}
          {now.at === 'live' && sample === undefined && (
            <>
              <input ref={pick} type="file" multiple hidden onChange={(e) => { void give([...e.target.files!]); e.target.value = ''; }} />
              <button type="button" className="button sm" title="Or drop files on the screen, or paste an image" onClick={() => pick.current?.click()}><Icon name="upload" />Upload</button>
            </>
          )}
          <button type="button" className="button sm" onClick={leave}>{now.at === 'live' ? 'Detach' : 'Close'}</button>
        </div>
        <div className="live-term" ref={frame}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); void give([...e.dataTransfer.files]); }}
          onPasteCapture={(e) => {
            const { files, types } = e.clipboardData;
            // Text copied from a document brings a picture of itself along: that is a paste of text.
            if (!files.length || (types.includes('text/html') && types.includes('text/plain'))) return;
            e.preventDefault();
            e.stopPropagation();
            void give([...files]);
          }} />
        {now.at === 'live' && <Keys press={(k) => { press(term.current, pipe.current, k); term.current?.focus(); }} />}
        {now.at === 'code' && <div className="live-note"><LetIn done={() => void start()} /></div>}
        {now.at === 'over' && (
          <div className="live-note">
            <div className="live-card">
              <p>{now.why}</p>
              {now.talk && <p>You can still send it a message in the chat.</p>}
              <div>{now.move && <button type="button" className="button sm primary" onClick={() => void start(true)}>Move it here</button>}
                {now.talk && <button type="button" className="button sm primary" onClick={leave}>Back to the chat</button>}
                {!now.move && <button type="button" className={`button sm${now.talk ? '' : ' primary'}`} onClick={() => void start()}>Attach again</button>}</div>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

/**
 * The prompt a waiting session shows, to allow or refuse here. The machine says what it is; for a question in
 * the conversation there is none, and the box answers it.
 */
function Prompt({ session, agent, sample }: { session: string; agent: string; sample?: string }) {
  const [now, setNow] = useState<Asked | 'code' | 'let-in' | 'none' | 'attach' | 'done'>(sample ? { request: '', what: 'approval', text: sample } : 'none');
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState('');
  const gone = useRef<AbortController>(undefined);
  const look = useCallback(async () => {
    const { signal } = gone.current!;
    try {
      const me = await whoAmI();
      const asked = me && await asksNow(me, await whereIs(session), signal);
      if (!signal.aborted) setNow(me ? asked ?? 'none' : 'code');
    } catch {
      // Asleep, or its sf is older: the screen still answers it.
      if (!signal.aborted) setNow('attach');
    }
  }, [session]);
  useEffect(() => {
    gone.current = new AbortController();
    if (sample === undefined) void look();
    return () => gone.current?.abort();
  }, [look, sample]);
  // One step allowed often leads to the next prompt, which the provider hears of only within a minute.
  useEffect(() => {
    if (now !== 'done' || sample !== undefined) return;
    const t = setTimeout(() => void look(), 5000);
    return () => clearTimeout(t);
  }, [now, look, sample]);

  if (now === 'none') return null;
  if (now === 'code') return <p className="faint">If it is asking for permission, <button type="button" className="link" onClick={() => setNow('let-in')}>answer it here</button>.</p>;
  if (now === 'let-in') return <div className="ask-in"><LetIn done={() => void look()} /></div>;
  if (now === 'attach') return <p className="faint">If it is asking for permission, attach and allow it there.</p>;
  if (now === 'done') return <p className="faint" role="status">Answered. {agent} goes on.</p>;
  return (
    <Asks waiting={now} busy={busy} bad={bad && <p className="bad" role="alert">{bad}</p>} decide={(d) => {
      if (sample !== undefined) return setNow('done');
      setBusy(true);
      setBad('');
      (async () => {
        const me = await whoAmI();
        if (!me) return setNow('code');
        await decide(me, await whereIs(session), now, d, gone.current!.signal);
        setNow('done');
      })().catch((err: Error) => setBad(`${upper(err.message)}.`.replace(/\.\.$/, '.'))).finally(() => setBusy(false));
    }} />
  );
}

const ARROWS: Record<string, string> = { '↑': 'A', '↓': 'B' };
const KEYS: Record<string, string> = { Esc: '\x1b', Tab: '\t', '⇧Tab': '\x1b[Z', '↑': '', '↓': '', Enter: '\r', '^C': '\x03', Paste: '' };

function press(term: Terminal | undefined, pipe: Pipe | undefined, key: string) {
  // The browser may ask first. Refused, there is nothing to paste.
  if (key === 'Paste') return void navigator.clipboard?.readText().then((s) => term?.paste(s), () => {});
  pipe?.keys(ARROWS[key] ? `\x1b${term?.modes.applicationCursorKeysMode ? 'O' : '['}${ARROWS[key]}` : KEYS[key]);
}

/** The keys a phone's keyboard doesn't have. Shown on touch screens only (dashboard.css). */
const Keys = ({ press }: { press: (key: string) => void }) => (
  <div className="live-keys">
    {/* Pressing one must not take the focus, or the phone's keyboard closes. */}
    {Object.keys(KEYS).map((k) => <button key={k} type="button" onPointerDown={(e) => e.preventDefault()} onClick={() => press(k)}>{k}</button>)}
  </div>
);

/** A terminal that fills the box and tells the machine its size. */
async function terminal(box: HTMLElement, to: () => Pipe | undefined, uncopied: (text: string) => void): Promise<Terminal> {
  const made = (box as { term?: Terminal }).term;
  if (made) return made;
  const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
  const fontFamily = `${getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'ui-monospace'}, ui-monospace, Menlo, monospace`;
  const fontSize = window.innerWidth < 700 ? 11.5 : 13;
  // Its cells are measured once, so the font has to be there.
  await document.fonts.load(`${fontSize}px ${fontFamily}`).catch(() => {});
  const t = new Terminal({ fontFamily, fontSize, cursorBlink: true, scrollback: 5000, macOptionClickForcesSelection: true, theme: { background: '#12231f', foreground: '#e6efea', cursor: '#7fd6b0', selectionBackground: '#3a6456' } });
  const fit = new FitAddon();
  t.loadAddon(fit);
  t.open(box);
  fit.fit();
  t.onData((d) => to()?.keys(d));
  t.onBinary((d) => to()?.raw(d));
  t.onResize(({ cols, rows }) => to()?.size(cols, rows));
  // Selecting with the mouse is the agent's own in its screen, and it hands what was selected to the terminal to
  // copy (OSC 52). Only that way round: a session may not read the clipboard. A browser that wants a click first
  // (Safari) gets a button.
  t.parser.registerOscHandler(52, (data) => {
    const copied = data.slice(data.indexOf(';') + 1);
    if (!copied || copied === '?') return true;
    try {
      const words = new TextDecoder().decode(Uint8Array.from(atob(copied), (c) => c.charCodeAt(0)));
      const no = () => uncopied(words);
      if (navigator.clipboard) navigator.clipboard.writeText(words).then(() => uncopied(''), no);
      else no();
    } catch {
      // Not base64: nothing to copy.
    }
    return true;
  });
  const mac = /Mac|iP(hone|ad)/.test(navigator.userAgent);
  // Shift-Enter is a new line, as in the terminals the agents set up; a plain terminal can't tell it from Enter.
  t.attachCustomKeyEventHandler((e) => {
    // Without a Cmd key, Ctrl-V pastes and Ctrl-C copies what is selected; with nothing selected it is ^C.
    if (!mac && e.ctrlKey && !e.altKey && (e.code === 'KeyV' || (e.code === 'KeyC' && t.hasSelection()))) return false;
    if (e.key !== 'Enter' || !e.shiftKey) return true;
    if (e.type === 'keydown') to()?.keys('\x1b\r');
    e.preventDefault();
    return false;
  });
  let soon: ReturnType<typeof setTimeout>;
  new ResizeObserver(() => {
    clearTimeout(soon);
    soon = setTimeout(() => box.clientHeight && fit.fit(), 80);
  }).observe(box);
  (box as { term?: Terminal }).term = t;
  return t;
}
