import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate } from '@forge/manifest';

test('the install template passes the Forge manifest validator after registration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'goodmem-rovo-manifest-'));
  try {
    const template = await readFile('manifest.template.yml', 'utf8');
    const path = join(dir, 'manifest.yml');
    await cp('src', join(dir, 'src'), { recursive: true });
    await writeFile(path, template + '\n  id: ari:cloud:ecosystem::app/00000000-0000-4000-8000-000000000001\n');
    const result = await validate(false, path);
    assert.ok(result.success, JSON.stringify(result.errors));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
