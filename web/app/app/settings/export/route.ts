// Download my data (Settings): sent as it is read, so its size doesn't matter
// to this server. ?transcripts=1 adds the whole transcripts.

import type { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { EXPORT_TABLES } from '@/edition';
import { SUPABASE_KEY, SUPABASE_URL } from '@/lib/supabase';
import { exportLines } from '@/lib/export';
import { DEMO } from '@/lib/demo';
import { me, token } from '@/lib/sf';

export const maxDuration = 300;

export async function GET(req: NextRequest) {
  if (DEMO) return Response.json({ error: 'The preview has no data to download.' }, { status: 404 });
  const person = await me();
  // A refresh midway through a download could no longer set the browser's cookies.
  const db = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { authorization: `Bearer ${await token()}` } },
  });
  const lines = exportLines(person, db, req.nextUrl.searchParams.get('transcripts') === '1', EXPORT_TABLES);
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
