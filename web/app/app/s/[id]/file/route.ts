// Download a document a session wrote: ?path= as the page lists it. The text is
// the copy in the cloud, with secrets removed (cli/native/src/files.rs).

import type { NextRequest } from 'next/server';
import { DEMO } from '@/lib/demo';
import { sfOr } from '@/lib/sf';
import { fileText, MAX_DOCUMENT } from '@/lib/stored';
import { supabase } from '@/lib/supabase';

const gone = (why: string) => new Response(why, { status: 404 });

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const path = req.nextUrl.searchParams.get('path') ?? '';
  let text: string;
  if (DEMO) {
    const doc = await sfOr('read', { id, path });
    if ('error' in doc) return gone(doc.error);
    text = doc.text;
  } else {
    const { data } = await (await supabase()).from('sf_files').select('name').eq('session_id', id).eq('path', path).limit(1);
    if (!data?.length) return gone('That document is gone.');
    // sf-api, not Storage: it also decides about a teammate's session, and logs it.
    const got = await sfOr('storage_links', { id, file: data[0].name });
    if ('error' in got) return gone(got.error);
    // As it is stored: it is compressed already, and nothing on the way should undo or redo that.
    const res = await fetch(got.links[0], { cache: 'no-store', headers: { 'accept-encoding': 'identity' } });
    if (!res.ok) return gone('That document is not in the cloud.');
    try {
      text = fileText(Buffer.from(await res.arrayBuffer()), MAX_DOCUMENT);
    } catch (err) {
      return gone(`That document can't be read: ${(err as Error).message}.`);
    }
  }
  const name = path.split(/[\\/]/).pop() || 'document.txt';
  return new Response(text, {
    headers: {
      // Always saved, never shown: a page an agent wrote must not run as part of this site.
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      'cache-control': 'no-store',
    },
  });
}
