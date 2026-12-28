'use client';

import { useState } from 'react';
import { Icon } from './icons';

/** A button that copies text and says so for a moment. */
export function CopyButton({ text, label = 'Copy', className = 'button', iconOnly }: { text: string; label?: string; className?: string; iconOnly?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 2000);
        } catch {
          window.prompt('Copy this', text);
        }
      }}
    >
      <Icon name={done ? 'check' : 'copy'} />
      <span aria-live="polite" className={iconOnly ? 'sr' : undefined}>{done ? 'Copied' : label}</span>
    </button>
  );
}

/** A command or snippet with a Copy button beside it. */
export function Command({ text, prompt = true }: { text: string; prompt?: boolean }) {
  return (
    <div className="cmd-row">
      <code className="cmd">{prompt && <span className="d">$ </span>}{text}</code>
      <CopyButton text={text} label="Copy" className="button sm icon-btn" iconOnly />
    </div>
  );
}
