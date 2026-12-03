import {lstatSync, readFileSync, writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';

export type Choices = Record<string,string>;
const ioKey = 'HUB_PLATFORM_IO';

export function childEnvironment(io?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toUpperCase() !== ioKey));
  if (io) env[ioKey] = io;
  return env;
}

function ioDir() {
  const dir = process.env[ioKey];
  if (!dir || !isAbsolute(dir) || !lstatSync(dir).isDirectory()) throw Error('Platform generation requires explicit candidate activation context');
  return dir;
}

export function parseObject(bytes: Buffer): Record<string,any> {
  try {
    const value = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Do not echo malformed private data. */ }
  throw Error('Invalid platform state JSON');
}

export function validateChoices(value: unknown): Choices {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid platform selection list');
  const choices: Choices = Object.create(null);
  for (const [path, id] of Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)) {
    const parts = path.split('/');
    if (parts.length<4 || !parts.every(p=>/^[A-Za-z0-9_+-][A-Za-z0-9_.+-]*$/.test(p) && !p.endsWith('.')) || !path.endsWith('.jar') || typeof id !== 'string') throw Error('Invalid platform selection');
    let ids: unknown;
    try { ids = JSON.parse(id); } catch { throw Error('Invalid platform file identity'); }
    const key = (s: unknown) => typeof s==='string' && /^[A-Za-z0-9]{1,64}$/.test(s);
    const cf = (s: unknown) => typeof s==='number' && Number.isSafeInteger(s) && s>0;
    if (!Array.isArray(ids) || JSON.stringify(ids)!==id || !(
      // An author marker remembers only the path to reprobe, never a URL or proof of availability.
      (ids.length===1 && ids[0]==='maven') ||
      (ids.length===3 && ids[0]==='curseforge' && cf(ids[1]) && cf(ids[2])) ||
      (ids.length===4 && ids[0]==='modrinth' && key(ids[1]) && key(ids[2]) && typeof ids[3]==='string' && /^[^\x00-\x1f\x7f\\/]+\.jar$/.test(ids[3]))
    )) throw Error('Invalid platform file identity');
    choices[path] = id;
  }
  return choices;
}

export function readPlatformHistory(): Choices {
  return validateChoices(parseObject(readFileSync(join(ioDir(),'history.json'))));
}

export function writePlatformSelections(choices: Choices): void {
  writeFileSync(join(ioDir(),'choices.json'),JSON.stringify(validateChoices(choices)),{flag:'wx',mode:0o600});
}
