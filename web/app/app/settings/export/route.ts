// Download my data (Settings): sent as it is read, so its size doesn't matter
// to this server. ?transcripts=1 adds the whole transcripts.

import type { NextRequest } from 'next/server';
import { exportMore } from '@/edition';
import { exportLines } from '@/lib/export';
import { DEMO } from '@/lib/demo';
import { call } from '@/lib/provider';
import { me, token } from '@/lib/sf';

export const maxDuration = 300;

export async function GET(req: NextRequest) {
  if (DEMO) return Response.json({ error: 'The preview has no data to download.' }, { status: 404 });
  const person = await me();
  // Its own for the whole download, which may outlast the request's cookies.
  const as = await token();
  const lines = exportLines(person, (op, input) => call(op, input, as), req.nextUrl.searchParams.get('transcripts') === '1', exportMore({ token: as }));
  const text = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const { value, done } = await lines.next();
        if (done) out.close();
        else out.enqueue(text.encode(value));
      } catch (err) {
        console.error(`Export stopped: ${(err as Error).message}`);
        out.error(err); // the download fails, rather than ending as if it were whole
      }
    },
    async cancel() {
      await lines.return(undefined);
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="session-foundry-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      'cache-control': 'no-store',
    },
  });
}
