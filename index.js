"use strict";
const config = require('./config');

const CURE_FIT_HOST = "www.cult.fit";
const URI = {
    GET_CLASSES: "/api/cult/classes/v2?productType=FITNESS",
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

// Build { centerId: { centerName } } from whatever the classes response carries.
function listCenters(classes) {
    const centers = {};
    // Any top-level map keyed by id whose values carry a center name.
    for (const value of Object.values(classes || {})) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [id, v] of Object.entries(value)) {
                if (/^\d+$/.test(id) && v && typeof v === 'object' && (v.centerName || v.name) && (v.centerName || v.locality || v.address || v.id == id)) {
                    centers[id] = { centerName: v.centerName || v.name };
                }
            }
        }
    }
    // Centers that appear in the timetable itself.
    for (const day of Object.values(classes.classByDateMap || {})) {
        for (const { center } of allCenterClasses(day)) {
            if (center.centerId != null && !centers[center.centerId]) {
                centers[center.centerId] = { centerName: center.centerName || center.name || center.centerDisplayName || "(name not in response)" };
            }
        }
    }
    return centers;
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
        const times = range
            ? dayTimes.filter(t => toSec(t) >= toSec(range[1]) && toSec(t) <= toSec(range[2]))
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

const fetchClasses = async () => checkSchedule(await makeAPICall(URI.GET_CLASSES, 'GET'));

// If we're just before the window opens, wait for the newly opened day to show up.
async function waitForNewDay(classes) {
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

async function makeAPICall(path, method, body) {
    const options = { method, headers: commonHeaders };
    if (method === 'POST') options.body = JSON.stringify(body || {});

    const response = await fetch(`https://${CURE_FIT_HOST}${path}`, options);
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

async function main() {
    let classes = await fetchClasses();
    debug("Top-level keys:", Object.keys(classes));
    debug("Days:", classes.days.map(d => d.id).join(', '));

    if (PREFERRED_CENTER == null || Number.isNaN(PREFERRED_CENTER)) {
        console.log("PREFERRED_CENTER is not set. Centers in your schedule:");
        console.log(JSON.stringify(listCenters(classes), null, 2));
        console.log("Add the PREFERRED_CENTER secret with your center's ID, then run again. Nothing was booked.");
        process.exitCode = 1;
        return;
    }

    classes = await waitForNewDay(classes);

    const date = lastDay(classes);
    const day = classes.classByDateMap[date];
    const weekday = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date(`${date}T00:00:00Z`).getUTCDay()];
    console.log(`Booking for ${date} (${weekday}) at center ${PREFERRED_CENTER}: ${PREFERRED_WORKOUT}, slots ${PREFERRED_SLOTS.join(', ')}, waitlist ${ENABLE_WAITLIST ? 'on' : 'off'}`);

    if (config.preferredDays.length && !config.preferredDays.includes(weekday)) {
        console.log(`${weekday} is not in PREFERRED_DAYS (${config.preferredDays.join(',')}). Nothing to book.`);
        return;
    }

    if (!day) throw new Error(`No schedule returned for ${date}.`);

    if (hasBookingForDate(day)) {
        console.log(`Already booked on ${date}. Skipping.`);
        return;
    }

    const slots = expandSlots(day);
    debug("Slots to try, in order:", slots.join(', ') || '(none)');

    for (const slot of slots) {
        const found = getSlots(day, slot);
        if (found.length === 0) continue;

        const c = found[0];
        if (c.state === 'WAITLIST_AVAILABLE') {
            const n = (c.waitlistInfo && c.waitlistInfo.waitlistedUserCount) || 0;
            console.log(`Found ${c.workoutName} at ${slot} on ${date}: full, joining waitlist (${n} ahead)`);
        } else {
            console.log(`Found ${c.workoutName} at ${slot} on ${date}: ${c.availableSeats} seats available`);
        }

        if (config.dryRun) {
            console.log(`DRY RUN: would book class ${c.id}. Nothing was booked.`);
            return;
        }
        await makeAPICall(URI.BOOK_CLASS(c.id), 'POST', {});
        console.log(c.state === 'WAITLIST_AVAILABLE' ? "Joined waitlist successfully!" : "Class booked successfully!");
        return;
    }

    const names = [...new Set(allCenterClasses(day)
        .filter(x => x.center.centerId == PREFERRED_CENTER)
        .flatMap(x => (x.center.classes || []).map(c => c.workoutName)))];
    console.log(`No bookable ${PREFERRED_WORKOUT} class at your slots on ${date}.`);
    console.log(`Workouts at center ${PREFERRED_CENTER} that day: ${names.length ? names.join(', ') : '(none; check PREFERRED_CENTER)'}`);
    process.exitCode = 1;
}

main().catch(error => {
    const msg = String(error && error.message || error);
    if (error && (error.status === 401 || error.status === 403) || /login required/i.test(msg)) {
        console.error("Login Required: your cult.fit session expired. Copy a fresh cURL and update the CURL_COMMAND secret.");
    }
    console.error("Booking failed:", msg);
    process.exitCode = 1;
});
