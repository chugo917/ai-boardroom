// Runs before the page is drawn, so a chosen theme or text size never flashes.
document.documentElement.dataset.theme = localStorage.getItem('theme') ?? 'auto';
document.documentElement.dataset.size = localStorage.getItem('size') ?? 'medium';
