// Applies the saved light/dark choice before first paint (only the theme name is stored on the device).
try { const t = localStorage.getItem('notes-theme'); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch (e) {}
