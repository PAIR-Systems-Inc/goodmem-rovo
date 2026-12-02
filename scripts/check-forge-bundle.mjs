import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// npm exec puts the pinned CLI's .bin directory on PATH. Resolve its own bundler
// so this check runs the deployment compiler without registering or uploading an app.
const cliPackage = process.env.PATH.split(delimiter)
  .map(dir => join(dirname(dir), '@forge/cli/package.json')).find(existsSync);
assert.ok(cliPackage, 'Run npm run test:bundle to load the Forge CLI.');
const cli = createRequire(cliPackage);
const { getEntryPoints, getNodeBundler, getWrapperProvider } =
  await import(pathToFileURL(cli.resolve('@forge/bundler')));
const manifest = cli('yaml').parse(await readFile('manifest.template.yml', 'utf8'));
const handlers = manifest.modules.function.map(({ handler }) => {
  const dot = handler.lastIndexOf('.');
  return { module: handler.slice(0, dot), name: handler.slice(dot + 1) };
});
const bundler = getNodeBundler(console, getWrapperProvider({}), { readConfig: async () => manifest });
const bundle = await bundler.bundle({ appDirectory: process.cwd(), entryPoints: getEntryPoints(handlers) });
try {
  for (const handler of handlers) {
    const compiled = cli(join(bundle.outputDir, handler.module + '.cjs'));
    assert.equal(typeof compiled[handler.name], 'function', 'Missing handler ' + handler.name);
  }
  assert.ok(bundle.additionalOutputs.has('__forge__.cjs'), 'Missing Forge runtime loader');
  console.log('Forge packaged the runtime and all ' + handlers.length + ' manifest handlers.');
} finally {
  await rm(bundle.outputDir, { recursive: true, force: true });
}
