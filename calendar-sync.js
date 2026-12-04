'use strict';

const { createHash } = require('node:crypto');

const CONFLICT_NOTE = 'Cultify detected a calendar overlap.';
const RFC3339 = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

function isText(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function instant(value) {
    const date = typeof value === 'string' && RFC3339.exec(value);
    if (!date) return NaN;
    const midnight = new Date(date[1] + 'T00:00:00Z');
    if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date[1])) return NaN;
    return Date.parse(value);
}

function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}

function eventId(owner, classId) {
    return 'cult' + sha256(JSON.stringify([owner, classId]));
}

function isOwned(event, owner, classId, id) {
    const metadata = event?.extendedProperties?.private;
    return event?.id === id && metadata?.cultifyOwner === owner && metadata.cultifyClassId === classId &&
        !event.recurringEventId && !event.recurrence?.length;
}

function readSnapshot(snapshot, nowMs) {
    if (!isText(snapshot?.accountId) || !Array.isArray(snapshot.bookings) ||
        !Array.isArray(snapshot.unbookedClassIds) || !Number.isSafeInteger(snapshot.missingDetailsCount) ||
        snapshot.missingDetailsCount < 0) {
        throw new Error('Invalid Cult booking snapshot.');
    }

    const confirmed = new Map();
    const ambiguous = new Set();
    let missingDetails = snapshot.missingDetailsCount;
    for (const booking of snapshot.bookings) {
        const startMs = instant(booking?.start);
        const endMs = instant(booking?.end);
        if (!isText(booking?.classId) || !isText(booking.title) || !isText(booking.location) ||
            !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
            missingDetails++;
            if (isText(booking?.classId)) ambiguous.add(booking.classId);
            continue;
        }

        const previous = confirmed.get(booking.classId);
        if (previous && (previous.title !== booking.title || previous.location !== booking.location ||
            previous.startMs !== startMs || previous.endMs !== endMs)) {
            ambiguous.add(booking.classId);
        }
        confirmed.set(booking.classId, { ...booking, startMs, endMs });
    }

    const unbookings = new Set(snapshot.unbookedClassIds.filter(isText));
    for (const classId of unbookings) {
        if (confirmed.has(classId)) ambiguous.add(classId);
    }

    const bookings = [...confirmed.values()]
        .filter(booking => booking.startMs > nowMs && !ambiguous.has(booking.classId));
    const canCancel = missingDetails === 0 && ambiguous.size === 0 && snapshot.unbookedClassIds.every(isText);
    return { bookings, unbookings, missingDetails, canCancel };
}

async function calendarCall(operation, call) {
    try {
        return await call();
    } catch (error) {
        const status = error?.status;
        if (Number.isInteger(status) && status >= 400 && status <= 599) {
            throw Object.assign(new Error(`Calendar ${operation} failed (HTTP ${status}).`), { status });
        }
        throw new Error(`Calendar ${operation} failed.`);
    }
}

async function readBusy(calendar, calendarIds, bookings) {
    if (!calendarIds.length || !bookings.length) return [];
    let earliest = Infinity;
    let latest = -Infinity;
    for (const booking of bookings) {
        earliest = Math.min(earliest, booking.startMs);
        latest = Math.max(latest, booking.endMs);
    }

    try {
        const busy = await calendar.getBusy({
            calendarIds,
            timeMin: new Date(earliest).toISOString(),
            timeMax: new Date(latest).toISOString(),
        });
        const intervals = busy.map(interval => ({ start: instant(interval.start), end: instant(interval.end) }));
        return intervals.every(interval => interval.start < interval.end) ? intervals : null;
    } catch {
        return null;
    }
}

function desiredEvent(booking, owner, id, hasConflict) {
    const event = {
        id,
        status: 'confirmed',
        summary: booking.title,
        start: { dateTime: booking.start },
        end: { dateTime: booking.end },
        location: booking.location,
        visibility: 'private',
        reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] },
        extendedProperties: { private: { cultifyOwner: owner, cultifyClassId: booking.classId } },
    };
    if (hasConflict) event.description = CONFLICT_NOTE;
    return event;
}

function eventUpdates(event, desired, hasConflict) {
    const updates = {};
    for (const key of ['status', 'summary', 'location', 'visibility']) {
        if (event[key] !== desired[key]) updates[key] = desired[key];
    }

    for (const key of ['start', 'end']) {
        if (instant(event[key]?.dateTime) !== instant(desired[key].dateTime)) {
            updates[key] = desired[key];
        }
    }

    const overrides = event.reminders?.overrides;
    const [reminder] = desired.reminders.overrides;
    if (event.reminders?.useDefault !== false || overrides?.length !== 1 ||
            overrides[0]?.method !== reminder.method || overrides[0]?.minutes !== reminder.minutes) {
        updates.reminders = desired.reminders;
    }

    if (hasConflict !== null) {
        const description = typeof event.description === 'string' ? event.description : '';
        const lines = description.split('\n');
        const noteIndex = lines.indexOf(CONFLICT_NOTE);
        if (hasConflict && noteIndex === -1) {
            updates.description = description ? description + '\n' + CONFLICT_NOTE : CONFLICT_NOTE;
        } else if (!hasConflict && noteIndex !== -1) {
            lines.splice(noteIndex, 1);
            updates.description = lines.join('\n');
        }
    }
    return updates;
}

function patch(calendar, event, updates) {
    return calendarCall('patch', () => isText(event.etag)
        ? calendar.patchEvent(event.id, updates, { etag: event.etag })
        : calendar.patchEvent(event.id, updates));
}

async function findEvent(calendar, id) {
    try {
        return await calendarCall('read', () => calendar.getEvent(id));
    } catch (error) {
        // A gone ID may still be reserved. Keep it out of the insert path.
        if (error.status === 410) return { id, status: 'cancelled' };
        throw error;
    }
}

async function reconcileBooking(calendar, booking, owner, hasConflict, dryRun) {
    const id = eventId(owner, booking.classId);
    const desired = desiredEvent(booking, owner, id, hasConflict);
    let event = await findEvent(calendar, id);

    if (!event) {
        if (dryRun) return 'created';
        try {
            await calendarCall('insert', () => calendar.insertEvent(desired));
            return 'created';
        } catch (error) {
            if (error.status !== 409) throw error;
            event = await findEvent(calendar, id);
        }
    }

    if (!isOwned(event, owner, booking.classId, id)) return 'unresolved';
    const updates = eventUpdates(event, desired, hasConflict);
    if (Object.keys(updates).length === 0) return 'unchanged';
    if (!dryRun) {
        try {
            await patch(calendar, event, updates);
        } catch (error) {
            if (event.status === 'cancelled' && [403, 404, 410].includes(error.status)) return 'unresolved';
            throw error;
        }
    }
    return 'updated';
}

function isFutureOwned(event, owner, classId, nowMs) {
    const startMs = instant(event?.start?.dateTime);
    const endMs = instant(event?.end?.dateTime);
    return isOwned(event, owner, classId, eventId(owner, classId)) &&
        event.status !== 'cancelled' && startMs > nowMs && endMs > startMs;
}

async function cancelUnbookings(calendar, unbookings, owner, now, dryRun) {
    if (!unbookings.size) return 0;
    const events = await calendarCall('list', () => calendar.listOwnedEvents({ owner, timeMin: now.toISOString() }));
    if (!Array.isArray(events)) throw new Error('Calendar list returned invalid events.');

    let cancelled = 0;
    const seen = new Set();
    for (const candidate of events) {
        const classId = candidate?.extendedProperties?.private?.cultifyClassId;
        if (!unbookings.has(classId) || seen.has(classId) || !isFutureOwned(candidate, owner, classId, now.getTime())) {
            continue;
        }
        seen.add(classId);
        const event = await findEvent(calendar, candidate.id);
        if (!isFutureOwned(event, owner, classId, now.getTime())) continue;
        if (!dryRun) await patch(calendar, event, { status: 'cancelled' });
        cancelled++;
    }
    return cancelled;
}

async function syncCalendar({ snapshot, calendar, conflictCalendarIds = [], now = new Date(), dryRun = false }) {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Invalid calendar sync time.');
    const { bookings, unbookings, missingDetails, canCancel } = readSnapshot(snapshot, now.getTime());
    const counts = { bookings: bookings.length, explicitUnbookings: unbookings.size, missingDetails };
    if (dryRun && !calendar) return counts;
    if (!calendar) throw new Error('Calendar sync requires a Google Calendar connection.');

    const owner = sha256(snapshot.accountId);
    const busy = await readBusy(calendar, conflictCalendarIds, bookings);
    const results = {
        ...counts,
        created: 0,
        updated: 0,
        cancelled: 0,
        unchanged: 0,
        conflicts: 0,
        conflictCheckFailures: Number(busy === null),
        unresolved: 0,
    };

    for (const booking of bookings) {
        const hasConflict = busy === null ? null
            : busy.some(interval => interval.start < booking.endMs && booking.startMs < interval.end);
        if (hasConflict) results.conflicts++;
        const result = await reconcileBooking(calendar, booking, owner, hasConflict, dryRun);
        results[result]++;
    }
    if (canCancel) results.cancelled = await cancelUnbookings(calendar, unbookings, owner, now, dryRun);
    return results;
}

module.exports = { syncCalendar };
