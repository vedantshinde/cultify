'use strict';

const CULT = 'https://www.cult.fit';
const IST_OFFSET = 330 * 60_000;
const DATE = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?)(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value.trim() : '';

function identifier(value) {
    if (Number.isSafeInteger(value) && value > 0) return String(value);
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) && !/^0+$/.test(value) ? value : null;
}

function validDate(date) {
    if (typeof date !== 'string' || !DATE.test(date)) return false;
    const utc = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(utc.getTime()) && utc.toISOString().slice(0, 10) === date;
}

function classTime(date, time) {
    if (typeof time !== 'string') return NaN;
    const timestamp = TIMESTAMP.exec(time);
    if (timestamp && validDate(timestamp[1]) && timestamp[3] !== '-00:00') return Date.parse(time);
    if (!validDate(date) || !CLOCK.test(time)) return NaN;
    return Date.parse(`${date}T${time.length === 5 ? time + ':00' : time}+05:30`);
}

function istISOString(time) {
    const local = new Date(time + IST_OFFSET);
    if (!Number.isFinite(local.getTime())) return null;
    const iso = local.toISOString();
    return validDate(iso.slice(0, 10)) ? iso.replace(/(?:\.000)?Z$/, '+05:30') : null;
}

function knownStatus(entry) {
    const { state, isBooked } = entry;
    if (isBooked != null && typeof isBooked !== 'boolean') return null;
    if (isBooked !== false && (state === 'BOOKED' || (state == null && isBooked === true))) return 'booked';
    if (isBooked !== true && (state === 'CANCELLED' || state === 'CANCELED')) return 'unbooked';
    if (isBooked === false && (state === 'AVAILABLE' || state === 'WAITLIST_AVAILABLE')) return 'unbooked';
    return null;
}

function matchesCenter(entry, centerId) {
    return [entry.centerID, entry.centerId].every(value => value == null || identifier(value) === centerId);
}

function verifiedStart(entry, date, start) {
    return (entry.date == null || entry.date === date) &&
        (entry.startTime == null || classTime(date, entry.startTime) === start);
}

function classEnd(entry, date, start) {
    const { endTime, endDate, durationMinutes } = entry;
    const ends = [];
    if (endTime != null) ends.push(classTime(endDate ?? date, endTime));
    if (durationMinutes != null) {
        const minutes = typeof durationMinutes === 'string' && /^\d+(?:\.\d+)?$/.test(durationMinutes)
            ? Number(durationMinutes) : durationMinutes;
        const duration = typeof minutes === 'number' ? minutes * 60_000 : NaN;
        ends.push(Number.isSafeInteger(duration) ? start + duration : NaN);
    }
    if (!ends.length) return endDate == null ? undefined : NaN;
    const [end] = ends;
    const iso = istISOString(end);
    if (!iso || end <= start || ends.some(value => value !== end)) return NaN;
    return endDate == null || iso.slice(0, 10) === endDate ? end : NaN;
}

function scheduleClasses(schedule, centerId) {
    const invalid = () => new Error('Cult.fit returned an invalid class schedule.');
    if (!record(schedule) || !matchesCenter(schedule, centerId) || !Array.isArray(schedule.classByDateList)) throw invalid();

    const classes = new Map();
    for (const day of schedule.classByDateList) {
        if (!record(day) || !validDate(day.id) || !Array.isArray(day.classByTimeList)) throw invalid();
        for (const slot of day.classByTimeList) {
            if (!record(slot) || typeof slot.id !== 'string' || !CLOCK.test(slot.id) || !Array.isArray(slot.classes)) throw invalid();
            const start = classTime(day.id, slot.id);
            for (const entry of slot.classes) {
                if (!record(entry)) throw invalid();
                const classId = identifier(entry.id);
                if (!classId || (entry.classId != null && identifier(entry.classId) !== classId)) throw invalid();
                const candidate = {
                    status: matchesCenter(entry, centerId) ? knownStatus(entry) : null,
                    date: day.id,
                    start,
                    verifiedStart: verifiedStart(entry, day.id, start),
                    end: classEnd(entry, day.id, start),
                    title: text(entry.workoutName),
                    location: text(entry.centerName) || text(schedule.title)
                };
                const candidates = classes.get(classId) || [];
                candidates.push(candidate);
                classes.set(classId, candidates);
            }
        }
    }
    return classes;
}

function loginRequired() {
    const error = new Error('Cult.fit login required.');
    error.status = 401;
    return error;
}

function verifiedAccount(user, expected) {
    const accountId = identifier(user?.userId);
    if (!record(user) || !accountId || (expected && expected !== accountId) ||
        (user.isNotLoggedIn != null && user.isNotLoggedIn !== false)) throw loginRequired();
    return accountId;
}

function cultRequest(config, fetchImpl) {
    const headers = {
        accept: 'application/json',
        'content-type': 'application/json',
        Cookie: config.cookies,
        apikey: config.apiKey,
        appversion: config.appVersion,
        browsername: config.browserName,
        osname: config.osName,
        timezone: config.timezone,
        'User-Agent': config.userAgent,
        referer: config.referer
    };
    for (const key of Object.keys(headers)) if (headers[key] == null) delete headers[key];

    return async (path, method = 'GET', optional = false) => {
        let response;
        let result;
        try {
            response = await fetchImpl(CULT + path, {
                method, headers, body: method === 'POST' ? '{}' : undefined,
                redirect: 'error', signal: AbortSignal.timeout(15_000)
            });
            if (response.ok) result = await response.json();
        } catch {
            // The transport or response can contain private data. Only emit fixed messages.
        }
        if ([401, 403].includes(response?.status)) throw loginRequired();
        if (record(result)) return result;
        if (optional) return null;
        throw new Error('Could not verify the Cult.fit response.');
    };
}

async function readCultBookings(config, { fetchImpl = globalThis.fetch, now = new Date() } = {}) {
    const centerId = identifier(config.preferredCenter);
    if (!centerId || !/^\d+$/.test(centerId)) throw new Error('A valid PREFERRED_CENTER is required to read Cult.fit bookings.');
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) throw new Error('A valid date is required to read Cult.fit bookings.');

    const request = cultRequest(config, fetchImpl);
    const auth = await request('/api/user/status', 'POST');
    const accountId = verifiedAccount(auth.user);

    const schedule = await request(`/api/cult/classes?center=${encodeURIComponent(centerId)}`);
    const accountBoundSchedule = 'user' in schedule;
    if (accountBoundSchedule) verifiedAccount(schedule.user, accountId);
    const bookings = [];
    const unbookedClassIds = [];
    let missingDetailsCount = 0;
    for (const [classId, candidates] of scheduleClasses(schedule, centerId)) {
        const [candidate] = candidates;
        const { status, date, start, verifiedStart: validStart } = candidate;
        const signature = JSON.stringify(candidate);
        if (candidates.some(entry => JSON.stringify(entry) !== signature)) {
            if (candidates.some(entry => entry.status === 'booked' && entry.start > nowMs)) missingDetailsCount++;
            continue;
        }
        if (start <= nowMs) continue;
        if (!validStart || Number.isNaN(candidate.end)) {
            if (status === 'booked') missingDetailsCount++;
            continue;
        }
        if (status === 'unbooked') {
            // A public schedule can also report that a class is available or cancelled.
            if (accountBoundSchedule) unbookedClassIds.push(classId);
            continue;
        }
        if (status !== 'booked') continue;

        let { end, title, location } = candidate;
        if (end == null || !title || !location) {
            const details = await request(`/api/cult/class/${encodeURIComponent(classId)}`, 'GET', true);
            if (details && 'user' in details) verifiedAccount(details.user, accountId);
            if (details && identifier(details.id ?? details.classId) === classId &&
                (details.classId == null || identifier(details.classId) === classId) &&
                matchesCenter(details, centerId) && verifiedStart(details, date, start) &&
                ((details.state == null && details.isBooked == null) || knownStatus(details) === 'booked')) {
                const detailEnd = classEnd(details, date, start);
                if (detailEnd !== undefined) end = end === undefined || end === detailEnd ? detailEnd : NaN;
                title ||= text(details.workoutName);
                location ||= text(details.centerName);
            }
        }

        if (!Number.isFinite(end) || !title || !location) {
            missingDetailsCount++;
            continue;
        }
        bookings.push({ classId, title, start: istISOString(start), end: istISOString(end), location });
    }
    return { accountId, bookings, unbookedClassIds, missingDetailsCount };
}

module.exports = { readCultBookings };
