'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { here } from '@/lib/sf';

export type Did = { id?: string; says?: string; error?: string };

/** A button of the local provider: runs the command on this computer, then shows every page as it is now. */
export async function act(command: string, given: Record<string, unknown>): Promise<Did> {
  try {
    const did = await here(command, given);
    revalidatePath('/app', 'layout');
    return did;
  } catch (err) {
    unstable_rethrow(err);
    return { error: (err as Error).message };
  }
}

export interface Deleted { id: string; title?: string; trashedAt: string }

/** What was deleted in the last week. */
export const deleted = async (): Promise<Deleted[]> => here('restore', {});
