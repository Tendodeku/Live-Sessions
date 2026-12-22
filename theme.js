/** @param {string} theme @returns {boolean} */
export const isDark = theme => (theme === 'dark') || (theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);

const LOOKS = ['quiet', 'accent', 'panels', 'aurora', 'colours', 'neon', 'roomy', 'paper'];
const DARK_BGS = { black: '#000000', deep: '#070707', soft: '#101010' };
const DEFAULT_ACCENT = '#e5484d';

/**
 * Apply the theme (light/dark), the look, the dark background and the accent colour to this page.
 * @param {{ theme?: string, look?: string, dark_bg?: string, accent?: string }} settings
 */
function apply({ theme, look, dark_bg, accent, panel_size, density }) {
    const body = document.body;
    body.classList.toggle('dark', isDark(theme));
    for (const name of LOOKS)
        body.classList.toggle(`look-${name}`, name === (LOOKS.includes(look) ? look : 'accent'));
    body.style.setProperty('--dark-bg', DARK_BGS[dark_bg] ?? (/^#[0-9a-f]{6}$/i.test(dark_bg ?? '') ? dark_bg : DARK_BGS.deep));
    for (const size of ['small', 'medium', 'large'])
        body.classList.toggle(`size-${size}`, size === (['small', 'large'].includes(panel_size) ? panel_size : 'medium'));
    body.classList.toggle('compact', density === 'compact');
    body.style.setProperty('--accent', /^#[0-9a-f]{6}$/i.test(accent ?? '') ? accent : DEFAULT_ACCENT);
}

const KEYS = ['theme', 'look', 'dark_bg', 'accent', 'panel_size', 'density'];
const load = () => browser.storage.local.get(KEYS).then(apply);
load();
browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && KEYS.some(key => key in changes))
        load();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', load);
