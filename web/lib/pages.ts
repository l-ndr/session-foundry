// A project can lower Supabase's usual 1,000-row cap. Ask for the count on
// the first page, then advance by the number actually returned. Each caller
// orders by a unique column last so ties are stable across pages.
const PAGE = 1000;

type Query<T> = (from: number, to: number, options: { count?: 'exact' }) => PromiseLike<{
  data: T[] | null;
  count?: number | null;
  error: { message: string; code?: string } | null;
}>;

export async function* pages<T>(page: Query<T>): AsyncGenerator<T[]> {
  let from = 0;
  let total = Infinity;
  while (from < total) {
    const { data, error, count } = await page(from, from + PAGE - 1, from ? {} : { count: 'exact' });
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
    if (!data) throw new Error('Missing page of results');
    if (!from && count != null) total = count;
    if (!data.length) {
      if (Number.isFinite(total) && from < total) throw new Error('Results changed while reading. Try again.');
      return;
    }
    yield data;
    from += data.length;
  }
}

export async function allRows<T>(page: Query<T>): Promise<T[]> {
  const rows: T[] = [];
  for await (const data of pages(page)) rows.push(...data);
  return rows;
}
