import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { Queue } from '@forge/events';
import { graph } from '@forge/teamwork-graph';
import { kvs } from '@forge/kvs';
import { GoodMem, SourceError } from '../src/goodmem';
import { hourly, consume, validateConnection, onConnectionChange } from '../src/index';

const id = 'ed0cce33-2f67-4997-8c0f-c5f38923e33f';
const fields = { instanceUrl: 'https://example.goodmem.ai', spaceId: id, apiKey: 'test-key' };

test('validation reports invalid credentials safely and makes no changes', async t => {
  t.mock.method(GoodMem.prototype, 'list', async () => { throw new SourceError(401); });
  const r = await validateConnection({ configProperties: fields });
  assert.deepEqual(r, { success: false, reasonCode: 'INVALID_CREDENTIALS', message: 'GoodMem rejected the API key.' });
});

for (const connectionId of [id, 'data-source:connection-for/goodmem']) {
  test('Forge lifecycle preserves the graph ID ' + connectionId + ' through sync and disconnect', () =>
    checkLifecycle(connectionId));
}

async function checkLifecycle(connectionId: string) {
  const data = new Map<string, unknown>();
  const secrets = new Map<string, unknown>();
  const jobs: Parameters<typeof consume>[0]['body'][] = [];
  function storage(key: 'get' | 'set' | 'delete' | 'getSecret' | 'setSecret' | 'deleteSecret', map: typeof data) {
    mock.method(kvs, key, async (k: string, v: unknown) => {
      if (key.startsWith('get')) return map.get(k);
      if (key.startsWith('set')) map.set(k, v); else map.delete(k);
    });
  }
  for (const key of ['get', 'set', 'delete'] as const) storage(key, data);
  for (const key of ['getSecret', 'setSecret', 'deleteSecret'] as const) storage(key, secrets);
  mock.method(kvs, 'query', () => {
    let prefix = '';
    return {
      where(_key: string, condition: { values: string[] }) { prefix = condition.values[0]; return this; },
      limit() { return this; },
      async getMany() { return { results: [...data.entries()].filter(([k]) => k.startsWith(prefix)).map(([key,value]) => ({key,value})) }; }
    };
  });
  mock.method(Queue.prototype, 'push', async (event: { body: typeof jobs[number]; concurrency?: {limit: number} }) => {
    if (event.body.kind === 'scan') assert.equal(event.concurrency?.limit, 1);
    jobs.push(event.body);
    return { jobId: 'fixture' };
  });
  const memory = { memoryId: id, spaceId: id, processingStatus: 'COMPLETED', contentType: 'text/plain', createdAt: 1, updatedAt: 2 };
  mock.method(GoodMem.prototype, 'list', async () => ({ memories: [memory] }));
  mock.method(GoodMem.prototype, 'text', async () => 'Synthetic corpus');
  const publish = mock.method(graph, 'setObjects', async (request: {connectionId?: string}) => {
    assert.equal(request.connectionId, connectionId);
    return { success: true, results: { rejected: [] } };
  });
  publish.mock.mockImplementationOnce(async () => ({ success: true, results: { rejected: [{
    key: { entityType: 'atlassian:document', entityId: { id } }, errors: [{ key: 'id', message: 'fixture' }]
  }] } }));
  const run = (body: typeof jobs[number]) => consume({ body, queueName: 'goodmem-sync', jobId: 'fixture', eventId: 'fixture' });
  try {
    assert.deepEqual(await validateConnection({ body: {configProperties: fields} }), {success:true});
    const change = { action:'CREATED' as const, connectionId, configProperties:fields };
    await onConnectionChange(connectionId === id ? change : {body: JSON.stringify(change)});
    const event = jobs.shift()!;
    assert.ok(event.kind === 'scan');
    const localId = event.id;
    if (connectionId === id) {
      assert.equal(localId, id);
      // A configuration persisted before opaque-ID support must still sync.
      const oldConfig = secrets.get('credentials:' + id) as Record<string, unknown>;
      delete oldConfig.connectionId;
    } else {
      assert.match(localId, /^[0-9a-f]{32}$/);
    }
    const retry = await run(event);
    assert.ok(retry, 'partial acceptance must request a retry');
    // The hosted async wrapper measures the serialized retryData with Buffer.byteLength.
    assert.equal(Buffer.byteLength(JSON.stringify(retry.retryOptions.retryData)), 2);
    assert.equal(await run(event), undefined);
    while (jobs.length) await run(jobs.shift()!);
    assert.equal(publish.mock.callCount(), 2);
    assert.equal((data.get('checkpoint:' + localId) as {phase:string}).phase, 'idle');
    assert.ok(!JSON.stringify([...data]).includes(fields.apiKey));
    await hourly();
    await run(jobs.shift()!);
    assert.deepEqual(jobs.shift(), {kind:'scan', id:localId});
    await onConnectionChange({ body:{ action:'DELETED', connectionId } });
    while (jobs.length) await run(jobs.shift()!);
    assert.equal(secrets.size, 0);
    assert.equal(data.size, 0);
  } finally {
    mock.restoreAll();
  }
}
