'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { sf, SfError } from '@/lib/sf';

// Changes to the saved skills, through the provider, which takes secrets out of the text before it is stored.

export type Saved = { error?: string };

const field = (form: FormData, name: string) => String(form.get(name) ?? '');

export async function saveSkill(_: Saved, form: FormData): Promise<Saved> {
  const name = field(form, 'name');
  let saved;
  try {
    // A form sends its lines ending as Windows does.
    saved = await sf('skills_save', { text: field(form, 'text').replaceAll('\r\n', '\n'), ...(name && { name, revision: field(form, 'revision') }) });
  } catch (err) {
    if (err instanceof SfError) return { error: err.message };
    throw err;
  }
  revalidatePath('/app/skills', 'layout');
  redirect(`/app/skills/${saved.name}${saved.redacted ? '?redacted' : ''}`);
}

export async function removeSkill(form: FormData) {
  await sf('skills_rm', { name: field(form, 'name') });
  revalidatePath('/app/skills', 'layout');
  redirect('/app/skills');
}

export async function restoreSkill(form: FormData) {
  await sf('skills_restore', { name: field(form, 'name') });
  revalidatePath('/app/skills', 'layout');
}
