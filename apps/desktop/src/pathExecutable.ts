import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';

export async function findPathExecutable(name: string, excludedRoot?: string): Promise<string | undefined> {
  const filename = process.platform === 'win32' ? `${name}.exe` : name;
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const folder = entry.replace(/^"|"$/g, '');
    if (!isAbsolute(folder)) continue;
    try {
      const path = await realpath(join(folder, filename));
      if (excludedRoot) {
        const fromRoot = relative(excludedRoot, path);
        if (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)) continue;
      }
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      if (error == null || typeof error !== 'object' || !('code' in error)
        || !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) throw error;
    }
  }
  return undefined;
}
