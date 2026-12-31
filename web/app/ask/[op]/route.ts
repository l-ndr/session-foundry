import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import { relay } from '@/lib/relay';
import { accessIn } from '@/lib/session';

export const POST = async (req: NextRequest, { params }: { params: Promise<{ op: string }> }) => relay(req, (await params).op, accessIn(await cookies()));
