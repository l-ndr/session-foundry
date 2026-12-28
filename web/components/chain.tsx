import type { progressOf } from '@/lib/format';

/** A turn drawn as a chain: a node for each step of its plan, up to the one it is on. */
export function Chain({ plan, count }: ReturnType<typeof progressOf>) {
  if (!plan?.length) return <div className="chain open" aria-hidden="true"><i className="doing" /></div>;
  return (
    <div className="chain" role="img" aria-label={`${count} steps done`}>
      {plan.map((p, i) => <i key={i} className={p.state} title={p.text} />)}
    </div>
  );
}
