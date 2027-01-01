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
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SITE, validateManifest, check } from './check-production-mcp.mjs';

const OWNER = 'Kaine-source';
const REPO = 'cohenholmes';
const WORKFLOW = 'deploy.yml';
const DEPLOY_JOB_NAME = 'deploy';
const ARTIFACT_NAME = 'expected-content-manifest';
const ARTIFACT_ENTRY = 'expected-content.json';
const CACHE_PATH = process.env.PI_MONITOR_CACHE_PATH || join(tmpdir(), 'cohenholmes-expected-content-cache.json');
const API_TIMEOUT_MS = 10_000;
const MAX_RUNS_TO_SCAN = 20; // bounded lookback - never an unbounded scan through history
const MAX_ARTIFACT_ZIP_BYTES = 5 * 1024 * 1024; // the manifest is a few hundred bytes; anything near this is already very wrong

function authHeaders(token) {
  assert(token, 'A GitHub token is required (set GITHUB_TOKEN) - failing closed rather than guessing without one.');
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

async function listRecentRuns(fetcher, token) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/runs?branch=main&per_page=${MAX_RUNS_TO_SCAN}`;
  const res = await fetcher(url, { headers: authHeaders(token), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  assert(res.ok, `Could not list deploy runs (HTTP ${res.status}) - failing closed.`);
  const body = await res.json();
  assert(Array.isArray(body.workflow_runs), 'Deploy runs listing had an unexpected shape - failing closed.');
  return body.workflow_runs;
}

// Deliberately the DEPLOY JOB's own conclusion (its latest attempt only), never the
// overall workflow run's conclusion. The workflow also has an mcp-health job (still
// present, still known to fail - see docs/pi-production-check.md) that runs `needs:
// deploy`; a run's overall status reflects BOTH jobs, so a run where deploy genuinely
// succeeded but mcp-health failed (as it currently always does) would never show up
// under a plain status=success filter on the run itself. That would make this filter
// skip every real recent deploy and land on some much older, unrelated success instead.
async function getDeployJobConclusion(fetcher, token, runId) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/runs/${runId}/jobs?filter=latest`;
  const res = await fetcher(url, { headers: authHeaders(token), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  assert(res.ok, `Could not list jobs for run ${runId} (HTTP ${res.status}) - failing closed.`);
  const body = await res.json();
  const job = body.jobs?.find((j) => j.name === DEPLOY_JOB_NAME);
  return job?.conclusion ?? null;
}

// Independent source of truth #1: what does GitHub itself say the latest successful
// DEPLOY actually was - scanning a bounded window of recent runs, newest first, by each
// run's OWN deploy job conclusion (see getDeployJobConclusion above for why not the
// run's overall status). Stops at the first match; does not keep scanning "just in
// case" once one is found, and does not widen the search if that run later turns out to
// be missing other evidence (see the artifact-fetching functions below, and the
// "missing evidence for the newest deploy" self-test case) - a run either has usable
// evidence or this fails closed, it never silently substitutes a different run's.
async function selectLatestSuccessfulRun(fetcher, token) {
  const runs = await listRecentRuns(fetcher, token);
  assert(runs.length > 0, 'No deploy runs were found at all - failing closed.');
  for (const run of runs) {
    const conclusion = await getDeployJobConclusion(fetcher, token, run.id);
    if (conclusion === 'success') {
      return { runId: String(run.id), headSha: run.head_sha, runAttempt: String(run.run_attempt) };
    }
  }
  throw new Error(`No run in the last ${runs.length} had a successful deploy job - failing closed.`);
}

async function findManifestArtifact(fetcher, token, runId) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/runs/${runId}/artifacts`;
  const res = await fetcher(url, { headers: authHeaders(token), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  assert(res.ok, `Could not list artifacts for run ${runId} (HTTP ${res.status}) - failing closed.`);
  const body = await res.json();
  const artifact = body.artifacts?.find((a) => a.name === ARTIFACT_NAME && !a.expired);
  assert(artifact, `Run ${runId}'s "${ARTIFACT_NAME}" artifact is missing or expired - failing closed, not falling back to a different run's evidence.`);
  return artifact;
}

async function downloadArtifactZip(fetcher, token, artifact) {
  const res = await fetcher(artifact.archive_download_url, { headers: authHeaders(token), signal: AbortSignal.timeout(20_000) });
  assert(res.ok, `Could not download artifact ${artifact.id} (HTTP ${res.status}) - failing closed.`);
  const buf = Buffer.from(await res.arrayBuffer());
  assert(
    buf.length <= MAX_ARTIFACT_ZIP_BYTES,
    `Artifact ${artifact.id} is ${buf.length} bytes, over the ${MAX_ARTIFACT_ZIP_BYTES}-byte sanity limit for a one-file JSON manifest - failing closed rather than processing it.`,
  );
  return buf;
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
  const res = await fetcher(SITE + '/expected-content.json', { cache: 'no-cache', signal: AbortSignal.timeout(API_TIMEOUT_MS) });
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
// Private (owner-only) and atomic: a temp file in the same directory, written with
// restrictive permissions, then renamed into place - rename is atomic on the same
// filesystem, so a reader never observes a partially-written file, and a predictable
// shared-tmp-directory filename can't be read or raced by another local user.
function defaultSaveCache(entry) {
  const tmpPath = `${CACHE_PATH}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(entry), { mode: 0o600 });
  renameSync(tmpPath, CACHE_PATH);
}

// The identity check at the heart of fixing two related gaps at once: (1) a correctly-
// selected run's artifact could itself claim to be a different run/commit (mislabelled,
// stale, or just wrong) - the previous version fetched "the artifact for run X" and
// trusted whatever commit/runId it found inside without ever checking those matched X;
// (2) the same check has to run on a CACHE HIT too, not just a fresh fetch - a cache
// entry is keyed by an outer {runId, manifest} wrapper, and an outer runId alone being
// right says nothing about whether the INNER manifest.runId/commit/runAttempt actually
// agree with it (a relabelled or corrupted cache entry could have the right outer key
// and the wrong inner content). Both paths call this same function so neither can skip
// it.
function assertManifestMatchesSelectedRun(manifest, selected) {
  assert.deepEqual(
    { runId: manifest.runId, runAttempt: manifest.runAttempt, commit: manifest.commit },
    { runId: selected.runId, runAttempt: selected.runAttempt, commit: selected.headSha },
    `The artifact's own identity (run ${manifest.runId} attempt ${manifest.runAttempt}, commit ${manifest.commit}) doesn't match the independently-selected run (run ${selected.runId} attempt ${selected.runAttempt}, commit ${selected.headSha}) - refusing to trust it, regardless of where it came from.`,
  );
  return manifest;
}

// Cached strictly bound to the exact run it was fetched for - reused only while that
// run is STILL the independently-selected latest successful one. Any mismatch between
// the cached runId and the freshly-selected one invalidates it outright (no "probably
// still fine" path), and a cache entry that fails its own strict validation - or whose
// inner identity doesn't match what it claims to be bound to - is treated as broken
// evidence, not silently discarded in favour of a fresh fetch: something tampered with
// or corrupted the file, and that's worth failing loudly over rather than quietly
// working around.
async function getArtifactManifestCached(fetcher, token, selected, { unzip = defaultUnzipEntry, loadCache = defaultLoadCache, saveCache = defaultSaveCache } = {}) {
  const cached = loadCache();
  if (cached && cached.runId === selected.runId) {
    validateManifest(cached.manifest);
    return assertManifestMatchesSelectedRun(cached.manifest, selected);
  }
  const manifest = await fetchArtifactManifest(fetcher, token, selected.runId, unzip);
  assertManifestMatchesSelectedRun(manifest, selected);
  saveCache({ runId: selected.runId, manifest });
  return manifest;
}

// The actual check. Every piece of evidence is fetched independently of every other
// piece - nothing here trusts the live site's self-description of anything, which is
// exactly the gap that let a stale deploy pass as healthy before.
export async function runMonitor({ fetcher = fetch, token = process.env.GITHUB_TOKEN, unzip, loadCache, saveCache } = {}) {
  const selected = await selectLatestSuccessfulRun(fetcher, token);
  const truth = await getArtifactManifestCached(fetcher, token, selected, { unzip, loadCache, saveCache });

  const publicManifest = await fetchPublicManifest(fetcher);
  const truthContent = { commit: truth.commit, title: truth.title, link: truth.link };
  const publicContent = { commit: publicManifest.commit, title: publicManifest.title, link: publicManifest.link };
  assert.deepEqual(
    publicContent,
    truthContent,
    `The live site's own expected-content.json (commit ${publicManifest.commit}) doesn't match the latest successful deploy's artifact (run ${selected.runId}, commit ${truth.commit}) - the live manifest is stale or wrong, even though it's internally well-formed. Refusing to treat it as evidence of anything.`,
  );

  await check({ title: truth.title, link: truth.link }, fetcher);
  return truth;
}

function selfTest() {
  const manifest = (overrides) => ({
    schemaVersion: 2,
    commit: 'b'.repeat(40),
    runId: '42',
    runAttempt: '1',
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

  // Builds a fake fetcher simulating a bounded window of recent workflow runs (newest
  // first, as GitHub returns them), each with its own deploy-job conclusion and
  // (optionally) an artifact whose CONTENT is supplied directly - tests can give a run's
  // artifact a manifest whose own identity doesn't match that run, exactly the gap
  // findings 2/3 closed. `live` is what the public manifest/blog/MCP currently serve,
  // deliberately independent of any run's artifact so tests can make them disagree.
  //
  // The fake "zip" downloaded for a run's artifact is just that artifact manifest's own
  // JSON text, and the `unzip` passed to runMonitor in these tests is a trivial
  // passthrough (`(buf) => buf.toString('utf8')`) - the real `unzip` CLI integration is
  // exercised separately (see the standalone check elsewhere), so these tests focus
  // purely on the selection/binding/caching logic itself.
  function fixture({
    runs = [{ run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: manifest() }],
    live,
    runsStatus = 200,
    jobsStatusById = {},
    artifactsStatusById = {},
    downloadStatusById = {},
    publicManifestStatus = 200,
    mcpOk = true,
  } = {}) {
    const effectiveLive = live ?? runs.find((r) => r.deployConclusion === 'success')?.artifact ?? manifest();
    const downloadCounts = {};
    const fetcher = async (url, opts) => {
      if (typeof url === 'string' && url.includes(`/actions/workflows/${WORKFLOW}/runs`)) {
        if (runsStatus !== 200) return new Response(null, { status: runsStatus });
        return new Response(JSON.stringify({ workflow_runs: runs.map((r) => r.run) }));
      }
      const jobsMatch = typeof url === 'string' && url.match(/\/actions\/runs\/(\d+)\/jobs/);
      if (jobsMatch) {
        const id = Number(jobsMatch[1]);
        if ((jobsStatusById[id] ?? 200) !== 200) return new Response(null, { status: jobsStatusById[id] });
        const entry = runs.find((r) => r.run.id === id);
        const jobs = entry ? [{ name: DEPLOY_JOB_NAME, conclusion: entry.deployConclusion }] : [];
        return new Response(JSON.stringify({ jobs }));
      }
      const artifactsMatch = typeof url === 'string' && url.match(/\/actions\/runs\/(\d+)\/artifacts$/);
      if (artifactsMatch) {
        const id = Number(artifactsMatch[1]);
        if ((artifactsStatusById[id] ?? 200) !== 200) return new Response(null, { status: artifactsStatusById[id] });
        const entry = runs.find((r) => r.run.id === id);
        const artifacts = entry?.artifact
          ? [{ id: id * 1000 + 1, name: ARTIFACT_NAME, expired: false, archive_download_url: `https://api.github.com/fake-download/${id}` }]
          : [];
        return new Response(JSON.stringify({ artifacts }));
      }
      const downloadMatch = typeof url === 'string' && url.match(/fake-download\/(\d+)$/);
      if (downloadMatch) {
        const id = Number(downloadMatch[1]);
        downloadCounts[id] = (downloadCounts[id] || 0) + 1;
        if ((downloadStatusById[id] ?? 200) !== 200) return new Response(null, { status: downloadStatusById[id] });
        const entry = runs.find((r) => r.run.id === id);
        return new Response(JSON.stringify(entry.artifact));
      }
      if (url === SITE + '/expected-content.json') {
        if (publicManifestStatus !== 200) return new Response(null, { status: publicManifestStatus });
        return new Response(JSON.stringify(effectiveLive));
      }
      if (url === SITE + '/blog/') {
        return new Response(htmlFor(mcpOk ? effectiveLive : { ...effectiveLive, title: 'Wrong' }));
      }
      assert(url.includes('cohenholmes-blog-mcp'), 'unexpected fetch in self-test fixture: ' + url);
      const message = JSON.parse(opts.body);
      if (message.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26' } }), {
          headers: { 'content-type': 'application/json', 'Mcp-Session-Id': 'fixture-session' },
        });
      }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const content = mcpOk ? { title: effectiveLive.title, link: effectiveLive.link } : { title: 'Wrong', link: effectiveLive.link };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(content) }] } }), {
        headers: { 'content-type': 'application/json', 'Mcp-Session-Id': 'fixture-session' },
      });
    };
    const unzip = (buf) => buf.toString('utf8');
    return { fetcher, unzip, getDownloadCount: (id) => downloadCounts[id] || 0 };
  }

  return (async () => {
    // --- Happy path: everything agrees, nothing cached yet ---
    {
      const { fetcher, unzip } = fixture();
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() });
    }

    // --- The stale three-way agreement: public manifest, blog and MCP all agree with
    // EACH OTHER, but on an OLDER commit than the one the independently-selected latest
    // successful run's artifact actually contains. This is the exact failure mode Dot
    // reproduced against the previous design, which only checked internal consistency
    // and never cross-checked against an independent source - it must be rejected. ---
    {
      const truthManifest = manifest({ commit: 'b'.repeat(40), runId: '42', title: 'New post', link: SITE + '/blog/new-post/' });
      const staleLive = manifest({ commit: 'a'.repeat(40), runId: '41', title: 'Old post', link: SITE + '/blog/old-post/' });
      const runs = [{ run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: truthManifest }];
      const { fetcher, unzip } = fixture({ runs, live: staleLive });
      await assert.rejects(
        runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }),
        /doesn.t match the latest successful deploy.s artifact/,
        'stale three-way agreement (manifest+blog+MCP all agree on old content) must be rejected, not reported healthy',
      );
    }

    // --- Finding 1 (Dot's review): the newest run's deploy job succeeded, but its
    // overall workflow conclusion would read as "failure" because mcp-health (still
    // present, still known to fail) is part of the same run - selection must go by the
    // deploy job's own conclusion, never the run's overall status, which this fixture
    // deliberately sets to "failure" on the newest run to prove it's ignored. An older
    // run with overall success must NOT be preferred once the newer one's job-level
    // evidence is available. ---
    {
      const newManifest = manifest({ commit: 'b'.repeat(40), runId: '42', runAttempt: '1', title: 'New post', link: SITE + '/blog/new-post/' });
      const oldManifest = manifest({ commit: 'a'.repeat(40), runId: '41', runAttempt: '1', title: 'Old post', link: SITE + '/blog/old-post/' });
      const runs = [
        { run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'failure' }, deployConclusion: 'success', artifact: newManifest },
        { run: { id: 41, head_sha: 'a'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: oldManifest },
      ];
      const { fetcher, unzip } = fixture({ runs, live: newManifest });
      const truth = await runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() });
      assert.equal(truth.runId, '42', 'the newer run must be selected by its own deploy job conclusion, even though its overall workflow status would read as failure (finding 1)');
    }

    // --- Finding 2 (Dot's review): the independently-selected run is correctly B, but
    // the artifact fetched for B's own run id contains a manifest whose embedded
    // runId/commit/runAttempt claim to be A's - mislabelled, stale, or just wrong. The
    // previous version discarded headSha after selection and never checked the
    // artifact's own identity against it; it must be rejected here. ---
    {
      const wrongInnerIdentity = manifest({ commit: 'a'.repeat(40), runId: '41', runAttempt: '1', title: 'Old post', link: SITE + '/blog/old-post/' });
      const runs = [{ run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: wrongInnerIdentity }];
      const { fetcher, unzip } = fixture({ runs });
      await assert.rejects(
        runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }),
        /doesn.t match the independently-selected run/,
        'an artifact whose own identity disagrees with the run it was fetched for must be rejected (finding 2)',
      );
    }

    // --- Finding 3 (Dot's review): a cache entry whose OUTER wrapper is relabelled to
    // the selected run's id, but whose INNER manifest content still belongs to an older
    // run - the previous version only checked the outer runId on a cache hit, never the
    // inner identity, so a relabelled cache entry passed straight through. ---
    {
      const staleInner = manifest({ commit: 'a'.repeat(40), runId: '41', runAttempt: '1', title: 'Old post', link: SITE + '/blog/old-post/' });
      const cache = memoryCache();
      cache.saveCache({ runId: '42', manifest: staleInner }); // outer says 42 (current), inner still says 41
      const runs = [{ run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: manifest() }];
      const { fetcher, unzip } = fixture({ runs });
      await assert.rejects(
        runMonitor({ fetcher, token: 'fake-token', unzip, ...cache }),
        /doesn.t match the independently-selected run/,
        'a cache entry relabelled with the right outer runId but the wrong inner identity must be rejected, not trusted (finding 3)',
      );
    }

    // --- Missing evidence for the newest deploy: the newest run (B) has a successful
    // deploy job but NO artifact at all; an OLDER run (A) has both a successful deploy
    // job AND a perfectly valid artifact. The monitor must fail closed on B's missing
    // evidence - it must NOT silently fall back to A's evidence instead, which would
    // mean happily reporting healthy against content that isn't actually the latest. ---
    {
      const oldManifest = manifest({ commit: 'a'.repeat(40), runId: '41', runAttempt: '1' });
      const runs = [
        { run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: null },
        { run: { id: 41, head_sha: 'a'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: oldManifest },
      ];
      const { fetcher, unzip } = fixture({ runs, live: oldManifest });
      await assert.rejects(
        runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }),
        /artifact is missing or expired/,
        'the newest successful deploy lacking an artifact must fail closed, never fall back to an older run\'s evidence',
      );
    }

    // --- Fail-closed: no run at all has a successful deploy job within the scan window ---
    {
      const runs = [
        { run: { id: 42, head_sha: 'b'.repeat(40), run_attempt: 1, conclusion: 'failure' }, deployConclusion: 'failure', artifact: null },
        { run: { id: 41, head_sha: 'a'.repeat(40), run_attempt: 2, conclusion: 'failure' }, deployConclusion: 'failure', artifact: null },
      ];
      const { fetcher } = fixture({ runs });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', ...memoryCache() }), /No run in the last \d+ had a successful deploy job/);
    }

    // --- Fail-closed: no deploy runs exist at all ---
    {
      const fetcher = async (url) => {
        if (typeof url === 'string' && url.includes('/actions/workflows/')) return new Response(JSON.stringify({ workflow_runs: [] }));
        throw new Error('should not reach any other endpoint when no runs were found');
      };
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', ...memoryCache() }), /No deploy runs were found/);
    }

    // --- Fail-closed: the runs listing itself is unreachable ---
    {
      const { fetcher, unzip } = fixture({ runsStatus: 500 });
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...memoryCache() }), /Could not list deploy runs/);
    }

    // --- Fail-closed: the artifact download itself fails ---
    {
      const { fetcher, unzip } = fixture({ downloadStatusById: { 42: 503 } });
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
      const { fetcher, unzip, getDownloadCount } = fixture();
      const cache = memoryCache();
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
      assert.equal(getDownloadCount(42), 1, 'first call should fetch the artifact once');
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
      assert.equal(getDownloadCount(42), 1, 'second call for the same run must reuse the cache, not re-download the artifact');
    }

    // --- Caching: a cache bound to an OLDER run must never be reused once a newer
    // successful run exists - it has to be invalidated and re-fetched. ---
    {
      const oldManifest = manifest({ commit: 'c'.repeat(40), runId: '10', runAttempt: '1' });
      const newManifest = manifest({ commit: 'd'.repeat(40), runId: '11', runAttempt: '1' });
      const cache = memoryCache();
      cache.saveCache({ runId: '10', manifest: oldManifest });
      const runs = [{ run: { id: 11, head_sha: 'd'.repeat(40), run_attempt: 1, conclusion: 'success' }, deployConclusion: 'success', artifact: newManifest }];
      const { fetcher, unzip, getDownloadCount } = fixture({ runs, live: newManifest });
      await runMonitor({ fetcher, token: 'fake-token', unzip, ...cache });
      assert.equal(getDownloadCount(11), 1, 'a cache entry bound to a superseded run must not be reused');
    }

    // --- Caching: a corrupted/tampered cache entry (bad schema) fails closed rather
    // than silently falling back to a fresh fetch. ---
    {
      const cache = memoryCache();
      cache.saveCache({ runId: '42', manifest: { ...manifest(), schemaVersion: 99 } });
      const { fetcher, unzip } = fixture();
      await assert.rejects(runMonitor({ fetcher, token: 'fake-token', unzip, ...cache }), /schemaVersion/);
    }

    console.log('Pi production monitor self-test passed (deploy-job-level selection, manifest identity binding (fresh fetch and cache hit), stale three-way agreement, missing evidence for the newest deploy, fail-closed on every other missing/invalid evidence path, SHA-bound caching).');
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
