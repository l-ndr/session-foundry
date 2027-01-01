import { blocks, spans } from '@/lib/markdown';

const Line = ({ text }: { text: string }) => spans(text).map((s, i) => {
  const said = s.kind === 'code' ? <code key={i}>{s.text}</code> : s.kind === 'b' ? <b key={i}>{s.text}</b> : s.text;
  return s.href ? <a key={i} href={s.href} title={s.href} target="_blank" rel="noopener noreferrer">{said}</a> : said;
});

/** What an agent wrote, with its lists and code drawn as such. Each part reads the way its own language does; code always left to right. */
export function Prose({ text }: { text: string }) {
  return (
    <div className="prose">
      {blocks(text).map((b, i) => {
        switch (b.kind) {
          case 'h': return <h3 key={i} dir="auto"><Line text={b.text} /></h3>;
          case 'code': return <pre key={i} tabIndex={0}>{b.text}</pre>;
          case 'ul': return <ul key={i} dir="auto">{b.items.map((t, k) => <li key={k}><Line text={t} /></li>)}</ul>;
          case 'ol': return <ol key={i} dir="auto">{b.items.map((t, k) => <li key={k}><Line text={t} /></li>)}</ol>;
          case 'hr': return <hr key={i} />;
          case 'table': return (
            <div key={i} className="scroll" tabIndex={0}><table>
              <thead><tr>{b.rows[0].map((c, k) => <th key={k} dir="auto"><Line text={c} /></th>)}</tr></thead>
              <tbody>{b.rows.slice(1).map((r, n) => <tr key={n}>{r.map((c, k) => <td key={k} dir="auto"><Line text={c} /></td>)}</tr>)}</tbody>
            </table></div>
          );
          default: return <p key={i} dir="auto"><Line text={b.text} /></p>;
        }
      })}
    </div>
  );
}
