// What a SKILL.md has to be before it is saved: the provider takes its name and description beside the text. The
// same rules as sf's (checkSkill in session-foundry's tools.ts), in words for this page.

import { SfError } from './provider.ts';

/** name and description from the frontmatter: one line, or a folded or literal block. */
function frontmatter(text: string): { name?: string; description?: string } {
  const lines = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?(\n|$)/.exec(text)?.[1].split(/\r?\n/) ?? [];
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const [, key, rest] = /^(name|description):(.*)$/.exec(lines[i]) ?? [];
    if (!key) continue;
    let value = rest.trim();
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
    } else if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** `name`: the skill it is a change of. */
export function checkSkill(text: string, name?: string): { name: string; description: string } {
  const no = (why: string) => new SfError(why, 400, 'invalid');
  const said = frontmatter(text);
  const is = name ?? said.name;
  if (!is) throw no('A skill starts with frontmatter that names it: ---, name: my-skill, description: When to use it, ---, each on a line of its own.');
  if (said.name && said.name !== is) throw no(`The frontmatter says name: ${said.name}, not ${is}.`);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(is)) throw no(`"${is}" can't be a skill name: use lowercase letters, digits and hyphens, at most 64.`);
  if (['sf-control', 'sf-setup', 'sf-peers'].includes(is)) throw no(`${is} is one of sf's own skills; pick another name.`);
  if (!said.description) throw no('Give the skill a description in its frontmatter (description: when to use it); agents pick skills by it.');
  if (said.description.length > 1024) throw no('The description is longer than 1,024 characters.');
  if (Buffer.byteLength(text) > 256 * 1024) throw no('The skill is larger than 256 KB.');
  return { name: is, description: said.description };
}
