'use client';

import { Link } from '@/components/link';
import { useActionState, useState } from 'react';
import { saveSkill, type Saved } from './actions';

/**
 * A SKILL.md to write. The text and the version it started from are kept here: the page
 * reads itself again every minute, and must neither undo what was typed nor pass off a
 * version saved meanwhile as the one it was typed over, which the provider refuses.
 */
export function Editor({ name, text, revision, back }: { name?: string; text: string; revision?: string; back: string }) {
  const [typed, setTyped] = useState(text);
  const [from] = useState(revision);
  const [saved, act, busy] = useActionState<Saved, FormData>(saveSkill, {});
  return (
    <form action={act} className="skill-edit">
      <label htmlFor="skill-text">SKILL.md</label>
      <textarea id="skill-text" name="text" className="input" value={typed} onChange={(e) => setTyped(e.target.value)} spellCheck={false} autoCapitalize="off" required />
      {name && <input type="hidden" name="name" value={name} />}
      {from && <input type="hidden" name="revision" value={from} />}
      {saved.error && <p role="alert" className="alert">{saved.error}</p>}
      <div className="row">
        <button className="button primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        <Link href={back} className="button">Cancel</Link>
      </div>
    </form>
  );
}
