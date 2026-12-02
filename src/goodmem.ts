import { createHash } from 'node:crypto';
import type { RequestInit, Response } from '@forge/api';

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const pageSize = 12;
export const textBytes = 32 * 1024;

export type Config = { instanceUrl: string; spaceId: string; apiKey: string };
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type Memory = {
  memoryId: string; spaceId: string; contentType: string; processingStatus: string;
  createdAt: number; updatedAt: number; originalContentLength?: number | null;
  originalContentRef?: string | null; metadata?: Record<string, unknown> | null;
};
export type Page = { memories: Memory[]; nextToken?: string | null };

export function configFrom(fields: Record<string, unknown>): Config {
  const { instanceUrl, spaceId, apiKey } = fields;
  if (typeof instanceUrl !== 'string' || typeof spaceId !== 'string' || !uuid.test(spaceId.trim()) ||
      typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Enter a GoodMem HTTPS instance URL, space UUID, and read-only API key.');
  }
  let url: URL;
  try { url = new URL(instanceUrl.trim()); } catch { throw new Error('Invalid GoodMem instance URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS instance URL without credentials, query, or fragment.');
  }
  const base = url.href.replace(/\/+$/, '').replace(/\/v1$/, '');
  return { instanceUrl: base, spaceId: spaceId.trim().toLowerCase(), apiKey: apiKey.trim() };
}

export function scopeId(config: Config): string {
  return createHash('sha256').update(config.instanceUrl + '/' + config.spaceId).digest('hex').slice(0, 32);
}

export class SourceError extends Error {
  constructor(readonly status: number, readonly confirmedResourceError = false) {
    super('GoodMem request failed (HTTP ' + status + ').');
  }
}

function isMemory(value: unknown): value is Memory {
  if (!value || typeof value !== 'object') return false;
  const m = value as Partial<Memory>;
  return typeof m.memoryId === 'string' && uuid.test(m.memoryId) &&
    typeof m.spaceId === 'string' && uuid.test(m.spaceId) && typeof m.contentType === 'string' &&
    typeof m.processingStatus === 'string' && Number.isSafeInteger(m.createdAt) && Number.isSafeInteger(m.updatedAt);
}

export class GoodMem {
  constructor(readonly config: Config, private fetch: Fetcher) {}

  private async get(path: string, headers: Record<string, string> = {}) {
    const response = await this.fetch(this.config.instanceUrl + '/v1' + path, {
      headers: { 'X-API-Key': this.config.apiKey, ...headers }, redirect: 'error',
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) {
      // Gate destructive reconciliation on GoodMem's REST error envelope. A proxy
      // can also return 403/404 while the source space and its documents still exist.
      let confirmed = false;
      if ((response.status === 403 || response.status === 404) &&
          response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
        const error = await response.json().catch(() => null);
        confirmed = error?.status === response.status && typeof error.error === 'string' &&
          Number.isFinite(error.timestamp);
      }
      throw new SourceError(response.status, confirmed);
    }
    return response;
  }

  async list(cursor?: string, limit = pageSize): Promise<Page> {
    const params = new URLSearchParams({ maxResults: String(limit), statusFilter: 'COMPLETED',
      sortBy: 'created_at', sortOrder: 'ASCENDING', includeContent: 'false' });
    if (cursor) params.set('nextToken', cursor);
    const response = await this.get('/spaces/' + this.config.spaceId + '/memories?' + params);
    const page = await response.json() as Page;
    if (!page || !Array.isArray(page.memories) ||
        !page.memories.every(m => isMemory(m) && m.spaceId.toLowerCase() === this.config.spaceId && m.processingStatus === 'COMPLETED') ||
        (page.nextToken != null && (typeof page.nextToken !== 'string' || !page.nextToken || page.nextToken === cursor))) {
      throw new Error('Invalid GoodMem memory page.');
    }
    return page;
  }

  async stillVisible(memoryId: string): Promise<boolean> {
    try {
      const response = await this.get('/memories/' + memoryId);
      const memory: unknown = await response.json();
      if (!isMemory(memory) || memory.memoryId !== memoryId) throw new Error('Invalid GoodMem memory.');
      return memory.spaceId.toLowerCase() === this.config.spaceId && memory.processingStatus === 'COMPLETED';
    } catch (err) {
      if (err instanceof SourceError && err.confirmedResourceError) return false;
      throw err;
    }
  }

  async text(memory: Memory): Promise<string> {
    const extracted = memory.metadata?.extracted_text;
    if (typeof extracted === 'string' && extracted.trim()) return clip(extracted);
    const mime = memory.contentType.split(';')[0].trim().toLowerCase();
    if (!['text/plain', 'text/markdown', 'text/csv', 'application/json'].includes(mime) ||
        memory.originalContentLength === 0 ||
        (memory.originalContentRef && memory.originalContentLength == null)) return '';
    try {
      const response = await this.get('/memories/' + memory.memoryId + '/content', { Range: 'bytes=0-' + (textBytes - 1) });
      // Older/proxied servers can ignore Range. Avoid downloading a large unbounded response.
      const size = response.headers.get('content-length');
      if (response.status !== 206 && (size === null || Number(size) > textBytes)) {
        throw new Error('GoodMem must support byte ranges for document previews.');
      }
      const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, textBytes);
      return new TextDecoder().decode(bytes).replace(/\uFFFD$/, '');
    } catch (err) {
      // Reference-only and empty memories can lack an inline content resource.
      if (err instanceof SourceError && (err.status === 416 || (err.status === 404 && err.confirmedResourceError))) return '';
      throw err;
    }
  }
}

export function clip(text: string): string {
  return Buffer.from(text.slice(0, textBytes), 'utf8').subarray(0, textBytes).toString('utf8').replace(/\uFFFD$/, '');
}
