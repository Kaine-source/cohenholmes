interface TurnstileResponse {
  success: boolean;
  hostname?: string;
}

// Checking the response's `hostname` (the hostname the widget was rendered on, per
// Cloudflare) stops a token issued for some other site — e.g. the same site key
// accidentally reused, or a token lifted from a different page — being replayed
// against this endpoint.
export async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp: string,
  expectedHostname: string
): Promise<boolean> {
  if (!token) return false;
  const body = new URLSearchParams({ secret, response: token, remoteip: remoteIp });
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!response.ok) return false;
  const data = (await response.json()) as TurnstileResponse;
  return data.success === true && data.hostname === expectedHostname;
}
