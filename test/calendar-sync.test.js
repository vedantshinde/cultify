const assert = require('node:assert/strict');
const test = require('node:test');
const { syncCalendar } = require('../calendar-sync');

const now = new Date('2026-12-01T12:00:00+05:30');
const booking = {
    classId: 'class-a',
    title: 'Yoga',
    start: '2026-12-02T08:00:00+05:30',
    end: '2026-12-02T08:50:00+05:30',
    location: 'Test Centre',
};
const snapshot = {
    accountId: 'example-account',
    bookings: [booking],
    unbookedClassIds: [],
    missingDetailsCount: 0,
};

function fakeCalendar() {
    const events = new Map();
    const mutations = [];
    return {
        events,
        mutations,
        async getEvent(id) {
            return events.get(id) ?? null;
        },
        async insertEvent(event) {
            mutations.push({ insert: event.id });
            events.set(event.id, structuredClone(event));
        },
        async patchEvent(id, updates) {
            mutations.push({ patch: id, updates });
            Object.assign(events.get(id), updates);
        },
        async listOwnedEvents() {
            return [...events.values()];
        },
        async getBusy() {
            return [];
        },
    };
}

async function run(calendar, changes = {}) {
    return syncCalendar({ snapshot, calendar, now, ...changes });
}

test('projects a future booking to one private event with a stable ID and a start-time reminder', async () => {
    const calendar = fakeCalendar();
    assert.equal((await run(calendar)).created, 1);
    const [event] = calendar.events.values();
    assert.match(event.id, /^[a-v0-9]{5,1024}$/);
    assert.equal(event.summary, 'Yoga');
    assert.equal(event.start.dateTime, '2026-12-02T08:00:00+05:30');
    assert.equal(event.end.dateTime, '2026-12-02T08:50:00+05:30');
    assert.equal(event.location, 'Test Centre');
    assert.equal(event.visibility, 'private');
    assert.equal(event.status, 'confirmed');
    assert.deepEqual(event.reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] });
    assert.ok(!(event.attendees?.length));
    assert.notEqual(event.extendedProperties.private.cultifyOwner, snapshot.accountId);
    assert.equal(event.extendedProperties.private.cultifyClassId, 'class-a');

    event.start.dateTime = '2026-12-02T02:30:00Z';
    assert.equal((await run(calendar)).unchanged, 1);
    assert.equal(calendar.mutations.length, 1);

    await run(calendar, { snapshot: { ...snapshot, accountId: 'second-account' } });
    assert.equal(calendar.events.size, 2);
});

test('patches only changed managed fields and preserves unrelated event details', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const [event] = calendar.events.values();
    event.colorId = '8';
    event.description = 'Personal note';
    event.extendedProperties.private.other = 'keep';
    event.reminders = { useDefault: false };

    const revised = { ...booking, title: 'Pilates', location: 'Updated Centre' };
    const result = await run(calendar, { snapshot: { ...snapshot, bookings: [revised] } });

    assert.equal(result.updated, 1);
    assert.deepEqual(calendar.mutations.at(-1), {
        patch: event.id,
        updates: {
            summary: 'Pilates',
            location: 'Updated Centre',
            reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] },
        },
    });
    assert.equal(event.colorId, '8');
    assert.equal(event.description, 'Personal note');
    assert.equal(event.extendedProperties.private.other, 'keep');
});

test('cancels only explicitly unbooked future events with matching ownership and deterministic ID', async () => {
    const calendar = fakeCalendar();
    function makeBooking(classId, start = booking.start, end = booking.end) {
        return { ...booking, classId, start, end };
    }
    await run(calendar, { snapshot: { ...snapshot, bookings: [
        booking,
        makeBooking('omitted'),
        makeBooking('past', '2026-12-01T11:45:00+05:30', '2026-12-01T12:30:00+05:30'),
        makeBooking('wrong-owner'),
        makeBooking('wrong-class'),
    ] }, now: new Date('2026-11-30T08:00:00+05:30') });
    const [correct, omitted, past, wrongOwner, wrongClass] = calendar.events.values();
    wrongOwner.extendedProperties.private.cultifyOwner = 'other';
    wrongClass.extendedProperties.private.cultifyClassId = 'some-other-class';
    calendar.events.set('fakeid', { ...structuredClone(correct), id: 'fakeid' });

    const result = await run(calendar, { snapshot: {
        ...snapshot, bookings: [],
        unbookedClassIds: ['class-a', 'past', 'wrong-owner', 'wrong-class', 'some-other-class'],
    } });

    assert.equal(result.cancelled, 1);
    assert.deepEqual(calendar.mutations.slice(5), [{ patch: correct.id, updates: { status: 'cancelled' } }]);
    assert.equal(correct.status, 'cancelled');
    for (const event of [omitted, past, wrongOwner, wrongClass, calendar.events.get('fakeid')]) {
        assert.equal(event.status, 'confirmed');
    }
});

test('keeps existing events when a snapshot is incomplete, contradictory or malformed', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const variants = [
        { bookings: [], missingDetailsCount: 1 },
        { bookings: [{ ...booking, end: undefined }] },
        { bookings: [{ ...booking, classId: 'another-class', end: booking.start }] },
        { bookings: [{ ...booking, classId: 'another-class', end: '2026-12-02T09:00:00' }] },
        { bookings: [{ ...booking, classId: 'another-class', start: '2026-02-30T08:00:00+05:30' }] },
        { bookings: [booking] },
        { bookings: [], unbookedClassIds: ['class-a', null] },
    ];
    for (const variant of variants) {
        const result = await run(calendar, { snapshot: {
            ...snapshot, unbookedClassIds: ['class-a'], ...variant,
        } });
        assert.equal(result.cancelled, 0);
    }
    assert.equal(calendar.events.size, 1);
    assert.equal(calendar.mutations.length, 1);
});

test('does not cancel when the event fetched for cancellation no longer matches ownership', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const [event] = calendar.events.values();
    calendar.getEvent = async () => ({
        ...event, extendedProperties: { private: { ...event.extendedProperties.private, cultifyOwner: 'other' } },
    });
    const result = await run(calendar, { snapshot: {
        ...snapshot, bookings: [], unbookedClassIds: ['class-a'],
    } });
    assert.equal(result.cancelled, 0);
    assert.equal(event.status, 'confirmed');
    assert.equal(calendar.mutations.length, 1);
});

test('verified rebooking reinstates the same event and applies revised details', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const [event] = calendar.events.values();
    await run(calendar, { snapshot: { ...snapshot, bookings: [], unbookedClassIds: ['class-a'] } });
    const result = await run(calendar, { snapshot: {
        ...snapshot, bookings: [{ ...booking, title: 'Yoga Flow' }],
    } });

    assert.equal(result.updated, 1);
    assert.equal(calendar.events.size, 1);
    assert.deepEqual(calendar.mutations.at(-1), {
        patch: event.id, updates: { status: 'confirmed', summary: 'Yoga Flow' },
    });
});

test('reads a conflicting event and patches it only when ownership is verified', async () => {
    const proveCalendar = fakeCalendar();
    await run(proveCalendar);
    const [existing] = proveCalendar.events.values();
    for (const verified of [true, false]) {
        const calendar = fakeCalendar();
        calendar.insertEvent = async idEvent => {
            const event = { ...structuredClone(existing), summary: 'Old title' };
            if (!verified) {
                event.extendedProperties.private.cultifyClassId = 'unknown';
            }
            calendar.events.set(idEvent.id, event);
            throw Object.assign(new Error('PRIVATE PROVIDER BODY'), { status: 409 });
        };
        const result = await run(calendar);
        assert.equal(result.updated, Number(verified));
        assert.equal(result.unresolved, Number(!verified));
        assert.equal(calendar.events.get(existing.id).summary, verified ? 'Yoga' : 'Old title');
        assert.equal(calendar.mutations.length, Number(verified));
    }
});

test('does not blindly recreate a tombstone or an event the provider cannot restore', async () => {
    for (const scenario of ['metadata omitted', 'gone', 'restore denied']) {
        const calendar = fakeCalendar();
        await run(calendar);
        const [event] = calendar.events.values();
        event.status = 'cancelled';
        if (scenario === 'metadata omitted') {
            delete event.extendedProperties;
        } else if (scenario === 'gone') {
            calendar.getEvent = async () => {
                throw Object.assign(new Error('PRIVATE PROVIDER BODY'), { status: 410 });
            };
        } else {
            calendar.patchEvent = async () => {
                throw Object.assign(new Error('PRIVATE PROVIDER BODY'), { status: 403 });
            };
        }
        const result = await run(calendar);
        assert.equal(result.unresolved, 1);
        assert.deepEqual(calendar.mutations, [{ insert: event.id }]);
    }
});

test('preserves description text and notes only a strict busy interval overlap', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const [event] = calendar.events.values();
    event.description = 'Personal note\n';
    const boundaryIntervals = [
        { start: '2026-12-02T02:00:00Z', end: '2026-12-02T02:30:00Z' },
        { start: '2026-12-02T03:20:00Z', end: '2026-12-02T04:00:00Z' },
    ];
    const overlap = { start: '2026-12-02T03:00:00Z', end: '2026-12-02T03:21:00Z' };
    const conflictCalendarIds = ['example-conflict-calendar'];
    calendar.getBusy = async query => {
        assert.deepEqual(query, {
            calendarIds: conflictCalendarIds, timeMin: '2026-12-02T02:30:00.000Z',
            timeMax: '2026-12-02T03:20:00.000Z',
        });
        return [...boundaryIntervals, overlap];
    };

    assert.equal((await run(calendar, { conflictCalendarIds })).conflicts, 1);
    assert.match(event.description, /^Personal note\n\n.*overlap/i);

    calendar.getBusy = async () => boundaryIntervals;
    assert.equal((await run(calendar, { conflictCalendarIds })).conflicts, 0);
    assert.equal(event.description, 'Personal note\n');
});

test('keeps writing during a free/busy outage and reports only counts', async () => {
    const calendar = fakeCalendar();
    calendar.getBusy = async () => { throw new Error('PRIVATE PROVIDER BODY'); };
    const result = await run(calendar, { conflictCalendarIds: ['example-conflict-calendar'] });

    assert.equal(result.created, 1);
    assert.equal(result.conflictCheckFailures, 1);
    assert.ok(Object.values(result).every(Number.isInteger));
});

test('dry run forecasts calendar changes without mutating and works without OAuth', async () => {
    const calendar = fakeCalendar();
    const initial = await run(calendar, { dryRun: true });
    assert.equal(initial.created, 1);
    assert.equal(calendar.events.size, 0);

    await run(calendar);
    const cancellation = await run(calendar, { dryRun: true, snapshot: {
        ...snapshot, bookings: [], unbookedClassIds: ['class-a'],
    } });
    assert.equal(cancellation.cancelled, 1);
    assert.equal(calendar.mutations.length, 1);

    assert.deepEqual(await run(undefined, { dryRun: true }), {
        bookings: 1, explicitUnbookings: 0, missingDetails: 0,
    });
});

test('provider errors reaching the command omit calendar payloads and identifiers', async () => {
    const calendar = fakeCalendar();
    calendar.insertEvent = async () => {
        throw Object.assign(new Error('PRIVATE PROVIDER BODY'), { status: 500 });
    };
    await assert.rejects(run(calendar), error => {
        assert.match(error.message, /insert/i);
        assert.doesNotMatch(String(error.stack), /PRIVATE PROVIDER BODY/);
        assert.equal(error.cause, undefined);
        return true;
    });
});

test('leaves a projected event alone if it has been turned into a recurring series', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const [event] = calendar.events.values();
    event.recurrence = ['RRULE:FREQ=WEEKLY'];

    const revised = await run(calendar, { snapshot: {
        ...snapshot, bookings: [{ ...booking, title: 'Yoga Flow' }],
    } });
    assert.equal(revised.unresolved, 1);
    const unbooked = await run(calendar, { snapshot: {
        ...snapshot, bookings: [], unbookedClassIds: ['class-a'],
    } });
    assert.equal(unbooked.cancelled, 0);
    assert.equal(calendar.mutations.length, 1);
});

test('uses the freshly read event version for a conditional cancellation', async () => {
    const calendar = fakeCalendar();
    await run(calendar);
    const [event] = calendar.events.values();
    calendar.listOwnedEvents = async () => [{ ...event, etag: '"old-version"' }];
    calendar.getEvent = async () => ({ ...event, etag: '"current-version"' });
    const patchEvent = calendar.patchEvent;
    calendar.patchEvent = async (id, updates, options) => {
        assert.deepEqual(options, { etag: '"current-version"' });
        await patchEvent(id, updates);
    };
    const result = await run(calendar, { snapshot: {
        ...snapshot, bookings: [], unbookedClassIds: ['class-a'],
    } });

    assert.equal(result.cancelled, 1);
    assert.equal(event.status, 'cancelled');
});
