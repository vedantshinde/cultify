"use strict";
const config = require('./config');
const { openBookingHistory } = require('./booking-history');
const { parseBlockedDateRanges } = require('./blocked-dates');
const { dateState } = require('./github-date-state');
const { createGoogleCalendar } = require('./google-calendar');

async function isBlockedDate(date) {
    if (process.env.CULT_CALENDAR_BLOCKS_ENABLED === 'true') {
        const credentials = {
            calendarId: process.env.GOOGLE_CALENDAR_ID,
            clientId: process.env.GOOGLE_OAUTH_CLIENT_ID,
            clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
            refreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN
        };
        if (Object.values(credentials).some(value => !value?.trim())) {
            throw new Error('Calendar date blocks require the Google Calendar ID and OAuth credentials.');
        }
        return createGoogleCalendar(credentials).hasDateBlock(date);
    }
    const key = process.env.CULTIFY_DATE_STATE_KEY;
    const telegramRanges = key ? parseBlockedDateRanges(await dateState({
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
        repository: process.env.GITHUB_REPOSITORY,
        token: process.env.GITHUB_TOKEN,
        key
    }).read({ allowMissing: false })) : [];
    return [...config.blockedDateRanges, ...telegramRanges].some(({ start, end }) => start <= date && date <= end);
}

const CURE_FIT_HOST = "www.cult.fit";
const URI = {
    // Per-center schedule, the same request cult.fit's own booking page makes.
    // (classes/v2 ignores the center and returns centers near a fixed city point.)
    CENTER_CLASSES: id => `/api/cult/classes?center=${encodeURIComponent(id)}`,
    CENTERS: "/api/cult/center",
    USER_STATUS: "/api/user/status",
    BOOK_CLASS: id => `/api/cult/class/${id}/book`
};

const commonHeaders = {
    "accept": "application/json",
    "apikey": config.apiKey,
    "appversion": config.appVersion,
    "browsername": config.browserName,
    "osname": config.osName,
    "timezone": config.timezone,
    "content-type": "application/json",
    "Cookie": config.cookies
};
if (config.userAgent) commonHeaders['User-Agent'] = config.userAgent;
if (config.referer) commonHeaders['referer'] = config.referer;

const PREFERRED_SLOTS = config.preferredSlots;
const PREFERRED_CENTER = config.preferredCenter;
const PREFERRED_WORKOUT = config.preferredWorkout;
const ENABLE_WAITLIST = config.enableWaitlist;

const norm = s => String(s || "").trim().toUpperCase();
const debug = (...args) => { if (config.debug) console.log("[DEBUG]", ...args); };

function allCenterClasses(day) {
    const out = [];
    for (const timeSlot of (day && day.classByTimeList) || []) {
        for (const center of timeSlot.centerWiseClasses || []) {
            out.push({ slot: timeSlot.id, center });
        }
    }
    return out;
}

async function listCenters() {
    const raw = await makeAPICall(URI.CENTERS, 'GET');
    const arr = Array.isArray(raw) ? raw : (raw && (raw.centers || Object.values(raw).find(Array.isArray))) || [];
    return arr
        .filter(c => c && c.id != null)
        .map(c => ({ id: c.id, name: String(c.name || c.centerName || '').trim(), area: (String(c.action || '').split('/')[3] || '') }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// Fails fast if the cookies are not a signed-in session (cult.fit serves schedules to anyone).
async function checkLogin() {
    let st;
    try {
        st = await makeAPICall(URI.USER_STATUS, 'POST', {});
    } catch (e) {
        if (e.status === 401 || e.status === 403) throw e;
        console.log(`Warning: could not check login status (${e.message}). Continuing.`);
        return;
    }
    const user = st && st.user;
    if (!user || user.isNotLoggedIn === true || String(user.userId) === '0') {
        const err = new Error("Login Required: CURL_COMMAND is not a signed-in cult.fit session.");
        err.status = 401;
        throw err;
    }
    console.log("Logged in to cult.fit.");
    if (st.activeMembershipPresent === false) {
        console.log("Warning: cult.fit reports no active membership on this account. Booking may fail.");
    }
    return user.userId == null ? null : String(user.userId);
}

function hasBookingForDate(day) {
    return allCenterClasses(day).some(({ center }) =>
        (center.classes || []).some(c => c.state === 'BOOKED' || c.isBooked === true)
    );
}

// PREFERRED_SLOTS entries are exact times ("18:00:00") or ranges ("17:30:00-21:00:00").
// A range expands to every slot the day has within it, earliest first.
function expandSlots(day) {
    const toSec = t => { const [h, m, s] = String(t).split(':').map(Number); return h * 3600 + m * 60 + (s || 0); };
    const dayTimes = [...new Set(((day && day.classByTimeList) || []).map(t => t.id))]
        .sort((a, b) => toSec(a) - toSec(b));
    const out = [];
    for (const entry of PREFERRED_SLOTS) {
        const range = /^(\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*(\d{1,2}:\d{2}(?::\d{2})?)$/.exec(entry);
        // A range written backwards ("23:00:00-17:30:00") covers the same times, still earliest first.
        const [lo, hi] = range ? [toSec(range[1]), toSec(range[2])].sort((a, b) => a - b) : [];
        const times = range
            ? dayTimes.filter(t => toSec(t) >= lo && toSec(t) <= hi)
            : [entry];
        for (const t of times) if (!out.includes(t)) out.push(t);
    }
    return out;
}

const sleep = s => new Promise(r => setTimeout(r, s * 1000));
const istSeconds = () => { const d = new Date(Date.now() + 5.5 * 3600 * 1000); return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds(); };
const lastDay = classes => classes.days[classes.days.length - 1].id;
const fmt = s => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}`;

function checkSchedule(classes) {
    if (!classes || typeof classes !== 'object' || !Array.isArray(classes.days) || !classes.days.length || !classes.classByDateMap) {
        debug("Top-level keys:", classes && typeof classes === 'object' ? Object.keys(classes) : typeof classes);
        throw new Error(
            "Unexpected response from cult.fit (no class schedule). Either your session expired " +
            "(copy a fresh cURL into CURL_COMMAND) or cult.fit changed its API."
        );
    }
    return classes;
}

// Convert the per-center response ({ classByDateList: [{ id, classByTimeList: [{ id, classes, nearbyCenters }] }] })
// into the { days, classByDateMap: { date: { classByTimeList: [{ id, centerWiseClasses }] } } } shape used below.
// Classes at "nearby" centers are dropped: we only book at PREFERRED_CENTER.
function normalizeCenterSchedule(r) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.classByDateList)) return r;
    const classByDateMap = {};
    for (const d of r.classByDateList) {
        classByDateMap[d.id] = {
            classByTimeList: (d.classByTimeList || []).map(t => ({
                id: t.id,
                centerWiseClasses: [{ centerId: PREFERRED_CENTER, classes: t.classes || [] }]
            }))
        };
    }
    return { days: r.days, classByDateMap, title: r.title };
}

const fetchClasses = async () =>
    checkSchedule(normalizeCenterSchedule(await makeAPICall(URI.CENTER_CLASSES(PREFERRED_CENTER), 'GET')));

// If we're just before the window opens, wait for the newly opened day to show up.
async function waitForNewDay(classes, rememberExistingBookings) {
    const now = istSeconds();
    if (!config.waitForNewDay || now >= config.windowOpen || now < config.windowOpen - config.waitLeadMinutes * 60) {
        return classes;
    }
    const before = lastDay(classes);
    console.log(`Latest open day is ${before}. Waiting for the next day to open (~${fmt(config.windowOpen)} IST, giving up at ${fmt(config.waitUntil)} IST)...`);
    while (istSeconds() < config.waitUntil) {
        await sleep(config.pollSeconds);
        try {
            classes = await fetchClasses();
        } catch (e) {
            if (e.status === 401 || e.status === 403) throw e;
            console.log(`Retrying after error: ${e.message}`);
            continue;
        }
        rememberExistingBookings(classes);
        if (lastDay(classes) !== before) {
            console.log(`${lastDay(classes)} is open.`);
            return classes;
        }
    }
    console.log(`No new day opened by ${fmt(config.waitUntil)} IST; using ${before}.`);
    return classes;
}

function getSlots(day, slot) {
    const matches = allCenterClasses(day)
        .filter(x => x.slot == slot && x.center.centerId == PREFERRED_CENTER)
        .flatMap(x => x.center.classes || []);

    debug(`Slot ${slot}: ${matches.length} classes at center ${PREFERRED_CENTER}`);
    for (const c of matches) {
        const wl = c.waitlistInfo && c.waitlistInfo.waitlistedUserCount;
        debug(`  - ${c.workoutName}: ${c.state}, seats: ${c.availableSeats}, waitlist: ${wl || 0}`);
    }

    const ok = matches.filter(c => norm(c.workoutName) === norm(PREFERRED_WORKOUT) && (
        c.state === 'AVAILABLE' || (ENABLE_WAITLIST && c.state === 'WAITLIST_AVAILABLE')
    ));
    // Prefer a real seat over a waitlist spot.
    ok.sort((a, b) => (a.state === 'AVAILABLE' ? 0 : 1) - (b.state === 'AVAILABLE' ? 0 : 1));
    return ok;
}

async function makeAPICall(path, method, body, { readSuccessBody = true } = {}) {
    const options = { method, headers: commonHeaders };
    if (method === 'POST') options.body = JSON.stringify(body || {});

    const response = await fetch(`https://${CURE_FIT_HOST}${path}`, options);
    if (response.ok && !readSuccessBody) return;

    const text = await response.text();
    let data = text;
    try { data = JSON.parse(text); } catch (_) { /* not JSON */ }

    if (!response.ok) {
        const msg = (data && (data.message || data.title || (data.errors && JSON.stringify(data.errors)))) || text;
        const err = new Error(`HTTP ${response.status}: ${String(msg).slice(0, 500)}`);
        err.status = response.status;
        throw err;
    }
    return data;
}

// ---- Telegram notification ------------------------------------------------
// Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID secrets to get a message after each run.
let report = null;   // { text } — the one-line outcome to send; null = stay quiet
const setReport = text => { report = { text }; };

function prettyDate(date) {
    const d = new Date(`${date}T00:00:00Z`);
    return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function prettyTime(t) {
    const [h, m] = String(t).split(':').map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

async function notify() {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
    if (!report || !token || !chatId) return;
    let text = report.text;
    if (process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY) {
        text += `\n${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    }
    try {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true })
        });
        if (!r.ok) console.log(`Warning: Telegram notification failed (HTTP ${r.status}). Check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.`);
        else console.log("Sent Telegram notification.");
    } catch (e) {
        console.log(`Warning: Telegram notification failed (${e.message}).`);
    }
}

async function main() {
    const accountId = await checkLogin();

    if (PREFERRED_CENTER == null || Number.isNaN(PREFERRED_CENTER)) {
        const centers = await listCenters();
        console.log("PREFERRED_CENTER is not set. cult.fit centers (ID  name  [area]):");
        for (const c of centers) console.log(`${String(c.id).padStart(5)}  ${c.name}${c.area ? `  [${c.area}]` : ''}`);
        console.log("Add the PREFERRED_CENTER secret with your center's ID, then run again. Nothing was booked.");
        setReport("⚠️ cultify: PREFERRED_CENTER is not set, so nothing was booked.");
        process.exitCode = 1;
        return;
    }

    const history = openBookingHistory({
        file: process.env.BOOKING_HISTORY_FILE,
        key: process.env.BOOKING_HISTORY_KEY,
        accountId,
        dryRun: config.dryRun
    });
    const rememberExistingBookings = schedule => history?.remember(
        Object.entries(schedule.classByDateMap)
            .filter(([, day]) => hasBookingForDate(day))
            .map(([date]) => date)
    );

    let classes = await fetchClasses();
    rememberExistingBookings(classes);
    debug("Schedule:", classes.title || '', "days:", classes.days.map(d => d.id).join(', '));

    if (!config.targetDate) classes = await waitForNewDay(classes, rememberExistingBookings);

    const date = config.targetDate || lastDay(classes);
    if (await isBlockedDate(date)) {
        console.log(`Blocked booking date: ${date}. Skipping.`);
        return;
    }
    if (config.targetDate && !classes.classByDateMap[date]) {
        throw new Error(`${date} is not open for booking at this center. Open days: ${classes.days.map(d => d.id).join(', ')}.`);
    }
    const day = classes.classByDateMap[date];
    const where = String(classes.title || `center ${PREFERRED_CENTER}`).trim();
    const weekday = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date(`${date}T00:00:00Z`).getUTCDay()];
    console.log(`Booking for ${date} (${weekday}) at center ${PREFERRED_CENTER}: ${PREFERRED_WORKOUT}, slots ${PREFERRED_SLOTS.join(', ')}, waitlist ${ENABLE_WAITLIST ? 'on' : 'off'}`);

    if (!config.targetDate && config.preferredDays.length && !config.preferredDays.includes(weekday)) {
        console.log(`${weekday} is not in PREFERRED_DAYS (${config.preferredDays.join(',')}). Nothing to book.`);
        return;
    }

    if (!day) throw new Error(`No schedule returned for ${date}.`);

    if (hasBookingForDate(day)) {
        console.log(`Already booked on ${date}. Skipping.`);
        // Backup scheduled runs find the class an earlier run booked; don't message about that.
        if (!/^(1|true|yes)$/i.test((process.env.QUIET_IF_BOOKED || "").trim())) setReport(`ℹ️ You already have a class on ${prettyDate(date)}, so cultify didn't book another.`);
        return;
    }

    if (history?.has(date)) {
        console.log(`Previously booked on ${date}. Skipping this date.`);
        return;
    }

    const slots = expandSlots(day);
    debug("Slots to try, in order:", slots.join(', ') || '(none)');

    // A free seat at any preferred time beats a waitlist spot, even at a higher-priority time.
    // Waitlists are a fallback, tried in the same slot priority order.
    const candidates = slots.flatMap(slot => getSlots(day, slot).map(c => ({ slot, c })));
    const pick = candidates.find(x => x.c.state === 'AVAILABLE') || candidates[0];

    if (pick) {
        const { slot, c } = pick;
        const skipped = candidates.filter(x => x !== pick && x.c.state === 'WAITLIST_AVAILABLE' && slots.indexOf(x.slot) < slots.indexOf(slot));
        if (c.state === 'AVAILABLE' && skipped.length) {
            console.log(`Skipping waitlist at ${skipped.map(x => x.slot).join(', ')}: a seat is free at ${slot}.`);
        }
        if (c.state === 'WAITLIST_AVAILABLE') {
            const n = (c.waitlistInfo && c.waitlistInfo.waitlistedUserCount) || 0;
            console.log(`Found ${c.workoutName} at ${slot} on ${date}: full, joining waitlist (${n} ahead)`);
        } else {
            console.log(`Found ${c.workoutName} at ${slot} on ${date}: ${c.availableSeats} seats available`);
        }

        const what = `${c.workoutName}, ${prettyDate(date)} ${prettyTime(slot)} at ${where}`;
        if (config.dryRun) {
            console.log(`DRY RUN: would book class ${c.id}. Nothing was booked.`);
            setReport(`🧪 Test run (nothing booked): would book ${what}`);
            return;
        }
        await makeAPICall(URI.BOOK_CLASS(c.id), 'POST', {}, { readSuccessBody: false });
        if (c.state === 'WAITLIST_AVAILABLE') {
            const n = (c.waitlistInfo && c.waitlistInfo.waitlistedUserCount) || 0;
            console.log("Joined waitlist successfully!");
            setReport(`⏳ Waitlisted: ${what} (${n} ahead of you). cult.fit will tell you if a seat opens.`);
        } else {
            console.log("Class booked successfully!");
            setReport(`✅ Booked: ${what}`);
        }
        try {
            history?.remember([date]);
        } catch (error) {
            const warning = 'Booking succeeded, but its date could not be saved.';
            console.warn(warning, error.message);
            const blockInstruction = process.env.CULT_CALENDAR_BLOCKS_ENABLED === 'true'
                ? `Add an all-day Cultify block on ${date} in your Cult calendar before cancelling.`
                : `Add ${date} to BLOCKED_DATES before cancelling if you want to keep it free.`;
            setReport(`${report.text}\n⚠️ ${warning} ${blockInstruction}`);
        }
        return;
    }

    const names = [...new Set(allCenterClasses(day)
        .filter(x => x.center.centerId == PREFERRED_CENTER)
        .flatMap(x => (x.center.classes || []).map(c => c.workoutName)))];
    console.log(`No bookable ${PREFERRED_WORKOUT} class at your slots on ${date}.`);
    console.log(`Workouts at center ${PREFERRED_CENTER} that day: ${names.length ? names.join(', ') : '(none; check PREFERRED_CENTER)'}`);
    setReport(`❌ Not booked: no ${PREFERRED_WORKOUT} class with ${ENABLE_WAITLIST ? 'a seat or waitlist' : 'a free seat'} at ${where} on ${prettyDate(date)} in your times. Book manually if you still want to go.`);
    process.exitCode = 1;
}

main().catch(error => {
    const msg = String(error && error.message || error);
    if (error && (error.status === 401 || error.status === 403) || /login required/i.test(msg)) {
        console.error("Login Required: your cult.fit session expired. Copy a fresh cURL and update the CURL_COMMAND secret.");
        setReport("🔑 Not booked: your cult.fit login expired. Copy a fresh cURL and update the CURL_COMMAND secret.");
    } else {
        setReport(`⚠️ Not booked: ${msg.slice(0, 300)}`);
    }
    console.error("Booking failed:", msg);
    process.exitCode = 1;
}).finally(notify);
