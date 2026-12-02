import { createHash, randomUUID } from 'node:crypto';
import type { types } from '@forge/teamwork-graph';
import { GoodMem, scopeId, SourceError } from './goodmem';
import { documentFor } from './document';

export type Progress = { revision: string; scan: string; phase: 'read' | 'prune' | 'idle';
  cursor?: string; spaceGone?: boolean; finishedAt?: number };
export type Entry = { id: string; memoryId: string; scope: string; seen: string; digest?: string };
export interface Inventory {
  get(id: string): Promise<Entry | undefined>;
  remember(entries: Entry[]): Promise<void>;
  page(cursor?: string): Promise<{ entries: Entry[]; cursor?: string }>;
  forget(ids: string[]): Promise<void>;
}
export interface Publisher {
  put(documents: types.DocumentObject[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
}

export function begin(revision: string): Progress {
  return { revision, scan: randomUUID(), phase: 'read' };
}

// The caller serializes steps per connection and persists the returned checkpoint only on success.
export async function step(source: GoodMem, inventory: Inventory, graph: Publisher, state: Progress): Promise<Progress> {
  if (state.phase === 'idle') return state;
  const scope = scopeId(source.config);
  if (state.phase === 'read') {
    let page;
    try { page = await source.list(state.cursor); }
    catch (err) {
      if (err instanceof SourceError && err.status === 404 && err.confirmedResourceError) {
        // A deleted space has no remaining visible memories, including earlier pages.
        return { ...state, phase: 'prune', cursor: undefined, spaceGone: true };
      }
      if (state.cursor && err instanceof SourceError && err.status === 400) return begin(state.revision);
      throw err;
    }
    const documents = [];
    for (const memory of page.memories) {
      documents.push(documentFor(source.config, memory, await source.text(memory)));
    }
    if (documents.length) {
      // Record all possible writes first, including a batch that is only partially accepted.
      const entries = documents.map((doc, i) => ({
        id: doc.id, memoryId: page.memories[i].memoryId, scope, seen: state.scan,
        digest: createHash('sha256').update(JSON.stringify(doc)).digest('hex')
      }));
      const previous = await Promise.all(entries.map(e => inventory.get(e.id)));
      const changed = entries.map((entry, i) => previous[i]?.digest !== entry.digest);
      const pending = entries.filter((_, i) => changed[i]);
      if (pending.length) {
        await inventory.remember(pending.map(({ id, memoryId, scope }) => ({ id, memoryId, scope, seen: '' })));
        await graph.put(documents.filter((_, i) => changed[i]));
      }
      await inventory.remember(entries);
    }
    return { ...state, phase: page.nextToken ? 'read' : 'prune', cursor: page.nextToken ?? undefined };
  }

  const page = await inventory.page(state.cursor);
  const removed: string[] = [];
  for (const entry of page.entries) {
    if (entry.scope !== scope || state.spaceGone) removed.push(entry.id);
    else if (entry.seen !== state.scan && !(await source.stillVisible(entry.memoryId))) {
      // Source pages are not a snapshot. Recheck a missing memory before deleting it.
      removed.push(entry.id);
    }
  }
  if (removed.length) {
    await graph.remove(removed);
    await inventory.forget(removed);
  }
  if (page.cursor) return { ...state, cursor: page.cursor };
  return { ...state, phase: 'idle', cursor: undefined, finishedAt: Date.now() };
}
