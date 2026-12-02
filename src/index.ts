import { createHash, randomUUID } from 'node:crypto';
import { fetch } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { Queue, InvocationError, InvocationErrorCode, type AsyncEvent } from '@forge/events';
import { graph, type types } from '@forge/teamwork-graph';
import { configFrom, GoodMem, pageSize, SourceError, uuid, type Config } from './goodmem';
import { begin, step, type Entry, type Inventory, type Progress, type Publisher } from './sync';

type Form = Record<string, unknown>;
type Change = { action: 'CREATED' | 'UPDATED' | 'DELETED'; connectionId: string; configProperties?: Form };
type Payload<T> = T | { body: T | string };
type Job = { kind: 'scan'; id: string } | { kind: 'discover'; cursor?: string };
type Connection = Config & { revision: string; connectionId?: string };
const queue = new Queue<Job>({ key: 'goodmem-sync' });
const registry = 'connection:';
const secret = (id: string) => 'credentials:' + id;
const checkpoint = (id: string) => 'checkpoint:' + id;
function unwrap<T extends object>(input: Payload<T>): T {
  if (!('body' in input)) return input;
  if (typeof input.body !== 'string') return input.body;
  try {
    return JSON.parse(input.body);
  } catch {
    throw new Error('Invalid JSON in connector event body.');
  }
}

export async function validateConnection(event: Payload<{ configProperties: Form }>): Promise<types.ValidateConnectionResponse> {
  try {
    const config = configFrom(unwrap(event).configProperties);
    await new GoodMem(config, fetch).list(undefined, 1);
    console.info('GoodMem connection validated');
    return { success: true };
  } catch (err) {
    const status = err instanceof SourceError ? err.status : undefined;
    console.warn('GoodMem connection validation failed', { goodmemStatus: status });
    if (status === 401) return { success: false, reasonCode: 'INVALID_CREDENTIALS', message: 'GoodMem rejected the API key.' };
    if (status === 403) return { success: false, reasonCode: 'INSUFFICIENT_PERMISSIONS', message: 'The API key cannot list memories in this GoodMem space.' };
    return { success: false, reasonCode: 'INVALID_CONFIGURATION', message: 'Unable to read the space. Check the instance URL, Forge egress permission, space UUID, and key.' };
  }
}

function enqueue(id: string) {
  return queue.push({ body: { kind: 'scan', id }, concurrency: { key: 'sync-' + id, limit: 1 } });
}

export async function onConnectionChange(event: Payload<Change>) {
  const change = unwrap(event);
  const connectionId = change?.connectionId;
  if (typeof connectionId !== 'string' || !connectionId.trim()) {
    throw new Error('Missing string connectionId in Forge connection event (body type: ' +
      typeof change + ', action type: ' + typeof change?.action + ', ID type: ' + typeof connectionId + ').');
  }
  // Existing UUID-based installations keep their storage and queue keys. Other
  // platform IDs are opaque and can contain characters unsuitable for those keys.
  const id = uuid.test(connectionId) ? connectionId : createHash('sha256').update(connectionId).digest('hex').slice(0, 32);
  if (change.action === 'DELETED') {
    await kvs.set(registry + id, 'deleted');
    await kvs.deleteSecret(secret(id));
  } else if (change.action === 'CREATED' || change.action === 'UPDATED') {
    const config = configFrom(change.configProperties ?? {});
    await kvs.setSecret(secret(id), { ...config, revision: randomUUID(), connectionId });
    await kvs.set(registry + id, 'active');
  } else {
    throw new Error('Unknown connection event.');
  }
  await enqueue(id);
  console.info('GoodMem connection change queued', { action: change.action, key: id });
  return { success: true };
}

function listKeys<T>(prefix: string, cursor?: string, limit = pageSize) {
  const query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(limit);
  return (cursor ? query.cursor(cursor) : query).getMany<T>();
}

function inventoryFor(id: string): Inventory {
  const prefix = 'object:' + id + ':';
  return {
    get: object => kvs.get<Entry>(prefix + object),
    remember: async entries => { await Promise.all(entries.map(e => kvs.set(prefix + e.id, e))); },
    page: async cursor => {
      const rows = await listKeys<Entry>(prefix, cursor);
      return { entries: rows.results.map(row => row.value), cursor: rows.nextCursor };
    },
    forget: async ids => { await Promise.all(ids.map(object => kvs.delete(prefix + object))); }
  };
}

function publisherFor(connectionId: string): Publisher {
  return {
    put: async objects => {
      const result = await graph.setObjects({ connectionId, objects });
      if (!result.success || result.results?.rejected?.length) throw new GraphWriteError('publish', result);
      console.info('Teamwork Graph accepted document batch', { submitted: objects.length, accepted: result.results?.accepted?.length });
    },
    remove: async externalIds => {
      const result = await graph.deleteObjectsByExternalId({ connectionId, objectType: 'atlassian:document', externalIds });
      if (!result.success) throw new GraphWriteError('delete', result);
    }
  };
}

class GraphWriteError extends Error {
  readonly status?: number;
  readonly traceId?: string;
  readonly rejected?: number;
  constructor(readonly operation: 'publish' | 'delete', result: types.BulkObjectResponse) {
    super('Teamwork Graph ' + operation + ' failed.');
    const error = result.originalError as { status?: unknown; traceId?: unknown } | undefined;
    if (typeof error?.status === 'number') this.status = error.status;
    if (typeof error?.traceId === 'string' && /^[a-f\d-]{16,64}$/i.test(error.traceId)) this.traceId = error.traceId;
    this.rejected = result.results?.rejected?.length;
  }
}

export async function hourly() { await queue.push({ body: { kind: 'discover' } }); }

async function discover(cursor?: string) {
  const page = await listKeys<string>(registry, cursor, 40);
  await Promise.all(page.results.map(row => enqueue(row.key.slice(registry.length))));
  if (page.nextCursor) await queue.push({ body: { kind: 'discover', cursor: page.nextCursor } });
}

async function scan(id: string) {
  const status = await kvs.get<string>(registry + id);
  if (!status) return;
  const inventory = inventoryFor(id);
  if (status === 'deleted') {
    // Atlassian owns the graph-side removal on disconnect. Drop our IDs and checkpoints.
    const page = await inventory.page();
    if (page.entries.length) {
      await inventory.forget(page.entries.map(e => e.id));
      await enqueue(id);
    } else {
      await kvs.deleteSecret(secret(id));
      await kvs.delete(checkpoint(id));
      await kvs.delete(registry + id);
    }
    return;
  }
  const config = await kvs.getSecret<Connection>(secret(id));
  if (!config) throw new Error('Missing GoodMem connection settings.');
  let state = await kvs.get<Progress>(checkpoint(id));
  if (state?.revision === config.revision && state.phase === 'idle' &&
      Date.now() - (state.finishedAt ?? 0) < 30 * 60_000) return;
  if (!state || state.revision !== config.revision || state.phase === 'idle') {
    state = begin(config.revision);
    await kvs.set(checkpoint(id), state);
  }
  const next = await step(new GoodMem(config, fetch), inventory, publisherFor(config.connectionId ?? id), state);
  // Omit undefined optional fields, which Forge KVS does not accept.
  await kvs.set(checkpoint(id), JSON.parse(JSON.stringify(next)));
  if (next.phase !== 'idle') await enqueue(id);
  else console.info('GoodMem scan completed', { key: id });
}

export async function consume(event: AsyncEvent<Job>) {
  try {
    if (event.body.kind === 'discover') await discover(event.body.cursor);
    else await scan(event.body.id);
  } catch (err) {
    // Forge and upstream exceptions can carry request details. Keep credentials and document text out of logs.
    console.error('GoodMem sync step failed', {
      job: event.body.kind, connectionId: event.body.kind === 'scan' ? event.body.id : undefined,
      graphOperation: err instanceof GraphWriteError ? err.operation : undefined,
      graphStatus: err instanceof GraphWriteError ? err.status : undefined,
      graphTraceId: err instanceof GraphWriteError ? err.traceId : undefined,
      rejected: err instanceof GraphWriteError ? err.rejected : undefined,
      goodmemStatus: err instanceof SourceError ? err.status : undefined
    });
    return new InvocationError({ retryAfter: 60, retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST, retryData: {} });
  }
}
