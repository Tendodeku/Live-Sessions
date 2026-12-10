// Shared by the background, manager and panel: saved-window folder titles and snooze times.

import { parseTitleJSON } from './background/stash.prop.js';

/**
 * Extra facts kept in a saved window's folder title, after its name: `Name {"lsid":"…","stashed":true,"until":…}`.
 * @typedef FolderMeta
 * @property {boolean} [stashed] - Put away on purpose: listed under Stashed, never expires
 * @property {number} [until] - Stashed with a snooze: comes back at this time (ms)
 * @property {boolean} [woke] - Snooze is over (and it wasn't reopened automatically)
 * @property {string} [note] - One line about why it was stashed
 * @property {boolean} [keep] - A stash window: goes back to Stashed whenever it's closed, until set to close normally
 * @property {boolean} [unnamed] - Saved automatically when an unnamed window closed; the name is its first tab's title
 */

const META_KEYS = ['stashed', 'until', 'woke', 'note', 'unnamed', 'keep'];
export const NOTE_MAX = 200;
export const MAX_DAYS = 365;

/**
 * A keep-time setting in days: a whole number from 0 (never / until emptied) to 365.
 * @param {any} value
 * @param {number} fallback
 * @returns {number}
 */
export function clampDays(value, fallback) {
    const days = Math.round(+value);
    return Number.isFinite(days) && value !== '' && value !== null ? Math.min(MAX_DAYS, Math.max(0, days)) : fallback;
}

/**
 * @param {string} name
 * @param {string} lsid
 * @param {FolderMeta} [meta]
 * @returns {string}
 */
export function folderTitle(name, lsid, meta = {}) {
    const data = { lsid };
    if (meta.stashed) {
        data.stashed = true;
        if (meta.until > 0) data.until = Math.round(meta.until);
        if (meta.woke) data.woke = true;
        if (meta.note) data.note = String(meta.note).slice(0, NOTE_MAX);
    }
    if (meta.unnamed) data.unnamed = true;
    if (meta.keep) data.keep = true;
    return `${name} ${JSON.stringify(data)}`;
}

/**
 * @param {string} title
 * @returns {[name: string, lsid: string?, stashed: boolean, meta: FolderMeta]}
 */
export function parseFolderTitle(title) {
    const [name, parsed] = parseTitleJSON(title);
    /** @type {FolderMeta} */ const meta = {};
    for (const key of META_KEYS)
        if (parsed?.[key] !== undefined) meta[key] = parsed[key];
    if (typeof meta.until !== 'number') delete meta.until;
    if (typeof meta.note !== 'string') delete meta.note;
    return [name, typeof parsed?.lsid === 'string' ? parsed.lsid : null, parsed?.stashed === true, meta];
}

// ─── Snooze times ───────────────────────────────────────────────────────────

const MORNING_HOUR = 9;

/**
 * @param {Date} date
 * @returns {number}
 */
const atMorning = date => { date.setHours(MORNING_HOUR, 0, 0, 0); return date.getTime(); };

/** @returns {{ id: string, label: string, time: number }[]} Quick snooze choices, from now */
export function snoozePresets(now = new Date()) {
    const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
    const monday = new Date(now); monday.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7));
    const week = new Date(now); week.setDate(now.getDate() + 7);
    const evening = new Date(now); evening.setHours(18, 0, 0, 0);
    const presets = [
        { id: 'tomorrow', label: 'Tomorrow morning', time: atMorning(tomorrow) },
        { id: 'monday', label: 'Next Monday', time: atMorning(monday) },
        { id: 'week', label: 'In a week', time: atMorning(week) },
    ];
    if (evening > now)
        presets.unshift({ id: 'evening', label: 'This evening', time: evening.getTime() });
    return presets;
}

/**
 * @param {number} time
 * @returns {string} e.g. "Mon 9:00", "tomorrow 9:00", "12 Jan"
 */
export function formatWhen(time, now = new Date()) {
    const date = new Date(time);
    const clock = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const days = Math.round((new Date(date).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86400000);
    if (days === 0) return `today ${clock}`;
    if (days === 1) return `tomorrow ${clock}`;
    if (days > 1 && days < 7) return `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${clock}`;
    return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}

/**
 * Value for an `<input type="datetime-local">`.
 * @param {number} time
 * @returns {string}
 */
export function toLocalInput(time) {
    const d = new Date(time);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
