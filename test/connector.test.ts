import assert from 'node:assert/strict';
import test from 'node:test';
import type { types } from '@forge/teamwork-graph';
import { configFrom, GoodMem, SourceError, textBytes, type Memory, type Page } from '../src/goodmem';
import { documentFor } from '../src/document';
import { begin, step, type Entry, type Inventory, type Progress, type Publisher } from '../src/sync';

const config = configFrom({ instanceUrl: 'https://demo.example/v1/', spaceId: '00000000-0000-4000-8000-000000000001', apiKey: 'fixture' });
const memory: Memory = { memoryId: '00000000-0000-4000-8000-000000000002', spaceId: config.spaceId,
  processingStatus: 'COMPLETED', contentType: 'text/plain', createdAt: 1712016000000, updatedAt: 1712016000200,
  metadata: { title: 'Project handbook', source_url: 'https://example.org/handbook' } };
const second = { ...memory, memoryId: '00000000-0000-4000-8000-000000000003' };
const missingResource = () => Response.json({ status: 404, error: 'Resource not found', timestamp: Date.now() }, { status: 404 });

function fixture() {
  const known = new Map<string, Entry>();
  const docs = new Map<string, types.DocumentObject>();
  const inventory: Inventory = {
    get: async id => known.get(id),
    remember: async entries => { for (const e of entries) known.set(e.id, e); },
    page: async () => ({ entries: [...known.values()] }),
    forget: async ids => { for (const id of ids) known.delete(id); }
  };
  const publisher: Publisher = {
    put: async items => { for (const d of items) docs.set(d.id, d); },
    remove: async ids => { for (const id of ids) docs.delete(id); }
  };
  const available = new Map([[memory.memoryId, memory], [second.memoryId, second]]);
  let pages: Page[] = [{ memories: [memory], nextToken: 'opaque' }, { memories: [second] }];
  const source = new GoodMem(config, async (url, init) => {
    const u = new URL(url);
    assert.equal(init.headers?.['X-API-Key'], 'fixture');
    assert.equal(init.redirect, 'error');
    if (u.pathname.endsWith('/content')) {
      assert.equal(init.headers?.Range, 'bytes=0-' + (textBytes - 1));
      return new Response('A test passage', { status: 206 });
    }
    if (u.pathname.endsWith('/memories')) {
      assert.equal(u.searchParams.get('statusFilter'), 'COMPLETED');
      assert.equal(u.searchParams.get('includeContent'), 'false');
      return Response.json(pages[u.searchParams.has('nextToken') ? 1 : 0]);
    }
    const m = available.get(u.pathname.split('/').pop()!);
    return m ? Response.json(m) : missingResource();
  });
  const runStep = (p: Progress) => step(source, inventory, publisher, p);
  async function fullScan() {
    let p = begin('config-v1');
    while (p.phase !== 'idle') p = await runStep(p);
  }
  return { source, inventory, publisher, known, docs, available, runStep, fullScan,
    setPages: (v: Page[]) => { pages = v; } };
}

test('opaque pagination creates workspace-visible documents, then edits, omissions and deletions converge', async () => {
  const f = fixture();
  await f.fullScan();
  assert.equal(f.docs.size, 2);
  const original = [...f.docs.values()][0];
  assert.equal(original.url, 'https://example.org/handbook');
  assert.equal(original['atlassian:document'].content.text, 'A test passage');
  assert.equal(original['atlassian:document'].type.category, 'DOCUMENT');
  assert.deepEqual(original.permissions, [{ accessControls: [{ principals: [{ type: 'ATLASSIAN_WORKSPACE' }] }] }]);
  const changed = { ...memory, updatedAt: memory.updatedAt + 1, metadata: { title: 'Edited handbook' } };
  f.available.set(memory.memoryId, changed);
  f.setPages([{ memories: [changed] }]);
  await f.fullScan();
  assert.equal(f.docs.get(original.id)?.displayName, 'Edited handbook');
  assert.equal(f.docs.size, 2, 'pagination drift does not remove a still-visible memory');
  f.available.delete(second.memoryId);
  await f.fullScan();
  assert.equal(f.docs.size, 1);
  assert.equal(f.known.size, 1);
});

test('a partial graph write can be retried even if the source disappears between attempts', async () => {
  const f = fixture();
  const p = begin('v1');
  const put = f.publisher.put;
  f.publisher.put = async docs => { await put(docs); throw Error('partial rejection'); };
  await assert.rejects(f.runStep(p), /partial rejection/);
  assert.equal(f.known.size, 1);
  f.publisher.put = put;
  f.setPages([{ memories: [] }]);
  f.available.clear();
  const next = await f.runStep(p);
  assert.equal((await f.runStep(next)).phase, 'idle');
  assert.equal(f.docs.size, 0);
});

test('a subsequent full scan does not upload unchanged documents again', async () => {
  const f = fixture();
  await f.fullScan();
  f.publisher.put = async () => { throw new Error('unexpected graph write'); };
  await f.fullScan();
  assert.equal(f.docs.size, 2);
});

test('failure or malformed source pages never trigger a sweep', async () => {
  const f = fixture();
  await f.fullScan();
  for (const result of [new Response(null, { status: 503 }), Response.json({}),
      Response.json({ memories: [{ ...memory, spaceId: second.memoryId }] })]) {
    const source = new GoodMem(config, async () => result);
    await assert.rejects(step(source, f.inventory, f.publisher, begin('v1')));
  }
  assert.equal(f.docs.size, 2);
});

test('an expired source cursor restarts the listing and a missing space removes even objects seen earlier', async () => {
  const f = fixture();
  const p = await f.runStep(begin('v1'));
  const staleCursor = new GoodMem(config, async () => new Response(null, { status: 400 }));
  assert.notEqual((await step(staleCursor, f.inventory, f.publisher, p)).scan, p.scan);
  const missing = new GoodMem(config, async () => missingResource());
  const sweep = await step(missing, f.inventory, f.publisher, p);
  assert.equal((await step(missing, f.inventory, f.publisher, sweep)).phase, 'idle');
  assert.equal(f.docs.size, 0);
});

test('a gateway 404 cannot erase a space or an individual search result', async () => {
  const f = fixture();
  await f.fullScan();
  const gateway = new GoodMem(config, async () => new Response('Route unavailable', { status: 404 }));
  await assert.rejects(step(gateway, f.inventory, f.publisher, begin('v1')), SourceError);
  f.setPages([{ memories: [] }]);
  const prune = await f.runStep(begin('v1'));
  await assert.rejects(step(gateway, f.inventory, f.publisher, prune), SourceError);
  assert.equal(f.docs.size, 2);
});

test('pruning waits for delete acknowledgement and preserves the next inventory cursor', async () => {
  const f = fixture();
  await f.fullScan();
  f.setPages([{ memories: [] }]);
  f.available.clear();
  const p = await f.runStep(begin('v1'));
  f.publisher.remove = async () => { throw Error('delete failed'); };
  await assert.rejects(f.runStep(p), /delete failed/);
  assert.equal(f.known.size, 2);
  f.inventory.page = async () => ({ entries: [], cursor: 'next-inventory-page' });
  assert.equal((await f.runStep(p)).cursor, 'next-inventory-page');
});

test('a changed space gets distinct object IDs and removes prior-scope objects', async () => {
  const f = fixture();
  await f.fullScan();
  const newConfig = { ...config, spaceId: second.memoryId };
  const source = new GoodMem(newConfig, async () => Response.json({ memories: [] }));
  const oldId = documentFor(config, memory, '').id;
  assert.notEqual(documentFor(newConfig, { ...memory, spaceId: second.memoryId }, '').id, oldId);
  let p = begin('v2');
  while (p.phase !== 'idle') p = await step(source, f.inventory, f.publisher, p);
  assert.equal(f.docs.size, 0);
});

test('binary and reference-only memories use supplied extracted text or descriptive metadata', async () => {
  const source = new GoodMem(config, async () => { throw Error('unexpected outbound fetch'); });
  const pdf = { ...memory, contentType: 'application/pdf', metadata: { title: 'Manual', extracted_text: 'x'.repeat(textBytes + 20) } };
  assert.equal(Buffer.byteLength(await source.text(pdf)), textBytes);
  assert.equal(await source.text({ ...pdf, metadata: {} }), '');
  const ref = { ...memory, originalContentRef: 's3://bucket/key' };
  assert.equal(await source.text(ref), '');
  const doc = documentFor(config, { ...ref, metadata: { filename: 'manual.pdf', description: 'Field manual' } }, '');
  assert.equal(doc.displayName, 'manual.pdf');
  assert.equal(doc['atlassian:document'].content.text, 'Field manual');
  assert.match(doc.url, /\/console\/spaces\//);
});

test('secrets in URLs are rejected and signed source links fall back to the console', () => {
  for (const url of ['http://host', 'https://user:pass@host', 'https://host?token=test', 'https://host#key']) {
    assert.throws(() => configFrom({ ...config, instanceUrl: url }));
  }
  assert.throws(() => configFrom({ ...config, spaceId: '../other' }));
  const doc = documentFor(config, { ...memory, metadata: { source_url: 'https://example.org/?X-Amz-Signature=test' } }, 'First line\nBody');
  assert.match(doc.url, /\/console\/spaces\//);
  assert.equal(doc.displayName, 'First line');
});

test('a source outage during stale-object verification preserves the published document', async () => {
  const f = fixture();
  await f.fullScan();
  f.setPages([{ memories: [] }]);
  const p = await f.runStep(begin('v1'));
  const source = new GoodMem(config, async () => new Response(null, { status: 500 }));
  await assert.rejects(step(source, f.inventory, f.publisher, p), SourceError);
  assert.equal(f.docs.size, 2);
});
