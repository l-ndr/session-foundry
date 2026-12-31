// Download a document a session wrote: ?path= as the page lists it. The text is
// the copy in the cloud, with secrets removed (cli/native/src/files.rs).

import type { NextRequest } from 'next/server';
import { DEMO } from '@/lib/demo';
import { saidNo } from '@/lib/provider';
import { document, sf } from '@/lib/sf';

const gone = (why: string) => new Response(why, { status: 404 });

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const path = req.nextUrl.searchParams.get('path') ?? '';
  let text: string;
  try {
    text = DEMO ? (await sf('read', { id, path })).text : await document(id, path);
  } catch (err) {
    if (saidNo(err)) return gone(err.message);
    throw err;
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
