import * as Storage from '../storage.js';

const SAVED_COLOR = '#2fb344';
const SAVED_MARK = '✓';

/**
 * Show names in the badge. With `savedMark`, saved windows (named, not private) get a green badge.
 * @param {Map<WindowId, string> | [WindowId, string][]} nameMap
 * @param {boolean} [savedMark]
 */
export async function update(nameMap, savedMark = false) {
    browser.browserAction.setBadgeBackgroundColor({ color: 'white' });
    const [transformFn, privateIds] = await Promise.all([createTextTransformer(), getPrivateIds()]);
    for (let [windowId, text] of nameMap) {
        const saved = savedMark && !!text && !privateIds.has(windowId);
        if (text)
            text = transformFn(text);
        browser.browserAction.setBadgeText({ windowId, text });
        setColors(windowId, saved ? SAVED_COLOR : 'white', saved ? 'white' : 'black');
    }
}

/**
 * Show only a green mark on saved windows.
 * @param {Map<WindowId, string> | [WindowId, string][]} nameMap
 */
export async function updateMarks(nameMap) {
    const privateIds = await getPrivateIds();
    for (const [windowId, name] of nameMap) {
        const saved = !!name && !privateIds.has(windowId);
        browser.browserAction.setBadgeText({ windowId, text: saved ? SAVED_MARK : '' });
        if (saved)
            setColors(windowId, SAVED_COLOR, 'white');
    }
}

/**
 * @param {WindowId} windowId
 * @param {string} background
 * @param {string} text
 */
function setColors(windowId, background, text) {
    browser.browserAction.setBadgeBackgroundColor({ windowId, color: background }).catch(() => {});
    browser.browserAction.setBadgeTextColor?.({ windowId, color: text }).catch(() => {});
}

/** @returns {Promise<Set<WindowId>>} */
const getPrivateIds = async () => new Set((await browser.windows.getAll()).filter(w => w.incognito).map(w => w.id));

export async function clear() {
    const text = '';
    for (const { id: windowId } of await browser.windows.getAll())
        browser.browserAction.setBadgeText({ windowId, text });
}

/**
 * @returns {Promise<(text: string) => string>}
 */
async function createTextTransformer() {
    const { badge_show_emoji_first, badge_regex, badge_regex_gflag }
        = await Storage.getDict(['badge_show_emoji_first', 'badge_regex', 'badge_regex_gflag']);
    const regexObj = !!badge_regex && new RegExp(badge_regex, badge_regex_gflag ? 'g' : undefined);

    if (badge_show_emoji_first)
        return regexObj ?
            (text => {
                const [emojis, nonEmojis] = extractEmojis(text);
                return emojis + applyRegex(regexObj, nonEmojis);
            }) :
            (text => extractEmojis(text).join(''));

    if (regexObj)
        return (text => applyRegex(regexObj, text));

    return (text => text);
}

/**
 * @param {string} text
 * @returns {[emojis: string, others: string]}
 */
function extractEmojis(text) {
    const emojis = text.match(EMOJI_REGEX)?.join('') ?? '';
    const others = text.replace(EMOJI_REGEX, '');
    return [emojis, others];
}
const EMOJI_REGEX = /[\p{Extended_Pictographic}]/ug; // /[\p{RGI_Emoji}]/vg;

/**
 * @param {RegExp} regexObj
 * @param {string} text
 * @returns {string}
 */
const applyRegex = (regexObj, text) => text.match(regexObj).join('');
