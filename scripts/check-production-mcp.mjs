import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const SITE = 'https://cohenholmes.co.uk';
const MCP = 'https://cohenholmes-blog-mcp.kaine-cohen.workers.dev/mcp';
const PROTOCOL = '2025-03-26';
export const MANIFEST_SCHEMA_VERSION = 2;

// The expected-content manifest is published both publicly (dist/expected-content.json,
// served at SITE/expected-content.json) and as a GitHub Actions artifact attached to the
// exact run and attempt that produced it - whoever consumes either copy should validate
// it just as strictly as the producer does before trusting a single field. schemaVersion
// is pinned rather than assumed, since a consumer built against an older or newer shape
// should refuse rather than silently misread a field that moved or changed meaning.
//
// v2 added runAttempt: a workflow run can be re-run (same run id, incrementing attempt
// number), and a consumer selecting "the latest successful deploy" needs to bind its
// evidence to a specific attempt of a specific run, not just the run id alone - see
// scripts/pi-production-monitor.mjs's identity check against the independently-selected
// run. v1 manifests (no runAttempt) are deliberately rejected outright, not upgraded in
// place: this field is new but mandatory, so a consumer that only checked schemaVersion
// without it would have nothing to bind against.
export function validateManifest(m) {
  assert(m && typeof m === 'object' && !Array.isArray(m), 'manifest must be a JSON object');
  assert(m.schemaVersion === MANIFEST_SCHEMA_VERSION, `manifest schemaVersion must be ${MANIFEST_SCHEMA_VERSION}, got ${JSON.stringify(m.schemaVersion)}`);
  assert(typeof m.commit === 'string' && /^[0-9a-f]{40}$/.test(m.commit), 'manifest commit must be a 40-character hex SHA');
  assert(typeof m.runId === 'string' && m.runId.length > 0, 'manifest runId must be a non-empty string');
  assert(typeof m.runAttempt === 'string' && /^[1-9][0-9]*$/.test(m.runAttempt), 'manifest runAttempt must be a positive integer string');
  assert(typeof m.builtAt === 'string' && !Number.isNaN(Date.parse(m.builtAt)), 'manifest builtAt must be a valid ISO-8601 timestamp');
  assert(typeof m.title === 'string' && m.title.length > 0, 'manifest title must be a non-empty string');
  assert(typeof m.link === 'string' && m.link.startsWith(SITE + '/'), `manifest link must be an absolute URL under ${SITE}`);
  return m;
}

function latestFromIndex(html) {
  // The Astro blog index renders published posts in descending date order.
  // Read its first title link instead of RSS, which the MCP itself consumes.
  const firstLink = html.match(/<a class="title-link" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
  assert(firstLink, 'Could not find a published entry in the blog index');
  assert(/^\/blog\/[a-z0-9-]+\/$/.test(firstLink[1]), 'Invalid latest post URL in the blog index');
  const first = firstLink[2].match(/<h2[^>]*>([^<]+)<\/h2>/);
  assert(first, 'The latest blog link has no title');
  const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
  const title = first[1].trim().replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (entity, code) =>
    code.startsWith('#')
      ? String.fromCodePoint(code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)))
      : entities[code] ?? entity);
  assert(title, 'The latest blog title is empty');
  return { title, link: new URL(firstLink[1], SITE).href };
}

async function rpcPayload(response, id) {
  const type = response.headers.get('content-type')?.split(';')[0];
  if (type === 'application/json') return response.json();
  assert.equal(type, 'text/event-stream', 'Unexpected MCP response content type');

  // Streamable HTTP may leave a stream open. Stop reading once our reply arrives.
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let data = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('MCP stream closed without a matching response');
      pending += value;
      assert(pending.length + data.join('').length < 256_000, 'MCP response exceeds smoke-check limit');
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        if (line === '' && data.length > 0) {
          const payload = JSON.parse(data.join('\n'));
          data = [];
          if (payload?.id === id) return payload;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function getMcpLatest(fetcher = fetch) {
  let protocol;
  let session;
  async function request(method, params, id) {
    const response = await fetcher(MCP, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    assert(response.ok, method + ' returned HTTP ' + response.status);
    if (id === undefined) {
      assert.equal(response.status, 202, 'MCP initialization notification was not accepted');
      return;
    }
    if (method === 'initialize') session = response.headers.get('Mcp-Session-Id');
    const reply = await rpcPayload(response, id);
    assert(reply?.jsonrpc === '2.0' && reply.id === id, method + ' returned an invalid JSON-RPC response');
    assert(!reply.error && reply.result, method + ' returned a JSON-RPC error');
    return reply.result;
  }
  const init = await request('initialize', {
    protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'cohenholmes-deploy-check', version: '1.0.0' },
  }, 1);
  assert.equal(init.protocolVersion, PROTOCOL, 'MCP proposed a protocol version this check has not tested');
  protocol = init.protocolVersion;
  await request('notifications/initialized');
  const result = await request('tools/call', { name: 'get_latest_post', arguments: {} }, 2);
  assert(!result.isError, 'MCP get_latest_post reported an error');
  const text = result.content?.find((item) => item.type === 'text')?.text;
  assert(text, 'MCP get_latest_post returned no text metadata');
  const post = JSON.parse(text);
  assert(typeof post?.title === 'string' && typeof post?.link === 'string', 'MCP returned invalid post metadata');
  return { title: post.title, link: post.link };
}

export async function check(expected, fetcher = fetch) {
  const publicIndex = await fetcher(SITE + '/blog/', {
    cache: 'no-cache', signal: AbortSignal.timeout(8_000),
  });
  assert(publicIndex.ok, 'Public blog returned HTTP ' + publicIndex.status);
  const live = latestFromIndex(await publicIndex.text());
  assert.deepEqual(live, expected, 'Public blog does not yet match this deployment: expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(live));
  const mcpLatest = await getMcpLatest(fetcher);
  assert.deepEqual(mcpLatest, expected, 'MCP is reachable but returned the wrong latest title or URL: expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(mcpLatest));
}

function testValidateManifest() {
  const valid = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    commit: 'a'.repeat(40),
    runId: '123456',
    runAttempt: '1',
    builtAt: new Date().toISOString(),
    title: 'A post',
    link: SITE + '/blog/a-post/',
  };
  validateManifest(valid); // must not throw

  const breaks = {
    'schemaVersion must be 2': { ...valid, schemaVersion: 1 },
    'schemaVersion must be 2 when missing': (() => { const { schemaVersion, ...rest } = valid; return rest; })(),
    'commit must be 40 hex chars': { ...valid, commit: 'not-a-sha' },
    'commit must be 40 hex chars when short': { ...valid, commit: 'abc123' },
    'runId must be non-empty': { ...valid, runId: '' },
    'runId must be a string': { ...valid, runId: 123456 },
    'runAttempt must be a positive integer string': { ...valid, runAttempt: '0' },
    'runAttempt must not be negative': { ...valid, runAttempt: '-1' },
    'runAttempt must not have leading zeros': { ...valid, runAttempt: '01' },
    'runAttempt must be a string, not a number': { ...valid, runAttempt: 1 },
    'runAttempt must be present': (() => { const { runAttempt, ...rest } = valid; return rest; })(),
    'builtAt must be a valid date': { ...valid, builtAt: 'not-a-date' },
    'title must be non-empty': { ...valid, title: '' },
    'link must be under SITE': { ...valid, link: 'https://evil.example/blog/a-post/' },
  };
  for (const [label, broken] of Object.entries(breaks)) {
    assert.throws(() => validateManifest(broken), undefined, 'validateManifest should reject: ' + label);
  }
  assert.throws(() => validateManifest(null), /must be a JSON object/);
  assert.throws(() => validateManifest([valid]), /must be a JSON object/);
}

async function selfTest() {
  testValidateManifest();
  const template = (slug, title) => '<a class="title-link" href="/blog/' + slug + '/" data-astro-cid-example><span>date</span><h2>' + title + '</h2></a>';
  const index = template('new', 'A &amp; B&#39;s') + template('old', 'Older');
  const expected = { link: SITE + '/blog/new/', title: "A & B's" };
  assert.deepEqual(latestFromIndex(index), expected);
  assert.throws(() => latestFromIndex('<p>no posts</p>'), /published entry/);
  function fixture({ live = index, post = expected, mcpDown = false, toolError = false, sse = false } = {}) {
    let sequence = 0;
    return async (url, opts) => {
      if (url === SITE + '/blog/') return new Response(live);
      assert.equal(url, MCP);
      if (mcpDown) return new Response(null, { status: 503 });
      const message = JSON.parse(opts.body);
      const method = ['initialize', 'notifications/initialized', 'tools/call'][sequence++];
      assert.equal(message.method, method);
      if (method !== 'initialize') {
        assert.equal(opts.headers['MCP-Protocol-Version'], PROTOCOL);
        assert.equal(opts.headers['Mcp-Session-Id'], 'fixture-session');
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      const result = method === 'initialize'
        ? { protocolVersion: PROTOCOL }
        : { isError: toolError, content: [{ type: 'text', text: JSON.stringify(post) }] };
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
      return new Response(sse ? ': heartbeat\r\n\r\ndata: ' + body + '\r\n\r\n' : body, {
        headers: { 'content-type': sse ? 'text/event-stream' : 'application/json', 'Mcp-Session-Id': 'fixture-session' },
      });
    };
  }
  await check(expected, fixture());
  await check(expected, fixture({ sse: true }));
  await assert.rejects(check(expected, fixture({ live: template('old', 'Older') })), /Public blog does not yet match/);
  await assert.rejects(check(expected, fixture({ post: { ...expected, title: 'Wrong' } })), /wrong latest title or URL/);
  await assert.rejects(check(expected, fixture({ post: { ...expected, link: SITE + '/blog/old/' } })), /wrong latest title or URL/);
  await assert.rejects(check(expected, fixture({ mcpDown: true })), /HTTP 503/);
  await assert.rejects(check(expected, fixture({ toolError: true })), /reported an error/);
  console.log('Production MCP check self-test passed (JSON, SSE, stale site, wrong title/link, transport and tool errors).');
}

// Guarded so this file's exports (SITE, MANIFEST_SCHEMA_VERSION, validateManifest, check)
// can be imported by another script - e.g. the Pi-side monitor - without also triggering
// this CLI dispatch, which would otherwise run unconditionally on every import.
if (import.meta.url === `file://${process.argv[1]}`) {
await runCli();
}

async function runCli() {
const args = process.argv.slice(2);
const [mode, builtIndex] = args;
if (mode === '--self-test') {
  await selfTest();
} else if (mode === '--expected') {
  const latest = latestFromIndex(readFileSync(builtIndex, 'utf8'));
  const expected = JSON.stringify(latest);

  const manifestFlag = args.indexOf('--write-manifest');
  if (manifestFlag !== -1) {
    const manifestPath = args[manifestFlag + 1];
    const commitFlag = args.indexOf('--commit');
    const runIdFlag = args.indexOf('--run-id');
    const runAttemptFlag = args.indexOf('--run-attempt');
    const commit = commitFlag !== -1 ? args[commitFlag + 1] : null;
    const runId = runIdFlag !== -1 ? args[runIdFlag + 1] : null;
    const runAttempt = runAttemptFlag !== -1 ? args[runAttemptFlag + 1] : null;
    assert(manifestPath, '--write-manifest needs a path');
    assert(commit && runId && runAttempt, '--write-manifest also needs --commit <sha>, --run-id <id> and --run-attempt <n>');
    const manifest = validateManifest({
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      commit,
      runId,
      runAttempt,
      builtAt: new Date().toISOString(),
      ...latest,
    });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }

  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'latest=' + expected + '\n');
  else console.log(expected);
} else {
  const expected = JSON.parse(process.env.EXPECTED_LATEST_POST ?? 'null');
  assert(expected?.title && expected?.link, 'Missing latest post from the deployed build');
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await check(expected);
      console.log('Public blog and MCP agree with the production build: ' + JSON.stringify(expected));
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Production MCP health check\n\nPublic blog and MCP agree with the production build.\n');
      break;
    } catch (err) {
      console.error('Production MCP check, attempt ' + attempt + ': ' + err.message);
      if (attempt === 3) {
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Production MCP health check failed\n\nReview the check logs to distinguish a Pages visibility issue from a stale or unavailable MCP response.\n');
        process.exitCode = 1;
      } else await delay(attempt * 5_000);
    }
  }
}
}
