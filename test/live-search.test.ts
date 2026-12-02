import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    const env = { ...process.env, TWG_BIN: command, RESPONSE: JSON.stringify({data: {items: [{title, url}]}}) };
    assert.match(execFileSync(process.execPath, args, {env, encoding:'utf8'}), /PASS/);
    env.RESPONSE = JSON.stringify({data: {items: [{title, url:'https://example.org/other'}], resultInfo: { partial:true }}, title, url});
    const negative = spawnSync(process.execPath, args, {env, encoding:'utf8'});
    assert.equal(negative.status, 1);
    assert.match(negative.stderr, /partial coverage/);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});
