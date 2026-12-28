'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './icons';
import { branch, curve, layout, type Line, type Node } from '@/lib/access';
import { personName } from '@/lib/overlap';

// Who can access what, drawn: the people as a tree, by who manages whom, and a
// line from each to every folder whose sessions they reach. Pointing at or
// tapping one shows only its lines, with what each person may do there; a
// mouse can drag things around.

/** within: the groups each person is in, those around them included. */
export function AccessMap({ nodes, lines, me, within }: { nodes: Node[]; lines: Line[]; me: string; within: Record<string, string[]> }) {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: string; x: number; y: number; moved: boolean } | null>(null);
  const [width, setWidth] = useState(0);
  const [picked, pick] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [off, setOff] = useState<Record<string, [number, number]>>({});
  useEffect(() => {
    const seen = new ResizeObserver(([e]) => { setWidth(e.contentRect.width); setOff({}); });
    seen.observe(box.current!);
    return () => seen.disconnect();
  }, []);
  const { at, height } = useMemo(() => layout(nodes, width || 884), [nodes, width]);
  const place = (id: string) => { const b = at.get(id)!; const [x, y] = off[id] ?? [0, 0]; return { ...b, x: b.x + x, y: b.y + y }; };

  const on = picked ?? over;
  // A group stands for everyone in it.
  const lit = (l: Line) => !on || l.from === on || l.to === on || !!within[l.from]?.includes(on);
  const kept = (id: string) => !on || id === on || !!within[id]?.includes(on) || !!within[on]?.includes(id) || lines.some((l) => lit(l) && (l.from === id || l.to === id));
  const called = (email: string) => (email === me ? 'You' : personName(email));
  // With one picked, each thing it is tied to says how.
  const tie = (id: string) => (on && on !== id ? lines.find((l) => (l.from === on && l.to === id) || (l.to === on && l.from === id)) : undefined);

  return (
    <div ref={box} className="map" style={{ height, visibility: width ? undefined : 'hidden' }} onClick={() => pick(null)} role="group" aria-label="Who can access what. The same is in the table below.">
      <svg width="100%" height={height} aria-hidden="true">
        {nodes.filter((n) => n.under).map((n) => <path key={n.id} d={branch(place(n.under!), place(n.id))} className="branch" />)}
        {lines.toSorted((a, b) => Number(lit(a)) - Number(lit(b))).map((l) => (
          <path key={l.from + l.to} d={curve(place(l.from), place(l.to))} className={`wire ${l.level} u${l.hue}${lit(l) ? '' : ' off'}`} />
        ))}
      </svg>
      {nodes.map((n) => {
        const b = place(n.id);
        const t = tie(n.id);
        const total = n.owns.reduce((sum, o) => sum + o.sessions, 0);
        return (
          <button key={n.id} type="button" className={`spot ${n.kind} u${n.hue}${!kept(n.id) ? ' off' : ''}${off[n.id] ? ' moved' : ''}`} aria-pressed={picked === n.id}
            style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }}
            onPointerEnter={(e) => e.pointerType === 'mouse' && setOver(n.id)} onPointerLeave={() => setOver(null)}
            onFocus={(e) => e.currentTarget.matches(':focus-visible') && setOver(n.id)} onBlur={() => setOver(null)}
            onPointerDown={(e) => {
              if (e.pointerType !== 'mouse' || e.button) return; // a finger scrolls the page
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { id: n.id, x: e.clientX - (off[n.id]?.[0] ?? 0), y: e.clientY - (off[n.id]?.[1] ?? 0), moved: false };
            }}
            onPointerMove={(e) => {
              const d = drag.current;
              if (!d || d.id !== n.id) return;
              const home = at.get(n.id)!;
              // Stays on the canvas.
              const x = Math.min(width - home.w - home.x, Math.max(-home.x, e.clientX - d.x));
              const y = Math.min(height - home.h - home.y, Math.max(-home.y, e.clientY - d.y));
              const [ox, oy] = off[n.id] ?? [0, 0];
              if (!d.moved && Math.hypot(x - ox, y - oy) < 4) return;
              d.moved = true;
              setOff((o) => ({ ...o, [n.id]: [x, y] }));
            }}
            onPointerUp={() => { if (!drag.current?.moved) drag.current = null; }}
            onPointerCancel={() => { drag.current = null; }}
            onClick={(e) => {
              e.stopPropagation();
              const dragged = drag.current?.moved;
              drag.current = null;
              if (!dragged) pick(picked === n.id ? null : n.id);
            }}>
            {n.kind === 'person' ? <span className="mark" aria-hidden="true">{n.name.charAt(0)}</span> : n.kind === 'group' && <Icon name="team" />}
            <span className="says"><b>{n.kind === 'person' ? called(n.id) : n.name}</b><small className={t ? 'tie' : undefined}>{t?.says ?? n.note}</small></span>
            {total > 0 && (
              <span className="bar" aria-hidden="true">
                {n.owns.map((o) => <i key={o.owner} className={`u${o.hue}`} style={{ flexGrow: o.sessions }} title={`${called(o.owner)}: ${o.sessions} ${o.sessions === 1 ? 'session' : 'sessions'}`}>{personName(o.owner).charAt(0)}</i>)}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
