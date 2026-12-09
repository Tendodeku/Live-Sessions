// Ask for a window name for an action started from the right-click menu (see background/ls.menu.js#openPrompt)

/** @type {import('../background/ls.menu.js').PromptRequest} */
const request = JSON.parse(new URLSearchParams(location.search).get('request') ?? '{}');

const TEXTS = {
    name: ['Window name', 'Saved windows keep their tabs as bookmarks. Leave blank to remove the name.', 'Save'],
    stash: ['Name this window to stash it', 'It will close and wait under "Stashed" in the sidebar.', 'Stash'],
    duplicate: ['Name for the copy', 'Opens the same tabs in a new saved window. The original is left alone.', 'Duplicate'],
    newNamed: ['Name for the new window', 'The tab moves into a new window that stays saved.', 'Create'],
};
const [text, hint, ok] = TEXTS[request.action] ?? TEXTS.name;
const $name = /** @type {HTMLInputElement} */ (document.getElementById('name'));
document.getElementById('text').textContent = text;
document.getElementById('hint').textContent = hint;
document.getElementById('ok').textContent = ok;
document.title = `${text} – Live Sessions`;
$name.value = request.value ?? '';
$name.focus();
$name.select();

const finish = name => browser.runtime.sendMessage({ type: 'menuPrompt', request, name }).finally(() => window.close());

document.getElementById('form').addEventListener('submit', event => {
    event.preventDefault();
    const name = $name.value.trim();
    if (!name && request.action !== 'name') {
        $name.focus();
        return;
    }
    finish(name);
});
document.getElementById('cancel').addEventListener('click', () => window.close());
addEventListener('keydown', event => event.key === 'Escape' && window.close());
