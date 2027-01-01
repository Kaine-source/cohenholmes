// The Pi-side production monitor: independently determines what the LATEST SUCCESSFUL
// deploy actually produced - via GitHub's Actions API plus the artifact it uploaded,
// never by trusting whatever the live site's own /expected-content.json happens to
// contain - then checks that the live site, and the MCP Worker, actually agree with it.
//
// Why not just trust the live manifest: an earlier version of this design did exactly
// that, and Dot reproduced a real failure mode in it. A deploy can "succeed" at the
// GitHub Actions job level while the actual Pages content never updates (propagation
// failure, rollback, whatever) - in that case the live manifest, the live blog index,
// and the live MCP Worker can all still agree with EACH OTHER (all three stuck on the
// same stale commit), and a check that only verifies internal consistency between those
// three reports "healthy" even though none of them reflect the actual latest successful
// deploy. The fix: get the expected content from an INDEPENDENT source - the artifact
// GitHub itself attached to the most recent successful deploy run (see
// .github/workflows/deploy.yml's "Upload expected-content manifest artifact" step) - and
// compare the live manifest against THAT, not against itself. See the
// "stale three-way agreement" case in --self-test below for exactly this scenario.
//
// Needs: GITHUB_TOKEN (read access to Actions on this repo). Needs the `unzip` CLI
// (present by default on virtually every Linux distribution, including GitHub-hosted
// runners and Raspberry Pi OS) to read GitHub's artifact downloads, which are always
// zip files.
//
// Modes:
//   --self-test   offline regression cases - fully mocked fetcher/unzip/cache/clock,
//                 no network, no subprocess, no real files
//   (no args)     live check - fails closed on any missing, malformed or inconsistent
//                 evidence; never falls back to "assume healthy"
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SITE, validateManifest, check } from './check-production-mcp.mjs';

const OWNER = 'Kaine-source';
const REPO = 'cohenholmes';
const WORKFLOW = 'deploy.yml';
const ARTIFACT_NAME = 'expected-content-manifest';
const ARTIFACT_ENTRY = 'expected-content.json';
const CACHE_PATH = process.env.PI_MONITOR_CACHE_PATH || join(tmpdir(), 'cohenholmes-expected-content-cache.json');

function authHeaders(token) {
  assert(token, 'A GitHub token is required (set GITHUB_TOKEN) - failing closed rather than guessing without one.');
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

// Independent source of truth #1: what does GitHub itself say the latest successful
// deploy was. GitHub's own `status=success` filter already means the job completed
// without error - including the manifest-generation step, which has no
// continue-on-error (see deploy.yml), so a run only appears here at all if its
// manifest was both generated and passed its own strict validation.
async function selectLatestSuccessfulRun(fetcher, token) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/runs?status=success&branch=main&per_page=1`;
  const res = await fetcher(url, { headers: authHeaders(token) });
  assert(res.ok, `Could not list deploy runs (HTTP ${res.status}) - failing closed.`);
  const body = await res.json();
  const run = body.workflow_runs?.[0];
  assert(run?.id && run?.head_sha, 'No successful deploy run was found at all - failing closed.');
  return { runId: String(run.id), headSha: run.head_sha };
}

async function findManifestArtifact(fetcher, token, runId) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/runs/${runId}/artifacts`;
  const res = await fetcher(url, { headers: authHeaders(token) });
  assert(res.ok, `Could not list artifacts for run ${runId} (HTTP ${res.status}) - failing closed.`);
  const body = await res.json();
  const artifact = body.artifacts?.find((a) => a.name === ARTIFACT_NAME && !a.expired);
  assert(artifact, `Run ${runId}'s "${ARTIFACT_NAME}" artifact is missing or expired - failing closed, not falling back to an older cached copy.`);
  return artifact;
}

async function downloadArtifactZip(fetcher, token, artifact) {
  const res = await fetcher(artifact.archive_download_url, { headers: authHeaders(token) });
  assert(res.ok, `Could not download artifact ${artifact.id} (HTTP ${res.status}) - failing closed.`);
  return Buffer.from(await res.arrayBuffer());
}

// GitHub artifact downloads are always zip files. Shelling out to `unzip` avoids
// hand-rolling zip parsing for the sake of one JSON file; it's the one dependency this
// script needs beyond Node itself.
function defaultUnzipEntry(zipBuffer, entryName) {
  const dir = mkdtempSync(join(tmpdir(), 'cohenholmes-artifact-'));
  try {
    const zipPath = join(dir, 'artifact.zip');
    writeFileSync(zipPath, zipBuffer);
    return execFileSync('unzip', ['-p', zipPath, entryName], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function fetchArtifactManifest(fetcher, token, runId, unzip) {
  const artifact = await findManifestArtifact(fetcher, token, runId);
  const zipBuffer = await downloadArtifactZip(fetcher, token, artifact);
  const text = unzip(zipBuffer, ARTIFACT_ENTRY);
  assert(text && text.trim(), `Run ${runId}'s artifact unzipped to nothing - failing closed.`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`Run ${runId}'s artifact did not contain valid JSON - failing closed. (${e.message})`);
  }
  return validateManifest(parsed);
}

async function fetchPublicManifest(fetcher) {
  const res = await fetcher(SITE + '/expected-content.json', { cache: 'no-cache', signal: AbortSignal.timeout(8_000) });
  assert(res.ok, `Public manifest returned HTTP ${res.status} - failing closed.`);
  return validateManifest(await res.json());
}

function defaultLoadCache() {
  try {
    return JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
  } catch {
    return null;
  }
}
function defaultSaveCache(entry) {
  writeFileSync(CACHE_PATH, JSON.stringify(entry));
}

// Cached strictly bound to the exact run it was fetched for - reused only while that
// run is STILL the independently-selected latest successful one. Any mismatch between
// the cached runId and the freshly-selected one invalidates it outright (no "probably
// still fine" path), and a cache entry that fails its own strict validation is treated
// as broken evidence, not silently discarded in favour of a fresh fetch - something
// tampered with or corrupted the file, and that's worth failing loudly over rather than
// quietly working around.
async function getArtifactManifestCached(fetcher, token, runId, { unzip = defaultUnzipEntry, loadCache = defaultLoadCache, saveCache = defaultSaveCache } = {}) {
  const cached = loadCache();
  if (cached && cached.runId === runId) {
    validateManifest(cached.manifest);
    return cached.manifest;
  }
  const manifest = await fetchArtifactManifest(fetcher, token, runId, unzip);
  saveCache({ runId, manifest });
  return manifest;
}

// The actual check. Every piece of evidence is fetched independently of every other
// piece - nothing here trusts the live site's self-description of anything, which is
// exactly the gap that let a stale deploy pass as healthy before.
export async function runMonitor({ fetcher = fetch, token = process.env.GITHUB_TOKEN, unzip, loadCache, saveCache } = {}) {
  const { runId } = await selectLatestSuccessfulRun(fetcher, token);
  const truth = await getArtifactManifestCached(fetcher, token, runId, { unzip, loadCache, saveCache });

  const publicManifest = await fetchPublicManifest(fetcher);
  const truthContent = { commit: truth.commit, title: truth.title, link: truth.link };
  const publicContent = { commit: publicManifest.commit, title: publicManifest.title, link: publicManifest.link };
  assert.deepEqual(
    publicContent,
    truthContent,
    `The live site's own expected-content.json (commit ${publicManifest.commit}) doesn't match the latest successful deploy's artifact (run ${runId}, commit ${truth.commit}) - the live manifest is stale or wrong, even though it's internally well-formed. Refusing to treat it as evidence of anything.`,
  );

  await check({ title: truth.title, link: truth.link }, fetcher);
  return truth;
}

function selfTest() {
  const manifest = (overrides) => ({
    schemaVersion: 1,
    commit: 'b'.repeat(40),
    runId: '42',
    builtAt: new Date().toISOString(),
    title: 'Latest post',
    link: SITE + '/blog/latest-post/',
    ...overrides,
  });

  function memoryCache() {
    let stored = null;
    return { loadCache: () => stored, saveCache: (entry) => { stored = entry; } };
  }

  function htmlFor(m) {
    return `<a class="title-link" href="${new URL(m.link).pathname}" data-astro-cid-x><span>date</span><h2>${m.title}</h2></a>`;
  }

  // Builds a fake fetcher. `state.truth` is what the independently-selected latest
  // successful run's artifact actually contains; `state.live` is what the public
  // manifest/blog/MCP currently serve - deliberately kept separate so tests can make
  // them disagree, exactly the scenario this whole design exists to catch.
  function fixture({ truth = manifest(), live = truth, runsStatus = 200, artifactsStatus = 200, hasArtifact = true, downloadStatus = 200, publicManifestStatus = 200, mcpOk = true } = {}) {
    let artifactDownloadCount = 0;
    const fetcher = async (url, opts) => {
      if (typeof url === 'string' && url.includes('/actions/workflows/')) {
        if (runsStatus !== 200) return new Response(null, { status: runsStatus });
        return new Response(JSON.stringify({ workflow_runs: [{ id: Number(truth.runId), head_sha: truth.commit }] }));
      }
      if (typeof url === 'string' && url.includes('/actions/runs/') && url.includes('/artifacts')) {
        if (artifactsStatus !== 200) return new Response(null, { status: artifactsStatus });
        const artifacts = hasArtifact ? [{ id: 1, name: ARTIFACT_NAME, expired: false, archive_download_url: 'https://api.github.com/fake-download' }] : [];
        return new Response(JSON.stringify({ artifacts }));
      }
      if (url === 'https://api.github.com/fake-download') {
        artifactDownloadCount++;
        if (downloadStatus !== 200) return new Response(null, { status: downloadStatus });
        return new Response(new Uint8Array([1, 2, 3])); // fake zip bytes - the injected `unzip` below never inspects them
      }
      if (url === SITE + '/expected-content.json') {
        if (publicManifestStatus !== 200) return new Response(null, { status: publicManifestStatus });
        return new Response(JSON.stringify(live));
      }
      if (url === SITE + '/blog/') {
        return new Response(htmlFor(mcpOk ? live : { ...live, title: 'Wrong' }));
      }
      assert(url.includes('cohenholmes-blog-mcp'), 'unexpected fetch in self-test fixture: ' + url);
      const message = JSON.parse(opts.body);
      if (message.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26' } }), {
          headers: { 'content-type': 'application/json', 'Mcp-Session-Id': 'fixture-session' },
        });
      }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const content = mcpOk ? { title: live.title, link: live.link } : { title: 'Wrong', link: live.link };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(content) }] } }), {
        headers: { 'content-type': 'application/json', 'Mcp-Session-Id': 'fixture-session' },
      });
    };
    const unzip = () => JSON.stringify(truth);
    return { fetcher, unzip, getArtifactDownloadCount: () => artifactDownloadCount };
  }

  return (async () => {
    // --- Happy path: everything agrees, nothing cached yet ---
    {
      const { fetcher, unzip } = fixture();
      const cache = memoryCache();
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
    }

    // --- The stale three-way agreement: public manifest, blog and MCP all agree with
    // EACH OTHER, but on an OLDER commit than the one the independently-selected latest
    // successful run's artifact actually contains. This is the exact failure mode Dot
    // reproduced against the previous design, which only checked internal consistency
    // and never cross-checked against an independent source - it must be rejected. ---
    {
      const truth = manifest({ commit: 'b'.repeat(40), runId: '42', title: 'New post', link: SITE + '/blog/new-post/' });
      const staleLive = manifest({ commit: 'a'.repeat(40), runId: '41', title: 'Old post', link: SITE + '/blog/old-post/' });
      const { fetcher, unzip } = fixture({ truth, live: staleLive });
      await assert.rejects(
        runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }),
        /doesn.t match the latest successful deploy.s artifact/,
        'stale three-way agreement (manifest+blog+MCP all agree on old content) must be rejected, not reported healthy',
      );
    }

    // --- Fail-closed: no successful run can be found at all ---
    {
      const { fetcher, unzip } = fixture({ runsStatus: 500 });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }), /Could not list deploy runs/);
    }
    {
      const fetcher = async (url) => {
        if (typeof url === 'string' && url.includes('/actions/workflows/')) return new Response(JSON.stringify({ workflow_runs: [] }));
        throw new Error('should not reach any other endpoint when no run was found');
      };
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', ...memoryCache() }), /No successful deploy run was found/);
    }

    // --- Fail-closed: the artifact is missing or expired ---
    {
      const { fetcher, unzip } = fixture({ hasArtifact: false });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }), /artifact is missing or expired/);
    }

    // --- Fail-closed: the artifact download itself fails ---
    {
      const { fetcher, unzip } = fixture({ downloadStatus: 503 });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }), /Could not download artifact/);
    }

    // --- Fail-closed: the artifact unzips to something that isn't valid JSON ---
    {
      const { fetcher } = fixture();
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip: () => 'not json', ...memoryCache() }), /did not contain valid JSON/);
    }

    // --- Fail-closed: no token at all (an empty string, not undefined - this sandbox's
    // own GITHUB_TOKEN env var would otherwise backfill an undefined token via the
    // function's default parameter, defeating the point of this case) ---
    {
      const { fetcher, unzip } = fixture();
      await assert.rejects(runMonitor({ fetcher, token: '', unzip, ...memoryCache() }), /GitHub token is required/);
    }

    // --- Fail-closed: the public manifest itself is unreachable ---
    {
      const { fetcher, unzip } = fixture({ publicManifestStatus: 500 });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }), /Public manifest returned HTTP 500/);
    }

    // --- Fail-closed: live blog/MCP content genuinely disagrees with the artifact ---
    {
      const { fetcher, unzip } = fixture({ mcpOk: false });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }));
    }

    // --- Caching: the artifact is not re-fetched on a second call for the same run ---
    {
      const { fetcher, unzip, getArtifactDownloadCount } = fixture();
      const cache = memoryCache();
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
      assert.equal(getArtifactDownloadCount(), 1, 'first call should fetch the artifact once');
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
      assert.equal(getArtifactDownloadCount(), 1, 'second call for the same run must reuse the cache, not re-download the artifact');
    }

    // --- Caching: a cache bound to an OLDER run must never be reused once a newer
    // successful run exists - it has to be invalidated and re-fetched. ---
    {
      const oldTruth = manifest({ commit: 'c'.repeat(40), runId: '10' });
      const newTruth = manifest({ commit: 'd'.repeat(40), runId: '11' });
      const cache = memoryCache();
      cache.saveCache({ runId: oldTruth.runId, manifest: oldTruth });
      const { fetcher, unzip, getArtifactDownloadCount } = fixture({ truth: newTruth });
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
      assert.equal(getArtifactDownloadCount(), 1, 'a cache entry bound to a superseded run must not be reused');
    }

    // --- Caching: a corrupted/tampered cache entry fails closed rather than silently
    // falling back to a fresh fetch, since something unexpected touched the cache file. ---
    {
      const truth = manifest();
      const cache = memoryCache();
      cache.saveCache({ runId: truth.runId, manifest: { ...truth, schemaVersion: 99 } });
      const { fetcher, unzip } = fixture({ truth });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...cache }), /schemaVersion/);
    }

    console.log('Pi production monitor self-test passed (independent selection, stale three-way agreement, fail-closed on every missing/invalid evidence path, SHA-bound caching).');
  })();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === '--self-test') {
    await selfTest();
  } else {
    try {
      const truth = await runMonitor();
      console.log('Live site, MCP and the latest successful deploy\'s artifact all agree: ' + JSON.stringify(truth));
    } catch (err) {
      console.error('Pi production monitor check failed: ' + err.message);
      process.exitCode = 1;
    }
  }
}
