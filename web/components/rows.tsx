// Settings' groups and rows: a name, what it is, and what can be done about it.

export const Group = ({ name, id, children }: { name: string; id?: string; children: React.ReactNode }) => (
  <section id={id} className="set"><h2 className="doc-title">{name}</h2><div>{children}</div></section>
);

export const Row = ({ name, text, children }: { name: string; text: string; children?: React.ReactNode }) => (
  <div className="set-row"><div><h3>{name}</h3><p>{text}</p></div>{children && <div className="set-do">{children}</div>}</div>
);
