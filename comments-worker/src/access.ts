// Verifies a Cloudflare Access JWT ourselves rather than trusting that the request
// reached us through Access at all. Access normally blocks unauthenticated traffic
// at the edge before it ever reaches this Worker, but if that's ever misconfigured
// (wrong hostname, a direct route, a policy accidentally removed), this is the
// second check that stops an unauthenticated request from reaching admin actions.

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
}

interface AccessCertsResponse {
  keys: Jwk[];
}

interface AccessClaims {
  aud: string[] | string;
  email?: string;
  exp: number;
  iss?: string;
  [key: string]: unknown;
}

let cachedCerts: { fetchedAt: number; certs: AccessCertsResponse } | null = null;
const CERTS_TTL_MS = 60 * 60 * 1000;

async function getCerts(teamDomain: string, forceRefresh = false): Promise<AccessCertsResponse> {
  if (!forceRefresh && cachedCerts && Date.now() - cachedCerts.fetchedAt < CERTS_TTL_MS) {
    return cachedCerts.certs;
  }
  const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`Fetching Access certs failed: HTTP ${response.status}`);
  const certs = (await response.json()) as AccessCertsResponse;
  cachedCerts = { fetchedAt: Date.now(), certs };
  return certs;
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function decodeJsonPart<T>(part: string): T {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(part))) as T;
}

/**
 * Verifies the `Cf-Access-Jwt-Assertion` header: signature, expiry, issuer, audience,
 * and that the email claim matches the one admin email this Worker trusts. Returns the
 * claims on success, or null on any failure — callers should treat null as "not
 * authorised" without distinguishing why.
 */
export async function verifyAccessJwt(
  jwt: string | null,
  env: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string; ADMIN_EMAIL: string }
): Promise<AccessClaims | null> {
  if (!jwt) return null;
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;

  let header: { kid: string; alg: string };
  let claims: AccessClaims;
  try {
    header = decodeJsonPart(headerPart);
    claims = decodeJsonPart(payloadPart);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;

  if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now()) return null;
  if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (!claims.email || claims.email.toLowerCase() !== env.ADMIN_EMAIL.toLowerCase()) return null;

  let certs = await getCerts(env.ACCESS_TEAM_DOMAIN);
  let jwk = certs.keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // The signing key may have rotated since our cache was last refreshed —
    // refetch once before concluding the JWT is actually invalid.
    certs = await getCerts(env.ACCESS_TEAM_DOMAIN, true);
    jwk = certs.keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signedData = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const signature = base64UrlToBytes(signaturePart);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signedData);

  return valid ? claims : null;
}
