import type { types } from '@forge/teamwork-graph';
import { clip, scopeId, type Config, type Memory } from './goodmem';

function sourceLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        !Array.from(url.searchParams.keys()).some(k => /token|signature|credential|api.?key|^sig$/i.test(k))) return url.href;
  } catch { /* A storage URI or a local path has no browser permalink. */ }
}

export function documentFor(config: Config, memory: Memory, text: string): types.DocumentObject {
  const meta = memory.metadata ?? {};
  const firstLine = text.trimStart().split('\n', 1)[0];
  const title = [meta.title, meta.filename, meta.name, firstLine].find((v): v is string => typeof v === 'string' && !!v.trim());
  const url = [meta.source_url, meta.webUrl, meta.web_url, meta.url, memory.originalContentRef].map(sourceLink).find(Boolean);
  const summary = typeof meta.description === 'string' ? meta.description.trim().slice(0, 500) : '';
  return {
    schemaVersion: '2.0', id: scopeId(config) + '-' + memory.memoryId,
    displayName: (title?.trim() || 'GoodMem memory ' + memory.memoryId).slice(0, 200),
    url: url ?? config.instanceUrl + '/console/spaces/' + config.spaceId + '/memories#memory-details-' + memory.memoryId,
    createdAt: new Date(memory.createdAt).toISOString(), lastUpdatedAt: new Date(memory.updatedAt).toISOString(),
    updateSequenceNumber: memory.updatedAt,
    permissions: [{ accessControls: [{ principals: [{ type: 'ATLASSIAN_WORKSPACE' }] }] }],
    ...(summary ? { description: summary } : {}),
    'atlassian:document': { type: { category: 'DOCUMENT', mimeType: memory.contentType.split(';')[0] },
      content: { mimeType: 'text/plain', text: clip(text.trim() || summary || title || 'GoodMem memory') } }
  };
}
