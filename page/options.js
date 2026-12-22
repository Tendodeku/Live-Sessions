import * as Shortcut from './shortcut.js';

import { hasPermission as Stash_hasPermission } from '../background/stash.js';
import * as Storage from '../storage.js';
import indicateSuccess from '../success.js';
import { isDark } from '../theme.js';
import { GroupMap } from '../utils.js';

/** @type {HTMLFormElement} */
const $form = document.body.querySelector('form');

/**
 * @param {string} type
 * @returns {'checked' | 'value'}
 */
const relevantProp = type => (type === 'checkbox') ? 'checked' : 'value';

/**
 * Return true if $field is either disabled or falsey.
 * @param {HTMLInputElement} $field
 * @returns {boolean}
 */
const isOff = $field => $field.disabled || !$field[relevantProp($field.type)];

const PARSE_CONSTANTS = [
    ['true', true],
    ['false', false],
    ['null', null],
    ['undefined', undefined],
];

/**
 * @param {string} value
 * @returns {any}
 */
function parse(value) {
    if (value === '')
        return '';
    for (const [key, val] of PARSE_CONSTANTS) // Is it one of these words or values?
        if (value === val || value === key)
            return val;
    if (Number.isFinite(value)) // Is it already a number?
        return value;
    const number = +value;
    if (!isNaN(number))
        return number;
    return value;
}

/**
 * @param {HTMLInputElement} $field
 * @returns {boolean}
 */
function validateRegex($field) {
    try {
        new RegExp($field.value);
        $field.setCustomValidity('');
        $field.classList.remove('error');
        return true;
    } catch (e) {
        $field.setCustomValidity('Invalid regular expression');
        $field.reportValidity();
        $field.classList.add('error');
        return false;
    }
}

class EnablerMap extends GroupMap {
    /**
     * Set $target.disabled state and update associated styles.
     * @param {HTMLInputElement} $target
     * @param {boolean} disable
     * @modifies $target
     */
    #setDisabled($target, disable) {
        $target.disabled = disable;
        $target.closest('label')?.classList.toggle('muted', disable);
        $form.querySelector(`label[for="${$target.id}"]`)?.classList.toggle('muted', disable);
    }

    /**
     * Add an enabler-to-target mapping.
     * @param {HTMLInputElement} $target
     * @modifies this
     */
    addTarget($target) {
        const $enabler = $form[$target.dataset.enabledBy];
        if (!$enabler)
            return;
        this.group($enabler, $target);
        this.#setDisabled($target, isOff($enabler));
    }

    /**
     * Enable/disable fields that $enabler controls and save their associated settings.
     * Return true if no save failures.
     * @param {HTMLInputElement} $enabler
     * @returns {Promise<boolean>}
     * @modifies $enabler
     */
    async trigger($enabler) {
        /** @type {HTMLInputElement[]} */
        const $targets = this.get($enabler);
        if (!$targets)
            return true;
        // Disable targets if enabler is unchecked, empty or is itself disabled
        const disable = isOff($enabler);
        /** @type {Promise<boolean>[]} */
        const saving = [];
        for (const $target of $targets) {
            this.#setDisabled($target, disable);
            this.trigger($target); // In case $target is itself an enabler
            saving.push(Setting.save($target));
        }
        return (await Promise.all(saving)).every(Boolean);
    }
}
/**
 * Maps enabler fields to arrays of target fields.
 * An "enabler" enables/disables fields that have a `data-enabled-by="{enabler_name}"` attribute.
 * @type {EnablerMap & Map<HTMLInputElement, HTMLInputElement[]>}
 */
const enablerMap = new EnablerMap();

const Setting = {
    /** @type {HTMLInputElement[]} */
    $fields: [...$form.querySelectorAll('.setting')],

    /**
     * @param {string | boolean} value
     * @param {HTMLInputElement} $field
     * @modifies $field
     */
    load(value, $field) {
        if ($field.type === 'radio')
            $field.checked = ($field.value === `${value}`);
        else
            $field[relevantProp($field.type)] = value;
    },

    /**
     * @param {HTMLInputElement} $field
     * @returns {Promise<boolean?>}
     */
    save($field) {
        if (!$field.classList.contains('setting'))
            return;
        if ($field.type === 'radio' && !$field.checked)
            return;
        const value = parse($field[relevantProp($field.type)]);
        return Storage.set({ [$field.name]: value });
    },
};

const StashSection = {
    PERMISSION_INFO: { permissions: ['bookmarks'] },

    async onNoPermission() {
        /** @type {HTMLInputElement} */
        const $enable_stash = $form.enable_stash;
        $enable_stash.checked = false;
        enablerMap.trigger($enable_stash);
        await Setting.save($enable_stash);
        browser.runtime.reload(); // Start over to unload Stash module
    },

    /**
     * @param {HTMLInputElement} $enable_stash
     */
    async onEnabled($enable_stash) {
        if (!$enable_stash.checked)
            return browser.permissions.remove(StashSection.PERMISSION_INFO);
        $enable_stash.checked = await browser.permissions.request(StashSection.PERMISSION_INFO);
    },
};

const StaticText = {

    async insertShortcuts() {
        /** @type {HTMLElement} */ const $templateSource = document.getElementById('shortcut');
        /** @type {HTMLElement} */ const $template = $templateSource.content.firstElementChild;
        /** @type {DocumentFragment} */ const $fragment = document.createDocumentFragment();
        for (const { description, shortcut, defaultShortcut } of Object.values(await Shortcut.getDict())) {
            const $shortcut = $template.cloneNode(true);
            $shortcut.querySelector('.shortcut-description').textContent = description;
            $shortcut.querySelector('.shortcut-key').replaceChildren(shortcut ? Shortcut.formatHTML(shortcut) : 'not set');
            if (defaultShortcut) {
                $shortcut.querySelector('.shortcut-default-text').hidden = false;
                $shortcut.querySelector('.shortcut-default').replaceChildren(Shortcut.formatHTML(defaultShortcut));
            }
            $fragment.appendChild($shortcut);
        }
        $templateSource.parentNode.insertBefore($fragment, $templateSource.nextSibling); // Insert $fragment after $templateSource
    },

    async checkPrivateAccess() {
        /** @type {boolean}     */ const isAllowed = await browser.extension.isAllowedIncognitoAccess();
        /** @type {HTMLElement} */ const $toShow = $form.querySelectorAll(`.private-allowed-${isAllowed ? 'yes' : 'no'}`);
        $toShow.forEach($el => $el.hidden = false);
    },
};

const BadgeRegex = {
    /** @type {HTMLInputElement} */
    $field: $form.badge_regex,

    /** @type {HTMLInputElement} */
    $checkbox: $form.querySelector('input[data-checked-by="badge_regex"]'),

    update() {
        BadgeRegex.$checkbox.checked = BadgeRegex.$field.value !== '';
    },
};

async function init() {
    const SETTINGS = await Storage.getDict();
    for (const $field of Setting.$fields) {
        Setting.load(SETTINGS[$field.name], $field);
        enablerMap.addTarget($field);
    }
    if ($form.enable_stash?.checked && !await Stash_hasPermission()) // Winger's stash settings are no longer shown
        await StashSection.onNoPermission();
    StaticText.insertShortcuts();
    StaticText.checkPrivateAccess();
    BadgeRegex.update();
}

/**
 * @listens browser.permissions.onRemoved
 * @param {Object} permissionsObject
 * @param {string[]} permissionsObject.permissions
*/
function onPermissionRemoved({ permissions }) {
    if (permissions.includes('bookmarks') && $form.enable_stash)
        StashSection.onNoPermission();
        // Bug: If permission removed while option page is not loaded and therefore this listener is not running, this will not execute
}

/**
 * @listens Event - change in $form
 * @param {{ target: HTMLInputElement }} event
 */
async function onFieldChanged({ target: $field }) {
    const fieldName = $field.name;

    // Before save
    if ($field.classList.contains('days')) { // Whole days, 0-365
        const days = Math.round(+$field.value);
        $field.value = String(Number.isFinite(days) && $field.value !== '' ? Math.min(365, Math.max(0, days)) : +($field.dataset.default ?? 0));
    }
    switch (fieldName) {
        case 'badge_regex':
            if (!validateRegex($field))
                return; // Stop to prevent save
        case 'enable_stash':
            await StashSection.onEnabled($field);
    }

    // Save
    const isAllSaved = (await Promise.all([ enablerMap.trigger($field), Setting.save($field) ])).every(Boolean);
    if (isAllSaved)
        indicateSuccess($field.closest('.flex') || $field.closest('label') || $form.querySelector(`label[for="${$field.id}"]`));

    // After save
    switch (fieldName) {
        case 'set_title_preface':
            if (!$form.set_title_preface.checked) {
                browser.runtime.sendMessage({ type: 'clear', component: 'TitlePreface' });
                return;
            }
        case 'title_preface_prefix':
        case 'title_preface_postfix':
        case 'assert_title_preface':
        case 'show_badge':
            if (!$form.show_badge.checked) {
                browser.runtime.sendMessage({ type: 'clear', component: 'Badge' });
                if ($form.badge_saved_mark.checked) // Saved marks come back
                    browser.runtime.sendMessage({ type: 'update', source: 'system' });
                return;
            }
        case 'badge_show_emoji_first':
        case 'badge_regex':
        case 'badge_regex_gflag':
            BadgeRegex.update();
            browser.runtime.sendMessage({ type: 'update', source: 'system' });
            return;

        case 'badge_saved_mark':
            browser.runtime.sendMessage({ type: 'clear', component: 'Badge' });
            browser.runtime.sendMessage({ type: 'update', source: 'system' });
            return;

        case 'discard_minimized_window':
            browser.runtime.sendMessage({ type: 'discardMinimized', enabled: $field.checked });
            return;
        case 'discard_minimized_window_delay_mins':
            if ($form.discard_minimized_window.checked)
                browser.runtime.sendMessage({ type: 'discardMinimized', enabled: true });
            return;

        case 'theme':
            document.body.classList.toggle('dark', isDark($form.theme.value));
            return;

        case 'enable_stash':
        case 'stash_home_folder_title':
        case 'stash_home_root_id':
            if ($form.enable_stash.checked)
                browser.runtime.sendMessage({ type: 'stashInit' });
            return;
    }
}

/**
 * @listens MouseEvent - click in $form
 * @param {{ target: HTMLElement }} event
 */
function onFormClicked(event) {
    /** @type {HTMLElement} */ const $el = event.target;
    if ($el.matches('.help')) {
        event.preventDefault();
        return browser.runtime.sendMessage({ type: 'help', hash: $el.getAttribute('href')});
    }
    if ($el.closest('.shortcut-key'))
        return openShortcuts();
    if ($el.closest('#restart'))
        browser.runtime.reload();
}

/** Firefox's shortcuts page. It reuses an add-ons tab that's already open, maybe in another window: go there then. */
async function openShortcuts() {
    await browser.commands.openShortcutSettings();
    const tab = (await browser.tabs.query({ active: true })).find(({ url }) => url?.startsWith('about:addons'));
    if (tab)
        browser.windows.update(tab.windowId, { focused: true });
}

init();
browser.permissions.onRemoved.addListener(onPermissionRemoved);
$form.addEventListener('change', onFieldChanged);
// Colour swatches: a click sets the colour field next to them
const markSwatches = () => {
    for (const $swatch of document.querySelectorAll('.swatch'))
        $swatch.setAttribute('aria-pressed', String($form[$swatch.dataset.for].value.toLowerCase() === $swatch.dataset.value));
};
for (const $swatch of document.querySelectorAll('.swatch'))
    $swatch.addEventListener('click', () => {
        const $field = $form[$swatch.dataset.for];
        $field.value = $swatch.dataset.value;
        $field.dispatchEvent(new Event('change', { bubbles: true }));
        markSwatches();
    });
$form.addEventListener('input', markSwatches);
setTimeout(markSwatches, 300); // After the saved values are loaded
$form.addEventListener('click', onFormClicked);
$form.addEventListener('submit', event => event.preventDefault()); // Enter in a field must not reload the page

