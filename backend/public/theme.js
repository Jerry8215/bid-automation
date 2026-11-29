// Loaded before the stylesheet, so a saved light/dark choice never flashes the other theme.
try {
  const t = localStorage.getItem('bid-desk-theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch { /* storage blocked: follow the system theme */ }
