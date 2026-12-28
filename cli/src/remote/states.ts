import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeStateDir, sfStateDir, writeJson } from '../util.js';

/**
 * The states of sessions this machine's daemon hosts, as it last wrote them
 * (hosted.json). In a module of its own so sf ls can read them without
 * loading the service that hosts them.
 */

export interface LocalState {
  state: string;
  at: string;
}

/** Past this a state says nothing about now, and its record goes. */
const KEEP_MS = 7 * 86_400_000;

function hostedStateFile() {
  return path.join(sfStateDir(), 'hosted.json');
}

/** Session states this machine's daemon reported, by cloud session id. */
export function loadLocalStates(): Record<string, LocalState> {
  try {
    return JSON.parse(readFileSync(hostedStateFile(), 'utf8'));
  } catch {
    return {};
  }
}

/** Adds what just changed. */
export function saveLocalStates(changed: Record<string, LocalState>) {
  const kept = Object.entries({ ...loadLocalStates(), ...changed }).filter(([, st]) => Date.now() - Date.parse(st.at) < KEEP_MS);
  makeStateDir();
  writeJson(hostedStateFile(), Object.fromEntries(kept));
}
