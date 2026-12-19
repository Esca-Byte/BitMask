// ─────────────────────────────────────────────────────────────
//  BitMask — Theme & Geometric Key Seal Helper
// ─────────────────────────────────────────────────────────────

(() => {
  const THEME_STORAGE_KEY = 'bitmask_theme';
  const LIGHT_THEME_COLOR = '#f1ebe3';
  const DARK_THEME_COLOR = '#0f1215';

  function getPreferredTheme() {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {}
    return 'dark';
  }

  function syncThemeUI(theme) {
    const isDark = theme === 'dark';
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', isDark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);

    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      const nextTitle = isDark ? 'Switch to daylight theme' : 'Switch to midnight slate theme';
      btn.setAttribute('aria-pressed', String(isDark));
      btn.setAttribute('aria-label', nextTitle);
      btn.setAttribute('title', nextTitle);
      const label = btn.querySelector('.theme-toggle-label');
      if (label) label.textContent = isDark ? 'Midnight' : 'Daylight';
      const sun = btn.querySelector('.theme-icon-sun');
      const moon = btn.querySelector('.theme-icon-moon');
      if (sun) sun.classList.toggle('hidden', isDark);
      if (moon) moon.classList.toggle('hidden', !isDark);
    });
  }

  function applyTheme(theme) {
    const normalized = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = normalized;
    document.documentElement.style.colorScheme = normalized;
    syncThemeUI(normalized);
  }

  function setTheme(theme) {
    const normalized = theme === 'dark' ? 'dark' : 'light';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    } catch {}
    applyTheme(normalized);
    window.dispatchEvent(new CustomEvent('bitmask:themechange', { detail: { theme: normalized } }));
  }

  function toggleTheme() {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    setTheme(current === 'dark' ? 'light' : 'dark');
  }

  // Draw a symmetric 5x5 architectural seal deterministically from a Peer ID
  function renderPeerSeal(canvas, rawId) {
    if (!canvas || !rawId) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const clean = String(rawId).replace(/[^0-9A-Fa-f]/g, '').toUpperCase() || '0000000000000000';
    const styles = getComputedStyle(document.documentElement);
    const primary = styles.getPropertyValue('--seal-primary').trim() || '#195848';
    const accent = styles.getPropertyValue('--seal-accent').trim() || '#955607';
    const bg = styles.getPropertyValue('--seal-bg').trim() || '#e8e2d9';

    const size = canvas.width;
    const pad = Math.round(size * 0.14);
    const cell = (size - pad * 2) / 5;

    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, size, size);

    // Build deterministic 3x5 mirrored bit matrix
    let seed = 0x811c9dc5;
    for (let i = 0; i < clean.length; i++) {
      seed ^= clean.charCodeAt(i);
      seed = Math.imul(seed, 0x01000193);
    }

    const useAccentColumn = (seed & 1) === 1;
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 3; col++) {
        const bitIdx = row * 3 + col;
        const hashVal = Math.imul(seed ^ (bitIdx * 2654435761), 0x45d9f3b);
        const on = ((hashVal >>> 29) & 1) === 1 || (row === 2 && col === 2);
        if (!on) continue;

        const isAccent = (useAccentColumn && row === 1 && col === 1) || (row === 3 && col === 2);
        ctx.fillStyle = isAccent ? accent : primary;

        const xL = pad + col * cell;
        const xR = pad + (4 - col) * cell;
        const y = pad + row * cell;
        const w = Math.ceil(cell - 0.6);

        ctx.fillRect(Math.round(xL), Math.round(y), w, w);
        if (col !== 2) {
          ctx.fillRect(Math.round(xR), Math.round(y), w, w);
        }
      }
    }
  }

  // Apply immediately in <head> before paint to prevent theme flash
  applyTheme(getPreferredTheme());

  document.addEventListener('DOMContentLoaded', () => {
    syncThemeUI(getPreferredTheme());
    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      btn.addEventListener('click', toggleTheme);
    });
  });

  window.BitMaskTheme = {
    getTheme: () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'),
    setTheme,
    toggleTheme,
    renderPeerSeal,
  };
})();
