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
    const classes = await makeAPICall(URI.GET_CLASSES, 'GET');

    if (!classes || typeof classes !== 'object' || !Array.isArray(classes.days) || !classes.classByDateMap) {
        debug("Top-level keys:", classes && typeof classes === 'object' ? Object.keys(classes) : typeof classes);
        throw new Error(
            "Unexpected response from cult.fit (no class schedule). Either your session expired " +
            "(copy a fresh cURL into CURL_COMMAND) or cult.fit changed its API."
        );
    }
    debug("Top-level keys:", Object.keys(classes));
    debug("Days:", classes.days.map(d => d.id).join(', '));

    if (PREFERRED_CENTER == null || Number.isNaN(PREFERRED_CENTER)) {
        console.log("PREFERRED_CENTER is not set. Centers in your schedule:");
        console.log(JSON.stringify(listCenters(classes), null, 2));
        console.log("Add the PREFERRED_CENTER secret with your center's ID, then run again. Nothing was booked.");
        process.exitCode = 1;
        return;
    }

    const date = classes.days[classes.days.length - 1].id;
    const day = classes.classByDateMap[date];
    console.log(`Booking for ${date} at center ${PREFERRED_CENTER}: ${PREFERRED_WORKOUT}, slots ${PREFERRED_SLOTS.join(', ')}, waitlist ${ENABLE_WAITLIST ? 'on' : 'off'}`);

    if (!day) throw new Error(`No schedule returned for ${date}.`);

    if (hasBookingForDate(day)) {
        console.log(`Already booked on ${date}. Skipping.`);
        return;
    }

    for (const slot of PREFERRED_SLOTS) {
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
