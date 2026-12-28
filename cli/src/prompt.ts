import { createInterface } from 'node:readline/promises';

export async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error(`"${question}" needs an answer, but there is no terminal to ask in.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`${question} `)).trim();
  } finally {
    rl.close();
  }
}

export async function confirm(question: string, def = false): Promise<boolean> {
  if (!process.stdin.isTTY) return def;
  const a = await ask(`${question} ${def ? '[Y/n]' : '[y/N]'}`);
  return a ? /^y(es)?$/i.test(a) : def;
}

/** Reads a line without echoing it. */
export function askSecret(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) throw new Error(`"${question}" needs an answer, but there is no terminal to ask in.`);
  process.stdout.write(question + ' ');
  return new Promise((resolve, reject) => {
    let value = '';
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          finish();
          return resolve(value);
        }
        if (ch === '\u0003') {
          finish();
          return reject(new Error('cancelled'));
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    const finish = () => {
      input.setRawMode(false);
      input.pause();
      input.off('data', onData);
      process.stdout.write('\n');
    };
    input.on('data', onData);
  });
}
