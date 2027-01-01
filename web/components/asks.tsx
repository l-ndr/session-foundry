'use client';

import type { ReactNode } from 'react';
import type { Waiting } from '@/lib/sf';

export type Decision = 'allow' | 'always' | 'deny';

/** What a session waits on, word for word, and the buttons that allow or refuse it. A question is answered in the box below it. */
export function Asks({ waiting, busy, bad, decide }: { waiting: Pick<Waiting, 'what' | 'text'>; busy: boolean; bad?: ReactNode; decide: (d: Decision) => void }) {
  return (
    <div className="asks" role="group" aria-label="It waits for you">
      <p>{waiting.what === 'approval' ? 'May it do this?' : 'It asks'}</p>
      <pre dir="auto" tabIndex={0}>{waiting.text.replace(/^( *)--always allows: /gm, '$1for this session: ')}</pre>
      {waiting.what === 'approval' && (
        <div className="row">
          <button type="button" className="button sm primary" disabled={busy} onClick={() => decide('allow')}>Allow</button>
          <button type="button" className="button sm" disabled={busy} onClick={() => decide('always')}>Allow for this session</button>
          <button type="button" className="button sm" disabled={busy} onClick={() => decide('deny')}>Refuse</button>
        </div>
      )}
      {bad}
    </div>
  );
}
