import { renderAdminPage } from './admin.ts';
import { verifyAccessJwt } from './access.ts';
import { hashIp, timingSafeEqual } from './crypto.ts';
import {
  getApprovedComments,
  getPendingCount,
  listPendingComments,
  runRetentionCleanup,
  setCommentStatus,
  tryInsertComment,
} from './db.ts';
import { verifyTurnstile } from './turnstile.ts';
import type { Env } from './types.ts';
import { isValidPostPath } from './validation.ts';

const MAX_NAME_LENGTH = 60;
const MAX_MESSAGE_LENGTH = 1500;

function corsHeaders(env: Env): HeadersInit {
  return {
    'access-control-allow-origin': env.ALLOWED_ORIGIN,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
  };
}

function json(data: unknown, env: Env, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...corsHeaders(env), ...init.headers },
  });
}

async function handleGetComments(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).searchParams.get('path');
  if (!path) return json({ error: 'Missing path parameter' }, env, { status: 400 });
  if (!isValidPostPath(path)) return json({ error: 'Invalid path' }, env, { status: 400 });
  const comments = await getApprovedComments(env, path);
  return json(comments, env);
}

async function handlePostComment(request: Request, env: Env): Promise<Response> {
  let body: { path?: unknown; name?: unknown; message?: unknown; turnstileToken?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, env, { status: 400 });
  }

  const path = typeof body.path === 'string' ? body.path : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, MAX_NAME_LENGTH) : '';
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken : '';

  if (!path || !message) return json({ error: 'path and message are required' }, env, { status: 400 });
  if (message.length > MAX_MESSAGE_LENGTH) {
    return json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer` }, env, { status: 400 });
  }
  if (!isValidPostPath(path)) return json({ error: 'Invalid path' }, env, { status: 400 });

  const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
  const expectedHostname = new URL(env.ALLOWED_ORIGIN).hostname;

  const turnstileOk = await verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET_KEY, ip, expectedHostname);
  if (!turnstileOk) return json({ error: 'Turnstile verification failed' }, env, { status: 403 });

  const ipHash = await hashIp(ip, env.IP_HASH_SECRET);
  const inserted = await tryInsertComment(env, { postPath: path, name: name || null, message, ipHash });
  if (!inserted) {
    return json({ error: 'Too many comments from this address — try again later' }, env, { status: 429 });
  }

  return json({ status: 'pending' }, env, { status: 201 });
}

async function handlePendingCount(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
  if (!token || !timingSafeEqual(token, env.PI_BEARER_TOKEN)) {
    return json({ error: 'Unauthorized' }, env, { status: 401 });
  }
  const pending = await getPendingCount(env);
  return json({ pending }, env);
}

async function requireAccess(request: Request, env: Env): Promise<boolean> {
  const jwt = request.headers.get('cf-access-jwt-assertion');
  const claims = await verifyAccessJwt(jwt, env);
  return claims !== null;
}

async function handleAdminList(request: Request, env: Env): Promise<Response> {
  if (!(await requireAccess(request, env))) return json({ error: 'Unauthorized' }, env, { status: 401 });
  const pending = await listPendingComments(env);
  return json(pending, env);
}

async function handleAdminModerate(request: Request, env: Env, id: string): Promise<Response> {
  // Cloudflare Access authenticates via a cookie that browsers attach automatically,
  // so without this check a malicious page could still ride that cookie to submit a
  // moderation action on the admin's behalf (CSRF) even though Access itself would
  // let the request through. Checked before the (costlier) Access JWT verification.
  if (request.headers.get('origin') !== env.ALLOWED_ORIGIN) {
    return json({ error: 'Invalid origin' }, env, { status: 403 });
  }
  if (!(await requireAccess(request, env))) return json({ error: 'Unauthorized' }, env, { status: 401 });
  let body: { status?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, env, { status: 400 });
  }
  if (body.status !== 'approved' && body.status !== 'rejected') {
    return json({ error: "status must be 'approved' or 'rejected'" }, env, { status: 400 });
  }
  const updated = await setCommentStatus(env, id, body.status);
  if (!updated) return json({ error: 'Comment not found or already moderated' }, env, { status: 404 });
  return json({ status: body.status }, env);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders(env) });
    }

    if (path === '/api/comments' && request.method === 'GET') return handleGetComments(request, env);
    if (path === '/api/comments' && request.method === 'POST') return handlePostComment(request, env);
    if (path === '/api/comments/pending-count' && request.method === 'GET') return handlePendingCount(request, env);

    if (path === '/admin' && request.method === 'GET') return renderAdminPage();
    if (path === '/admin/api/comments' && request.method === 'GET') return handleAdminList(request, env);

    const moderateMatch = path.match(/^\/admin\/api\/comments\/([^/]+)$/);
    if (moderateMatch && request.method === 'POST') {
      return handleAdminModerate(request, env, moderateMatch[1]);
    }

    return new Response('Not found', { status: 404 });
  },

  // Daily, per wrangler.toml's `[triggers]` cron — see db.ts's runRetentionCleanup
  // for what it clears and why.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runRetentionCleanup(env));
  },
};
