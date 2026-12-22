// Catches buttons, messages, links and settings that point at something that isn't there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCRIPTS = ['background', 'manager', 'page'].flatMap(dir =>
    readdirSync(new URL(`../${dir}/`, import.meta.url)).filter(name => name.endsWith('.js')).map(name => `${dir}/${name}`));
const all = (text, regex) => [...text.matchAll(regex)].map(match => match[1]);

test('every message sent to the background has a handler', () => {
    const background = read('background/background.message.js');
    for (const path of SCRIPTS.filter(path => !path.startsWith('background/')))
        for (const type of all(read(path), /(?:sendMessage|runBg)\(\{ type: '(\w+)'/g))
            assert.match(background, new RegExp(`^    (async )?${type}(\\(|:)|^    ${type},`, 'm'), `${path} sends "${type}"`);
});

test('every key kept in local storage is known to storage.js, or it is wiped at start-up', () => {
    const storage = read('storage.js');
    for (const path of ['manager/manager.js', 'theme.js'])
        for (const list of all(read(path), /storage\.local\.(?:get|set)\(([^)]*)/g))
            for (const key of [...all(list, /'(\w+)'/g), ...all(list, /\{ (\w+):/g)])
                assert.match(storage, new RegExp(`^    ${key}: `, 'm'), `${path} uses "${key}"`);
});

test('extension pages are opened by full address (relative ones start at background/)', () => {
    for (const path of SCRIPTS)
        assert.doesNotMatch(read(path), /url: [`'"](page|manager|popup)\//, path);
});

test('help links in Settings lead to a section of the Help page', () => {
    const help = read('page/help.html');
    for (const id of all(read('page/options.html'), /class="help" href="#([\w-]+)"/g))
        assert.ok(help.includes(`id="${id}"`), `#${id}`);
});

test('no code is swallowed by a comment', () => {
    for (const path of [...SCRIPTS, 'theme.js', 'storage.js'])
        assert.doesNotMatch(read(path), /\/\/ .*\S\$?\w+\.addEventListener\(.*\);/, path);
});
