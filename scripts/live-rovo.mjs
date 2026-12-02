import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs, promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const usage = 'npm run test:rovo -- seed | search <fixture UUID> | cleanup <fixture UUID>';
const { positionals: [action, arg, ...extra] } = parseArgs({ allowPositionals: true });
const id = arg || (action === 'seed' ? randomUUID() : '');
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const title = 'GoodMem Rovo live test ' + id;
const legacyUrl = 'https://github.com/PAIR-Systems-Inc/goodmem-rovo?fixture=' + id;
// The search marker occurs in the body only. Title and URL independently identify the result.
const marker = 'redwood' + createHash('sha256').update(id).digest('hex').slice(0, 16);
// With no external source URL, the installed connector links to the GoodMem console.
const metadata = { title, rovo_test: id, rovo_test_version: 2 };

function instanceUrl(input) {
  const base = new URL(input);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) ||
      base.username || base.password || base.search || base.hash) throw new Error('Invalid GoodMem base URL.');
  return base.href.replace(/\/+$/, '').replace(/\/v1$/, '');
}

function consoleUrl(base, spaceId) {
  return base + '/console/spaces/' + spaceId + '/memories#memory-details-' + id;
}

async function search() {
  console.log('Searching Rovo for ' + marker);
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)(process.env.TWG_BIN || 'twg',
      ['rovo', 'search', marker, '--limit', '100', '--output', 'json', '--output-summary', 'none'],
      { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }));
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('Install the Atlassian TWG CLI or set TWG_BIN to its executable.');
    // TWG can return usable matches alongside incomplete coverage (exit 3).
    if (err.code === 3 && err.stdout) stdout = err.stdout;
    else throw new Error('Rovo search did not complete. Check TWG sign-in, the selected site and connector coverage.');
  }
  const envelope = JSON.parse(stdout);
  const result = envelope.data ?? envelope;
  if (!Array.isArray(result.items)) throw new Error('Unrecognized TWG search response.');
  const { GOODMEM_BASE_URL: base, GOODMEM_TEST_SPACE_ID: spaceId } = process.env;
  const expectedUrls = [legacyUrl];
  if (base && validId.test(spaceId ?? '')) expectedUrls.push(consoleUrl(instanceUrl(base), spaceId));
  const match = result.items.find(item => (item.title ?? item.name) === title && expectedUrls.includes(item.url));
  if (!match) {
    const note = result.resultInfo?.partial ? ' TWG reported partial coverage.' : '';
    throw new Error('No exact title and source URL match.' + note +
      ' Verify GOODMEM_BASE_URL and GOODMEM_TEST_SPACE_ID, or check the marker in the Rovo Search UI.');
  }
  console.log('PASS: Rovo returned ' + title + ' at ' + match.url);
}

async function sourceTest() {
  const { GOODMEM_BASE_URL, GOODMEM_TEST_SPACE_ID: spaceId, GOODMEM_API_KEY: key } = process.env;
  if (!GOODMEM_BASE_URL || !validId.test(spaceId ?? '') || !key) {
    throw new Error('Set GOODMEM_BASE_URL, GOODMEM_TEST_SPACE_ID and GOODMEM_API_KEY for a dedicated test space.');
  }
  const base = instanceUrl(GOODMEM_BASE_URL);
  const api = base + '/v1/memories';
  const request = (path, method = 'GET', body) => fetch(api + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const check = async () => {
    const response = await request('/' + id);
    if (!response.ok) throw new Error('GoodMem fixture read failed (HTTP ' + response.status + ').');
    const memory = await response.json();
    const meta = memory.metadata;
    const newFixture = meta?.rovo_test_version === 2 && meta.source_url === undefined;
    const legacyFixture = meta?.rovo_test_version === undefined && meta?.source_url === legacyUrl;
    if (memory.memoryId !== id || memory.spaceId !== spaceId || meta?.rovo_test !== id ||
        meta.title !== title || !(newFixture || legacyFixture)) {
      throw new Error('This memory does not match the fixture in the configured test space.');
    }
    return memory;
  };
  if (action === 'cleanup') {
    await check();
    const response = await request('/' + id, 'DELETE');
    if (!response.ok) throw new Error('GoodMem fixture deletion failed (HTTP ' + response.status + ').');
    console.log('Deleted the source fixture. Rovo removal follows the next reconciliation and index update.');
    return;
  }
  console.log('Fixture UUID: ' + id);
  const response = await request('', 'POST', { memoryId: id, spaceId, contentType: 'text/plain',
    originalContent: 'The verification word for this document is ' + marker + '.', metadata });
  if (!response.ok) throw new Error('GoodMem fixture creation failed (HTTP ' + response.status + ').');
  const deadline = Date.now() + 120_000;
  do {
    const memory = await check();
    if (memory.processingStatus === 'COMPLETED') {
      console.log('GoodMem completed the fixture. Rovo search marker: ' + marker);
      console.log('Expected result: ' + title + '\n' + consoleUrl(base, spaceId));
      return;
    }
    if (memory.processingStatus === 'FAILED') throw new Error('GoodMem reported FAILED processing.');
    await sleep(2_000);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for GoodMem processing. The fixture UUID above can be used for cleanup.');
}

try {
  if (!['seed', 'search', 'cleanup'].includes(action) || !validId.test(id) || extra.length) throw new Error(usage);
  if (action === 'search') await search(); else await sourceTest();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
