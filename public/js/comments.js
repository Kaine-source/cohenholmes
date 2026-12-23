(() => {
  const root = document.getElementById('comments');
  if (!root) return;

  const SITE_KEY = '0x4AAAAAAG92FdsyI_wuKObj';
  const API = '/api/comments';
  const path = window.location.pathname;

  const list = root.querySelector('.comment-list');
  const listStatus = root.querySelector('.comment-list-status');
  const form = root.querySelector('form');
  const nameInput = form.elements.namedItem('name');
  const messageInput = form.elements.namedItem('message');
  const count = root.querySelector('.comment-count');
  const widget = root.querySelector('.comment-turnstile');
  const button = form.querySelector('button');
  const status = root.querySelector('.comment-status');

  let token = '';
  let widgetId = null;

  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle('is-error', isError);
  };

  const updateCount = () => {
    count.textContent = `${messageInput.value.length} / ${messageInput.maxLength} characters`;
  };

  function renderComment(comment) {
    const item = document.createElement('li');
    const meta = document.createElement('p');
    const author = document.createElement('strong');
    const time = document.createElement('time');
    const body = document.createElement('p');
    const date = new Date(comment.created_at);

    meta.className = 'comment-meta';
    author.textContent = comment.name || 'Anonymous';
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    meta.append(author, ' \u00b7 ', time);

    body.className = 'comment-body';
    body.textContent = comment.message;

    item.append(meta, body);
    return item;
  }

  async function loadComments() {
    try {
      const response = await fetch(`${API}?path=${encodeURIComponent(path)}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const comments = await response.json();
      list.replaceChildren(...comments.map(renderComment));
      listStatus.textContent = comments.length ? '' : 'No comments yet.';
    } catch {
      listStatus.textContent = 'Comments could not be loaded.';
    }
  }

  const turnstileFailed = () => setStatus('The verification check could not load. Reload the page to try again.', true);

  function loadTurnstile() {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => {
      widgetId = window.turnstile.render(widget, {
        sitekey: SITE_KEY,
        theme: 'light',
        size: 'flexible',
        callback: (value) => { token = value; },
        'expired-callback': () => { token = ''; },
        'error-callback': () => { token = ''; },
      });
    };
    script.onerror = turnstileFailed;
    document.head.append(script);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const message = messageInput.value.trim();
    if (!message) {
      setStatus('Please write a message first.', true);
      messageInput.focus();
      return;
    }
    if (!token) {
      setStatus('Please complete the verification check, then submit again.', true);
      return;
    }

    button.disabled = true;
    setStatus('Sending\u2026');
    try {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, name: nameInput.value.trim(), message, turnstileToken: token }),
      });
      if (response.status === 201) {
        form.reset();
        updateCount();
        setStatus('Thanks! Your comment will appear once it\u2019s approved');
      } else {
        const known = [400, 403, 429].includes(response.status);
        const data = known ? await response.json().catch(() => ({})) : {};
        setStatus(data.error || 'Something went wrong. Please try again.', true);
      }
    } catch {
      setStatus('Something went wrong. Please try again.', true);
    } finally {
      button.disabled = false;
      // Turnstile tokens are single-use.
      token = '';
      if (widgetId !== null) window.turnstile.reset(widgetId);
    }
  });

  messageInput.addEventListener('input', updateCount);
  updateCount();
  loadComments();

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      loadTurnstile();
    }, { rootMargin: '400px 0px' });
    observer.observe(root);
  } else {
    loadTurnstile();
  }
})();
