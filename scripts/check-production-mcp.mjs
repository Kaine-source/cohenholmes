// Compares the production build's newest post against the live public blog
// index and the public MCP Worker's `get_latest_post` response. Catches the
// case where the Worker (which reads RSS) goes stale even though Pages is
// serving the new build fine.
//
// Three modes:
//   --self-test           offline regression cases, safe to run anywhere
//   --expected <built index.html> [--write-manifest <path> --commit <sha>]
//                          print/record the build's own latest post; with
//                          --write-manifest, also writes {commit, title, link}
//                          to <path> - used by deploy.yml to produce the
//                          public expected-content manifest (see below)
//   (no args)              live check; needs EXPECTED_LATEST_POST set to the
//                          {title, link} JSON from the manifest below
//
// Deliberately NOT run from GitHub Actions for the live-check mode: a
// GitHub-hosted runner fetching the production domain gets a 403 (see issue
// #65 and docs/pi-production-check.md) — almost certainly Cloudflare's own
// bot/security protection treating the runner's datacenter IP like any other
// non-residential visitor. The live check is meant to run from the Pi
// monitoring setup instead (not yet installed or tested there — see
// docs/pi-production-check.md), which already has a residential IP.
//
// What the deploy workflow does instead: right after a successful build, in
// the same job that then performs the Pages deploy, it writes a small public
// manifest (dist/expected-content.json, deployed alongside the site) recording
// the exact commit and the exact {title, link} that build produced. Because
// that file only ever reaches production as part of a deploy job whose Pages
// deploy step itself succeeded, fetching it from the live site is already
// proof of a successful deployment - no separate check against GitHub's
// Actions history is needed before trusting it. See docs/pi-production-check.md
// for the full contract and how the Pi-side check is meant to use it.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const SITE = 'https://cohenholmes.co.uk';
const MCP = 'https://cohenholmes-blog-mcp.kaine-cohen.workers.dev/mcp';
const PROTOCOL = '2025-03-26';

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

async function check(expected, fetcher = fetch) {
  const publicIndex = await fetcher(SITE + '/blog/', {
    cache: 'no-cache', signal: AbortSignal.timeout(8_000),
  });
  assert(publicIndex.ok, 'Public blog returned HTTP ' + publicIndex.status);
  const live = latestFromIndex(await publicIndex.text());
  assert.deepEqual(live, expected, 'Public blog does not yet match this deployment: expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(live));
  const mcpLatest = await getMcpLatest(fetcher);
  assert.deepEqual(mcpLatest, expected, 'MCP is reachable but returned the wrong latest title or URL: expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(mcpLatest));
}

async function selfTest() {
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

const args = process.argv.slice(2);
const [mode, builtIndex] = args;
if (mode === '--self-test') {
  await selfTest();
} else if (mode === '--expected') {
  const expected = latestFromIndex(readFileSync(builtIndex, 'utf8'));
  const json = JSON.stringify(expected);

  const manifestFlag = args.indexOf('--write-manifest');
  if (manifestFlag !== -1) {
    const manifestPath = args[manifestFlag + 1];
    const commitFlag = args.indexOf('--commit');
    const commit = commitFlag !== -1 ? args[commitFlag + 1] : null;
    assert(manifestPath, '--write-manifest needs a path');
    assert(commit, '--write-manifest also needs --commit <sha>');
    writeFileSync(manifestPath, JSON.stringify({ commit, ...expected }, null, 2) + '\n');
  }

  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'latest=' + json + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      '### This deploy\n\nLatest post in the build: **' + expected.title + '** → ' + expected.link +
      '\n\n**Live verification status: not currently running anywhere.** The expected-content ' +
      'manifest this deploy publishes (see docs/pi-production-check.md) is meant to move to the ' +
      'Pi monitoring setup, but that hasn\'t been installed or tested yet — this deploy has no ' +
      'automated check that the live site or MCP Worker actually serve it.\n');
  }
  if (!process.env.GITHUB_OUTPUT && !process.env.GITHUB_STEP_SUMMARY) console.log(json);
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
