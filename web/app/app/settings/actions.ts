'use server';

import { revalidatePath } from 'next/cache';
import { createToken, remove, tokenName } from '@/lib/trust';

export type Made = { token?: string; name?: string; error?: string };

export async function makeToken(_: Made, form: FormData): Promise<Made> {
  const name = tokenName(String(form.get('name') ?? ''));
  if (!name) return { error: 'Give the token a name, such as the script or machine that will use it.' };
  try {
    const token = await createToken(name);
    revalidatePath('/app/settings');
    return { token, name };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export async function dropBrowser(form: FormData) {
  await remove('browser', String(form.get('id')));
  revalidatePath('/app/settings');
}

export async function dropToken(form: FormData) {
  await remove('token', String(form.get('id')));
  revalidatePath('/app/settings');
}
