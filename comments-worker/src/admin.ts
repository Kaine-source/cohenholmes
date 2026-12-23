// A plain, functional admin page — this is a tool for one person, not a public
// page, so it doesn't need to match the main site's design system, just be clean
// and legible. It calls the JSON admin API below with `credentials: 'include'` so
// the Cloudflare Access cookie rides along automatically.
export function renderAdminPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Comment moderation</title>
<style>
  :root{ --navy:#0F1E33; --cream:#F7F4EF; --accent:#C8622A; --line:#E3DFD3; }
  *{ box-sizing:border-box; }
  body{
    margin:0; padding:24px; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
    background:var(--cream); color:var(--navy);
  }
  h1{ font-size:1.4rem; margin:0 0 20px; }
  .empty{ color:#6B6975; }
  .comment{
    background:#fff; border:1px solid var(--line); border-radius:10px;
    padding:16px 18px; margin-bottom:14px;
  }
  .meta{ font-size:0.78rem; color:#6B6975; margin-bottom:8px; }
  .message{ white-space:pre-wrap; margin:0 0 14px; line-height:1.5; }
  .actions{ display:flex; gap:10px; }
  button{
    font:inherit; font-size:0.88rem; padding:7px 16px; border-radius:100px; border:1px solid var(--line);
    cursor:pointer; background:var(--cream); color:var(--navy);
  }
  button.approve{ background:var(--navy); color:var(--cream); border-color:var(--navy); }
  button.reject{ background:#fff; color:#8B2E2E; border-color:#E3B8B8; }
  button:disabled{ opacity:0.5; cursor:default; }
</style>
</head>
<body>
  <h1>Pending comments</h1>
  <div id="list" class="empty">Loading…</div>

<script>
async function load() {
  const res = await fetch('/admin/api/comments', { credentials: 'include' });
  if (!res.ok) { document.getElementById('list').textContent = 'Failed to load (' + res.status + ').'; return; }
  const comments = await res.json();
  const list = document.getElementById('list');
  list.innerHTML = '';
  if (comments.length === 0) {
    list.textContent = 'Nothing pending.';
    list.className = 'empty';
    return;
  }
  list.className = '';
  for (const c of comments) {
    const card = document.createElement('div');
    card.className = 'comment';

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = (c.name || 'Anonymous') + ' · ' + c.post_path + ' · ' + new Date(c.created_at).toLocaleString('en-GB');
    card.appendChild(meta);

    const message = document.createElement('p');
    message.className = 'message';
    message.textContent = c.message; // textContent only — never render as HTML
    card.appendChild(message);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const approve = document.createElement('button');
    approve.className = 'approve';
    approve.textContent = 'Approve';
    approve.onclick = () => moderate(c.id, 'approved', card);

    const reject = document.createElement('button');
    reject.className = 'reject';
    reject.textContent = 'Reject';
    reject.onclick = () => moderate(c.id, 'rejected', card);

    actions.append(approve, reject);
    card.appendChild(actions);
    list.appendChild(card);
  }
}

async function moderate(id, status, card) {
  const buttons = card.querySelectorAll('button');
  buttons.forEach((b) => (b.disabled = true));
  const res = await fetch('/admin/api/comments/' + id, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  if (res.ok) {
    card.remove();
  } else {
    buttons.forEach((b) => (b.disabled = false));
    alert('Failed to update (' + res.status + ').');
  }
}

load();
</script>
</body>
</html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}
