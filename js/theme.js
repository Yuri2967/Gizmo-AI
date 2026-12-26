/* Loaded before the page is drawn, so a dark theme never flashes white. */
(function () {
    'use strict';
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    function apply() {
        const saved = localStorage.getItem('theme');
        const theme = saved === 'dark' || saved === 'light' ? saved : system.matches ? 'dark' : 'light';
        document.documentElement.dataset.theme = theme;
        document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#161617' : '#FFFFFF';
    }
    system.addEventListener('change', apply);
    window.Gizmo = { applyTheme: apply };
    apply();
})();
