'use client';

import type { Waiting } from '@/lib/sf';
import { Composer, Fate, pretend, Soon, useSent } from './chat';
import { AsksHere, writeHere } from './here';
import { Prompt } from './prompt';

/** Answers a session from the Now page. Once the agent is back at work, the page moves it to Working. here: in the local provider, which knows what it waits on. prompt: what it needs, where that is no question and so may be a prompt. */
export function QuickReply({ session, machine, agent, sample, here, waiting, prompt }: { session: string; machine: string; agent: string; sample: boolean; here: boolean; waiting?: Waiting | null; prompt?: string }) {
  const sent = useSent(session, undefined, sample ? pretend : here ? writeHere(session, waiting) : undefined);
  return (
    <div className="quick">
      {waiting && <AsksHere key={waiting.request} id={session} waiting={waiting} />}
      {sent.notes.map((n) => <div key={n.id} className="quick-sent"><p dir="auto">{n.text}</p><Fate n={n} sent={sent} machine={machine} offline={false} /></div>)}
      <Soon sent={sent}><p className="faint" role="status">{machine} reports what comes of it within a minute.</p></Soon>
      {prompt && !here && <Prompt key={prompt} session={session} agent={agent} sample={sample ? prompt : undefined} later />}
      {waiting?.what !== 'approval' && <Composer session={session} small sent={sent} placeholder={`Answer ${agent}`} />}
    </div>
  );
}
