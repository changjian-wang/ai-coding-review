import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));
if (process.argv.includes('--package')) {
  await copyFile(join(root, '..', '..', 'LICENSE'), join(root, 'dist', 'LICENSE'));
  const { packager } = await import('@electron/packager');
  const { flipFuses, FuseVersion, FuseV1Options, FuseState, getCurrentFuseWire } = await import('@electron/fuses');
  const paths = await packager({
    dir: root,
    name: 'Review Studio',
    platform: 'win32',
    arch: 'x64',
    out: join(root, 'out'),
    overwrite: true,
    asar: false,
    prune: true,
    ignore: [/^\/src(?:\/|$)/, /^\/out(?:\/|$)/, /^\/build\.mjs$/, /^\/tsconfig\.json$/],
  });
  for (const path of paths) {
    const executable = join(path, 'Review Studio.exe');
    await flipFuses(executable, { version: FuseVersion.V1, [FuseV1Options.RunAsNode]: false });
    const wire = await getCurrentFuseWire(executable);
    if (wire[FuseV1Options.RunAsNode] !== FuseState.DISABLE) throw new Error('The desktop Node entrypoint could not be disabled.');
  }
  console.log(paths.join('\n'));
} else {
  await build({
    entryPoints: [join(root, 'src', 'main.ts')],
    outfile: join(root, 'dist', 'main.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    target: 'node22',
  });
  await build({
    entryPoints: [join(root, 'src', 'preload.ts')],
    outfile: join(root, 'dist', 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    target: 'node22',
  });
  const renderer = join(root, 'dist', 'renderer');
  await mkdir(renderer, { recursive: true });
  await Promise.all(['index.html', 'app.js', 'styles.css'].map((file) =>
    copyFile(join(root, '..', '..', 'docs', 'prototypes', 'review-research', file), join(renderer, file)),
  ));
}
