import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const result = await build({
  entryPoints: [fileURLToPath(new URL('./runner.ts', import.meta.url))],
  alias: { vscode: fileURLToPath(new URL('../../src/test/vscodeMock.ts', import.meta.url)) },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  write: false,
});
const { main } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`);
try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`评测失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
