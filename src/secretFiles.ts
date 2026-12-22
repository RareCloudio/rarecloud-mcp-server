// Where the stdio server saves a credential instead of printing it:
// ~/.rarecloud/secrets, a directory only this user can read (on Windows the
// permissions of the user profile apply). Nothing is deleted automatically: a
// kubeconfig or a VPN file may be in use for months.

import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const PART_MAX = 40;

/**
 * Creates (or checks) ~/.rarecloud/secrets and returns its path. Either part
 * being a symlink is refused, because the files would land somewhere else; a
 * directory that is already there is set back to 0700. Called before a tool
 * that creates something runs, so a bad directory stops it in time.
 */
export async function prepareSecretDir(): Promise<string> {
  const home = homedir();
  // Node returns HOME as it is, and a relative one would put the files in the folder the server runs in.
  if (!isAbsolute(home)) throw new Error(`the home directory "${home}" is not an absolute path`);
  const root = join(home, '.rarecloud');
  const dir = join(root, 'secrets');
  for (const part of [root, dir]) {
    try {
      await mkdir(part, { mode: DIR_MODE });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const st = await lstat(part);
    if (st.isSymbolicLink()) throw new Error(`${part} is a symlink; secrets are never written through one`);
    if (!st.isDirectory()) throw new Error(`${part} is not a directory`);
    await chmod(part, DIR_MODE);
  }
  return dir;
}

/** One part of a file name: letters, digits, `-` and `_` only, at most 40 characters, never empty. */
function safePart(value: string, whenEmpty: string): string {
  const s = value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+/, '').slice(0, PART_MAX).replace(/-+$/, '');
  return s === '' ? whenEmpty : s;
}

/** The current UTC time as yyyymmddHHMMss. */
function timestamp(): string {
  return new Date().toISOString().replace(/\D/g, '').slice(0, 14);
}

/**
 * Writes one credential file and returns its path. The file is always a new one
 * (`wx`), readable by this user only, and a write that fails half way is removed.
 */
export async function writeSecretFile(kind: string, resource: string, ext: string, content: string): Promise<string> {
  const dir = await prepareSecretDir();
  const name =
    `${safePart(kind, 'secret')}-${safePart(resource, 'none')}-${timestamp()}-` +
    `${randomBytes(4).toString('hex')}.${safePart(ext, 'txt')}`;
  const path = join(dir, name);
  const file = await open(path, 'wx', FILE_MODE);
  try {
    await file.writeFile(content, 'utf8');
    await file.close();
  } catch (e) {
    await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw e;
  }
  return path;
}
