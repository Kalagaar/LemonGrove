// Loaded before the page is drawn, so that a chosen theme does not flash the other one first.
try { const t = localStorage.getItem('theme'); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch { /* storage is off: follow the system */ }
