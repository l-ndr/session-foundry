// The map on the Access page: people and the folders the team shares, what each
// person may do with the sessions in each (as the database answers it,
// app_team_access), one colour a person, and where everything goes on the canvas.

import { personName } from './overlap.ts';

export type Can = 'see' | 'read' | 'steer';
/** A folder in a project, or in none when it is shared through a linked machine. */
export interface Folder { project: string | null; folder: string }
export interface Access {
  /** Some rules look at more than the folder, which a map of folders can't show. */
  depends: boolean;
  /** Folders with fewer sessions, left out. */
  more: number;
  folders: (Folder & { owners: { owner: string; sessions: number }[] })[];
  /** as is the role it comes from. */
  access: (Folder & { who: string; can: Can[]; as: string })[];
}
export const folderId = (f: Folder) => `folder:${f.project ?? ''}/${f.folder}`;
export type Level = 'own' | 'see' | 'read' | 'steer';

/** Six colours that stay apart for colour-blind eyes too; someone past the sixth is grey rather than a second green. */
const HUES = 6;
export const GREY = HUES;
export const hueOf = (email: string) => [...email].reduce((n, c) => n + c.charCodeAt(0), 0) % HUES;

/** Each person's own colour: the one they have everywhere on the site, or the next free one when a teammate has it already. */
export function hues(emails: string[]): Map<string, number> {
  const taken = new Set<number>();
  return new Map([...new Set(emails)].map((e) => {
    let h = hueOf(e);
    for (let i = 0; i < HUES && taken.has(h); i++) h = (h + 1) % HUES;
    if (taken.has(h)) return [e, GREY];
    taken.add(h);
    return [e, h];
  }));
}

export interface Node {
  id: string; kind: 'person' | 'group' | 'folder'; name: string; hue: number; note: string;
  owns: { owner: string; hue: number; sessions: number }[];
  /** Where a person or group stands in the tree: how deep, and who or what is right above. */
  depth: number; under: string | null;
}
export interface Line { from: string; to: string; hue: number; level: Level; says: string }

export interface Person { email: string; note: string; roles: string[]; groups: string[] }
export interface Group { name: string; parent: string | null; leads: string[] }
type Place = Pick<Node, 'id' | 'depth' | 'under'>;

/** A group and the groups it is in, the nearest first. */
export function lineage(groups: { name: string; parent: string | null }[], name: string): string[] {
  const line: string[] = [];
  for (let at: string | null | undefined = name; at && !line.includes(at); at = groups.find((g) => g.name === at)?.parent) line.push(at);
  return line;
}

/** Who stands under whom, as the team's roles have it: Owners, then Admins, then each group with
 * its leads first and the groups inside it, then everyone else. Each person stands in one place, the highest. */
export function tree(people: Person[], groups: Group[]): Place[] {
  const out: Place[] = [];
  const placed = new Set<string>();
  const put = (p: Person, depth: number, under: string | null) => { if (!placed.has(p.email)) { placed.add(p.email); out.push({ id: p.email, depth, under }); } };
  let depth = 0;
  let top: string | null = null;
  for (const role of ['Owner', 'Admin']) {
    const these = people.filter((p) => p.roles.includes(role) && !placed.has(p.email));
    for (const p of these) put(p, depth, top);
    if (these.length) { top = these.at(-1)!.email; depth++; }
  }
  const branch = (g: Group, d: number, under: string | null) => {
    const id = `group:${g.name}`;
    out.push({ id, depth: d, under });
    const inside = people.filter((p) => p.groups.includes(g.name));
    for (const p of [...inside.filter((p) => g.leads.includes(p.email)), ...inside]) put(p, d + 1, id);
    for (const child of groups.filter((x) => x.parent === g.name)) branch(child, d + 1, id);
  };
  for (const g of groups.filter((x) => !x.parent)) branch(g, depth, top);
  for (const p of people) put(p, depth, top);
  return out;
}

const SAYS: Record<Level, string> = { own: 'Only their own', see: 'Sees', read: 'Reads all', steer: 'Steers' };
// A role or a guardrail can allow steering without the transcripts.
const says = (can: Can[]) => SAYS[levelOf(can)] + (can.includes('steer') && !can.includes('read') ? ', no transcripts' : '');
export const levelOf = (can: Can[]): Level => (can.includes('steer') ? 'steer' : can.includes('read') ? 'read' : can.includes('see') ? 'see' : 'own');

export function graph({ access, folders }: Access, people: Person[], groups: Group[], note: (f: Folder, sessions: number) => string,
  until: (who: string, project: string | null, as: string) => string | undefined = () => undefined) {
  const hue = hues([...people.map((p) => p.email), ...folders.flatMap((f) => f.owners.map((o) => o.owner))]);
  const nodes: Node[] = [
    ...tree(people, groups).map((at): Node => {
      const p = people.find((x) => x.email === at.id);
      if (p) return { ...at, kind: 'person', name: personName(p.email), hue: hue.get(p.email)!, note: p.note, owns: [] };
      const g = groups.find((x) => `group:${x.name}` === at.id)!;
      const n = people.filter((x) => x.groups.some((y) => lineage(groups, y).includes(g.name))).length;
      return { ...at, kind: 'group', name: g.name, hue: GREY, owns: [],
        note: g.leads.length ? `Led by ${g.leads.map(personName).join(', ')}` : `${n} ${n === 1 ? 'person' : 'people'}` };
    }),
    ...folders.map((f): Node => ({ id: folderId(f), kind: 'folder', name: f.folder, hue: GREY, depth: 0, under: null,
      note: note(f, f.owners.reduce((sum, o) => sum + o.sessions, 0)), owns: f.owners.map((o) => ({ ...o, hue: hue.get(o.owner)! })) })),
  ];
  const there = new Set(nodes.map((n) => n.id));
  const lines: Line[] = access.filter((a) => there.has(a.who) && there.has(folderId(a))).map((a) => {
    const end = until(a.who, a.project, a.as);
    return { from: a.who, to: folderId(a), hue: hue.get(a.who)!, level: levelOf(a.can), says: says(a.can) + (end ? ` until ${end}` : '') };
  });
  // Their own sessions are always theirs to use, whatever the team lets them do in that folder.
  for (const f of folders) {
    for (const { owner } of f.owners) {
      const to = folderId(f);
      if (there.has(owner) && !lines.some((l) => l.from === owner && l.to === to)) lines.push({ from: owner, to, hue: hue.get(owner)!, level: 'own', says: SAYS.own });
    }
  }
  return { nodes, lines };
}

export interface Box { x: number; y: number; w: number; h: number }
const HEIGHT = { person: 52, group: 46, folder: 82 };
const DEEP = 6; // further in than this, the tree stops stepping right

/** People as a tree on the left, what they reach on the right. */
export function layout(nodes: Node[], width: number): { at: Map<string, Box>; height: number } {
  const wide = width >= 720;
  const pad = wide ? 28 : 12;
  const step = wide ? 40 : 13;
  const inner = width - pad * 2;
  const left = nodes.filter((n) => n.kind !== 'folder');
  const right = nodes.filter((n) => n.kind === 'folder');
  const deepest = Math.min(DEEP, Math.max(0, ...left.map((n) => n.depth)));
  const treeWidth = wide ? Math.min(210 + deepest * step, inner - 330) : Math.floor(inner * 0.53);
  const rightWidth = wide ? 220 : Math.floor(inner * 0.34);
  const tall = (c: Node[], gap: number) => c.reduce((sum, n) => sum + HEIGHT[n.kind], 0) + gap * (c.length - 1);
  const height = Math.max(wide ? 380 : 320, tall(left, 14) + pad * 2, tall(right, 20) + pad * 2);
  const at = new Map<string, Box>();
  const stack = (c: Node[], gap: number, box: (n: Node) => { x: number; w: number }) => {
    let y = (height - tall(c, gap)) / 2;
    for (const n of c) {
      at.set(n.id, { ...box(n), y, h: HEIGHT[n.kind] });
      y += HEIGHT[n.kind] + gap;
    }
  };
  // Right edges line up, so the lines to what people reach all start together.
  stack(left, 14, (n) => { const by = Math.min(DEEP, n.depth) * step; return { x: pad + by, w: treeWidth - by }; });
  const gap = right.length > 1 ? Math.min(56, (height - pad * 2 - tall(right, 0)) / (right.length - 1)) : 0;
  stack(right, gap, () => ({ x: width - pad - rightWidth, w: rightWidth }));
  return { at, height };
}

/** From someone to who is under them: a trunk from their left side, then across to the
 * nearest side. It starts and ends inside the two boxes (drawn over it), wherever they are dragged. */
export function branch(above: Box, below: Box): string {
  const x = Math.min(above.x + 20, Math.max(above.x + 6, below.x - 7));
  const to = Math.min(below.x + below.w - 2, Math.max(below.x + 2, x));
  return `M${x} ${above.y + above.h / 2}V${below.y + below.h / 2}H${to}`;
}

/** A curve between the facing sides of two boxes, wherever they have been dragged to. */
export function curve(a: Box, b: Box): string {
  const right = a.x + a.w / 2 <= b.x + b.w / 2;
  const [x1, x2] = right ? [a.x + a.w, b.x] : [a.x, b.x + b.w];
  const [y1, y2] = [a.y + a.h / 2, b.y + b.h / 2];
  const bend = Math.max(24, Math.abs(x2 - x1) / 2) * (right ? 1 : -1);
  return `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
}
