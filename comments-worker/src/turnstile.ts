interface TurnstileResponse {
  success: boolean;
}

export async function verifyTurnstile(token: string, secret: string, remoteIp: string): Promise<boolean> {
  if (!token) return false;
  const body = new URLSearchParams({ secret, response: token, remoteip: remoteIp });
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!response.ok) return false;
  const data = (await response.json()) as TurnstileResponse;
  return data.success === true;
}
