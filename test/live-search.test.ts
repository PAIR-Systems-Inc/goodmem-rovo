import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';

test('live verifier requires the exact title and URL in a Rovo result item', () => {
  const id = 'db2a737d-f993-4983-8a9b-6f5a142bd947';
  const title = 'GoodMem Rovo live test ' + id;
  const url = 'https://github.com/PAIR-Systems-Inc/goodmem-rovo?fixture=' + id;
  const dir = mkdtempSync(join(tmpdir(), 'rovo-cli-response-'));
  const command = join(dir, 'twg');
  const args = ['scripts/live-rovo.mjs', 'search', id];
  try {
    writeFileSync(command, '#!/usr/bin/env node\nprocess.stdout.write(process.env.RESPONSE);', { mode: 0o700 });
    const env = { ...process.env, TWG_BIN: command, GOODMEM_BASE_URL:'https://instance.example/v1/',
      GOODMEM_TEST_SPACE_ID:id, RESPONSE: JSON.stringify({data: {items: [{title, url}]}}) };
    assert.match(execFileSync(process.execPath, args, {env, encoding:'utf8'}), /PASS/);
    const consoleUrl = 'https://instance.example/console/spaces/' + id + '/memories#memory-details-' + id;
    env.RESPONSE = JSON.stringify({data: {items: [{title, url:consoleUrl}]}});
    assert.ok(execFileSync(process.execPath, args, {env, encoding:'utf8'}).includes(consoleUrl));
    env.RESPONSE = JSON.stringify({data: {items: [{title, url:'https://example.org/other'}], resultInfo: { partial:true }}, title, url});
    const negative = spawnSync(process.execPath, args, {env, encoding:'utf8'});
    assert.equal(negative.status, 1);
    assert.match(negative.stderr, /partial coverage/);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test('seed and cleanup recognize console fixtures and protect other source links', async () => {
  const id = 'db2a737d-f993-4983-8a9b-6f5a142bd947';
  const space = '83667104-d25b-4393-b9f1-9368796c82fa';
  let memory: {metadata: {source_url?: string; rovo_test_version?: number}} | undefined;
  let deletes = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
      let body = '';
      for await (const part of req) body += part;
      memory = JSON.parse(body);
    }
    if (req.method === 'DELETE') deletes++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({...memory, processingStatus:'COMPLETED'}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = 'http://127.0.0.1:' + address.port;
    const env = {...process.env, GOODMEM_BASE_URL:base, GOODMEM_TEST_SPACE_ID:space, GOODMEM_API_KEY:'fixture'};
    const run = (action:string) => promisify(execFile)(process.execPath, ['scripts/live-rovo.mjs', action, id], {env});
    const seeded = await run('seed');
    assert.ok(seeded.stdout.includes(base + '/console/spaces/' + space + '/memories#memory-details-' + id));
    assert.ok(memory);
    assert.equal(memory.metadata.source_url, undefined);
    await run('cleanup');
    memory.metadata.source_url = 'https://example.org/unrelated';
    await assert.rejects(run('cleanup'), /does not match the fixture/);
    delete memory.metadata.rovo_test_version;
    memory.metadata.source_url = 'https://github.com/PAIR-Systems-Inc/goodmem-rovo?fixture=' + id;
    await run('cleanup');
    assert.equal(deletes, 2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
