(() => {
  // Festive window: all of December through 6 January — checked against the
  // viewer's own clock each visit, so this turns itself on and off every year
  // without a rebuild.
  function isFestiveSeason(date) {
    const month = date.getMonth(); // 0-indexed: 11 = December, 0 = January
    if (month === 11) return true;
    if (month === 0) return date.getDate() <= 6;
    return false;
  }
  if (!isFestiveSeason(new Date())) return;

  const brand = document.querySelector('.pagehead .brand');
  if (brand) {
    const flake = document.createElement('span');
    flake.textContent = ' \u2744';
    flake.setAttribute('aria-hidden', 'true');
    flake.className = 'festive-flake';
    brand.appendChild(flake);
  }

  // Gentle snowfall only — skipped entirely for reduced-motion, rather than
  // rendered motionless (a screenful of frozen flakes looks like a bug).
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const container = document.createElement('div');
  container.className = 'festive-snow';
  container.setAttribute('aria-hidden', 'true');
  const FLAKE_COUNT = 16;
  for (let i = 0; i < FLAKE_COUNT; i++) {
    const el = document.createElement('span');
    el.className = 'snowflake';
    el.textContent = '\u2744';
    el.style.left = `${Math.random() * 100}%`;
    el.style.animationDuration = `${10 + Math.random() * 10}s`;
    el.style.animationDelay = `${Math.random() * -20}s`;
    el.style.fontSize = `${8 + Math.random() * 8}px`;
    el.style.opacity = `${0.2 + Math.random() * 0.3}`;
    container.appendChild(el);
  }
  document.body.appendChild(container);
})();
