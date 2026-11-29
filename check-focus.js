"use strict";
// Warns on Telegram when an upcoming booked class's "workout of the day" focuses on a
// muscle group listed in BLOCKED_FOCUS (e.g. "Back,Chest"), while it can still be cancelled
// for free. It never cancels anything: you cancel in the cult.fit app.
//
// Data sources (as seen on cult.fit, 2026-11-29):
//   www.cult.fit/api/cult/classes?center=N        -> your booked classes (state BOOKED)
//   www.cult.fit/api/cult/class/{id}              -> dropoutStartTime (free-cancel deadline)
//   next.cult.fit/fitness/class-details?classId=  -> WOD_INFO_WIDGET_V2.focus, e.g. "Legs"
// Plans are usually published about a day before the class. Runs at 12 PM and 3 PM IST.
const fs = require('fs');
const path = require('path');
const config = require('./config');

const WWW = "https://www.cult.fit";
const NEXT = "https://next.cult.fit";
const BLOCKED = (process.env.BLOCKED_FOCUS || "").split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const CENTER = config.preferredCenter;
const STATE_FILE = process.env.FOCUS_STATE_FILE || path.join(__dirname, '.focus-state', 'warned.json');
const nowMs = () => (process.env.FAKE_NOW ? Date.parse(process.env.FAKE_NOW) : Date.now());

const headers = {
    "accept": "application/json",
    "apikey": config.apiKey,
    "appversion": config.appVersion,
    "browsername": config.browserName,
    "osname": config.osName,
    "timezone": config.timezone,
    "content-type": "application/json",
    "Cookie": config.cookies
};
if (config.userAgent) headers['User-Agent'] = config.userAgent;

async function call(url, opts = {}) {
    const r = await fetch(url, { method: opts.method || 'GET', headers: { ...headers, ...(opts.headers || {}) }, body: opts.body });
    const text = await r.text();
    let data = text;
    try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
    if (!r.ok) {
        const err = new Error(`HTTP ${r.status} from ${new URL(url).pathname}: ${String((data && data.message) || text).slice(0, 200)}`);
        err.status = r.status;
        throw err;
    }
    return data;
}

const istTime = ms => new Date(ms + 5.5 * 3600e3).toISOString().slice(11, 16);
const classMs = (date, hms) => Date.parse(`${date}T${hms.length === 5 ? hms + ':00' : hms}+05:30`);
function pretty(date, hms) {
    const d = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    const [h, m] = hms.split(':').map(Number);
    return `${d} ${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
const pretty12 = hm => { const [h, m] = hm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };

function loadState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return {}; }
}
function saveState(state) {
    // Keep two weeks of history so the file stays small.
    const cutoff = nowMs() - 14 * 86400e3;
    for (const [k, v] of Object.entries(state)) if (v < cutoff) delete state[k];
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function telegram(text) {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chat = (process.env.TELEGRAM_CHAT_ID || '').trim();
    if (!token || !chat) { console.log("Telegram not configured; warning only logged."); return false; }
    try {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true })
        });
        if (!r.ok) { console.log(`Warning: Telegram notification failed (HTTP ${r.status}).`); return false; }
        return true;
    } catch (e) { console.log(`Warning: Telegram notification failed (${e.message}).`); return false; }
}

async function focusOf(classId) {
    const d = await call(`${NEXT}/fitness/class-details?classId=${encodeURIComponent(classId)}`, { headers: { accept: '*/*', 'x-source-app': 'janus-next' } });
    const widgets = (d && d.data && d.data.widgets) || [];
    const wod = widgets.find(w => /WOD/i.test(String(w.widgetType || '')) && w.focus);
    if (!wod) return null;
    const moves = (wod.mainWorkoutInfo || []).flatMap(p => (p.workoutComponents || []).map(c => c.title)).filter(Boolean);
    return { focus: String(wod.focus).trim(), moves };
}

async function cancelBy(c) {
    try {
        const d = await call(`${WWW}/api/cult/class/${encodeURIComponent(c.id)}`);
        if (d && /^\d{2}:\d{2}/.test(d.dropoutStartTime || '')) return classMs(c.date, d.dropoutStartTime);
        if (d && Number.isFinite(+d.bookingCancellationLimit)) return classMs(c.date, c.startTime) - (+d.bookingCancellationLimit) * 60e3;
    } catch (e) {
        console.log(`Could not read cancel deadline for class ${c.id} (${e.message}); assuming 60 min before start.`);
    }
    return classMs(c.date, c.startTime) - 60 * 60e3;
}

async function main() {
    if (!BLOCKED.length) { console.log("BLOCKED_FOCUS is not set (e.g. Back,Chest). Nothing to check."); return; }
    if (CENTER == null || Number.isNaN(CENTER)) { console.log("PREFERRED_CENTER is not set. Nothing to check."); return; }

    const st = await call(`${WWW}/api/user/status`, { method: 'POST', body: '{}' });
    if (!st || !st.user || st.user.isNotLoggedIn === true || String(st.user.userId) === '0') {
        const err = new Error("Login Required: CURL_COMMAND is not a signed-in cult.fit session."); err.status = 401; throw err;
    }

    const sched = await call(`${WWW}/api/cult/classes?center=${encodeURIComponent(CENTER)}`);
    const booked = [];
    for (const day of (sched && sched.classByDateList) || []) {
        for (const t of day.classByTimeList || []) {
            for (const c of t.classes || []) {
                if (c.state === 'BOOKED' || c.isBooked === true) booked.push({ ...c, date: c.date || day.id, startTime: c.startTime || t.id });
            }
        }
    }
    const upcoming = booked.filter(c => classMs(c.date, c.startTime) > nowMs());
    const where = String((sched && sched.title) || `center ${CENTER}`).trim();
    console.log(`Blocked focus: ${BLOCKED.join(', ')}. Upcoming bookings at ${where}: ${upcoming.length}`);

    // SAMPLE=true: send what a warning looks like, using your next booking and a made-up focus.
    if (/^(1|true|yes)$/i.test(process.env.SAMPLE || '')) {
        const c = upcoming[0] || { workoutName: 'HRX WORKOUT', date: new Date(nowMs() + 86400e3 + 5.5 * 3600e3).toISOString().slice(0, 10), startTime: '19:00:00', id: '0' };
        const focus = BLOCKED[0].replace(/\b\w/g, ch => ch.toUpperCase());
        const deadline = c.id !== '0' ? await cancelBy(c) : classMs(c.date, c.startTime) - 60 * 60e3;
        const text = `🧪 SAMPLE (not a real warning; this class's plan isn't checked)\n` +
            `⚠️ ${focus} day: ${c.workoutName}, ${pretty(c.date, c.startTime)} at ${where}.\n` +
            `Cancel in the cult.fit app by ${pretty12(istTime(deadline))} if you want to skip it.\nMoves: Bench Press, Bent-over Row, Push-ups`;
        console.log(await telegram(text) ? "Sample warning sent." : "Sample warning NOT sent.");
        return;
    }

    const state = loadState();
    let warned = 0;
    for (const c of upcoming) {
        const label = `${c.workoutName}, ${pretty(c.date, c.startTime)}`;
        let info;
        try { info = await focusOf(c.id); } catch (e) { console.log(`${label}: could not read workout plan (${e.message}).`); continue; }
        if (!info) { console.log(`${label}: workout plan not published yet.`); continue; }

        const hit = BLOCKED.find(b => info.focus.toLowerCase().includes(b));
        if (!hit) { console.log(`${label}: focus "${info.focus}". OK.`); continue; }

        const key = `${c.id}:${info.focus}`;
        if (state[key]) { console.log(`${label}: focus "${info.focus}". Already warned.`); continue; }

        const deadline = await cancelBy(c);
        if (nowMs() >= deadline) {
            console.log(`${label}: focus "${info.focus}", but the free-cancel deadline (${pretty12(istTime(deadline))}) has passed. Not warning.`);
            continue;
        }

        const moves = info.moves.length ? `\nMoves: ${info.moves.slice(0, 6).join(', ')}` : '';
        const text = `⚠️ ${info.focus} day: ${label} at ${where}.\nCancel in the cult.fit app by ${pretty12(istTime(deadline))} if you want to skip it.${moves}`;
        console.log(`${label}: focus "${info.focus}" matches "${hit}". Warning sent.`);
        if (await telegram(text)) { state[key] = nowMs(); warned++; }
    }
    saveState(state);
    console.log(warned ? `Sent ${warned} warning(s).` : "No new warnings.");
}

main().catch(e => {
    const msg = String(e && e.message || e);
    if (e && (e.status === 401 || e.status === 403) || /login required/i.test(msg)) {
        console.error("Login Required: your cult.fit session expired. Copy a fresh cURL and update the CURL_COMMAND secret.");
    }
    console.error("Focus check failed:", msg);
    process.exitCode = 1;
});
