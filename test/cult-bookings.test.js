'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readCultBookings } = require('../cult-bookings');

const config = { preferredCenter: 151, cookies: 'at=fixture-token', timezone: 'Asia/Kolkata' };
const now = new Date('2026-12-02T02:00:00Z');
const user = { user: { userId: 123, isNotLoggedIn: false } };
const scheduledClass = (id, fields = {}) => ({
    id, centerID: 151, workoutName: 'Yoga', state: 'BOOKED', ...fields
});
const slot = (id, classes) => ({ id, classes });
const day = (id, classByTimeList) => ({ id, classByTimeList });
const schedule = (...days) => ({ title: ' Cult Test Center ', classByDateList: days });

function serve({ auth = user, classes = schedule(), details = {}, calls = [] } = {}) {
    return async (url, options) => {
        const target = new URL(url);
        calls.push([options.method, target.pathname]);
        assert.equal(target.origin, 'https://www.cult.fit');
        assert.equal(options.headers.Cookie, config.cookies);
        let body;
        if (target.pathname === '/api/user/status') {
            assert.equal(options.method, 'POST');
            assert.equal(options.body, '{}');
            body = auth;
        } else if (target.pathname === '/api/cult/classes') {
            assert.equal(options.method, 'GET');
            assert.equal(target.searchParams.get('center'), '151');
            body = classes;
        } else {
            assert.equal(options.method, 'GET');
            assert.match(target.pathname, /^\/api\/cult\/class\/\d+$/);
            body = details[target.pathname.split('/').pop()];
        }
        return body instanceof Response ? body : new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 404 : 200 });
    };
}

const read = options => readCultBookings(config, { now, fetchImpl: serve(options) });

test('reads confirmed bookings only at the configured center with exact future IST times', async () => {
    const calls = [];
    const classes = schedule(day('2026-12-02', [
        slot('07:30:00', [scheduledClass('1', { endTime: '08:20:00' })]),
        {
            ...slot('08:00:00', [
                scheduledClass('2', { endTime: '08:45:00' }),
                scheduledClass('3', { endTime: '08:45:00', centerID: 999 }),
                scheduledClass('4', { state: 'WAITLISTED', isBooked: true, endTime: '08:45:00' }),
                scheduledClass('5', { state: 'WAITLIST_AVAILABLE' }),
                scheduledClass('6', { state: undefined, isBooked: true, durationMinutes: 30 })
            ]),
            nearbyCenters: [{ centerId: 999, classes: [scheduledClass('7', { endTime: '08:45:00' })] }]
        }
    ]));
    assert.deepEqual(await read({ classes, calls }), {
        accountId: '123',
        bookings: [
            { classId: '2', title: 'Yoga', start: '2026-12-02T08:00:00+05:30', end: '2026-12-02T08:45:00+05:30', location: 'Cult Test Center' },
            { classId: '6', title: 'Yoga', start: '2026-12-02T08:00:00+05:30', end: '2026-12-02T08:30:00+05:30', location: 'Cult Test Center' }
        ],
        unbookedClassIds: [],
        missingDetailsCount: 0
    });
    assert.deepEqual(calls, [['POST', '/api/user/status'], ['GET', '/api/cult/classes']]);
});

test('only class details with matching identity can supply a missing exact end', async () => {
    const classes = { classByDateList: [day('2026-12-02', [slot('23:50:00', [
        scheduledClass('1', { workoutName: undefined }),
        scheduledClass('2'),
        scheduledClass('3'),
        scheduledClass('4', { endTime: '23:55:00', durationMinutes: 50 }),
        scheduledClass('5')
    ])])] };
    const details = {
        1: { id: 1, workoutName: 'Yoga', centerName: 'Cult Test Center', endTime: '2026-12-02T18:50:00Z', dropoutStartTime: '22:50:00' },
        2: { id: '2', bookingCancellationLimit: 60, dropoutStartTime: '22:50:00' },
        3: { id: '8', endTime: '2026-12-02T18:50:00Z' },
        5: { id: '5', startTime: '22:50:00', endTime: '23:55:00' }
    };
    assert.deepEqual(await read({ classes, details }), {
        accountId: '123',
        bookings: [
            { classId: '1', title: 'Yoga', start: '2026-12-02T23:50:00+05:30', end: '2026-12-03T00:20:00+05:30', location: 'Cult Test Center' }
        ],
        unbookedClassIds: [],
        missingDetailsCount: 4
    });
});

test('cancellation requires a present future class and consistent explicit state', async () => {
    const cancelled = scheduledClass('1', { state: 'CANCELLED' });
    const duplicate = scheduledClass('7', { endTime: '08:45:00' });
    const classes = schedule(day('2026-12-02', [
        slot('07:00:00', [scheduledClass('6', { state: 'CANCELLED' })]),
        slot('08:00:00', [
            cancelled, cancelled,
            scheduledClass('2', { state: 'AVAILABLE' }),
            scheduledClass('3', { state: 'AVAILABLE', isBooked: false }),
            scheduledClass('4', { state: 'CANCELLED', isBooked: true }),
            scheduledClass('5', { state: 'CANCELLED' }),
            scheduledClass('5', { endTime: '08:45:00' }),
            duplicate, duplicate,
            scheduledClass('8', { state: 'CANCELLED' }),
            scheduledClass('8', { state: 'CANCELLED', centerID: 999 }),
            scheduledClass('9', { state: 'WAITLISTED', isBooked: false })
        ])
    ]));
    const result = await read({ classes: { ...classes, ...user } });
    assert.deepEqual(result.unbookedClassIds, ['1', '3']);
    assert.deepEqual(result.bookings.map(booking => booking.classId), ['7']);
});

test('a schedule without matching account evidence cannot confirm an unbooking', async () => {
    const classes = schedule(day('2026-12-02', [slot('08:00:00', [
        scheduledClass('1', { state: 'AVAILABLE', isBooked: false }),
        scheduledClass('2', { state: 'CANCELLED' }),
        scheduledClass('3', { endTime: '08:45:00' })
    ])]));
    const result = await read({ classes });
    assert.deepEqual(result.unbookedClassIds, []);
    assert.deepEqual(result.bookings.map(booking => booking.classId), ['3']);
});

test('rejects malformed schedule shape and ignores impossible or contradictory class times', async () => {
    await assert.rejects(read({ classes: { classByDateList: [{}] } }), /schedule/i);
    const classes = schedule(day('2026-12-02', [slot('08:00:00', [
        scheduledClass('1', { date: '2026-02-30', endTime: '08:40:00' }),
        scheduledClass('2', { startTime: '07:99:00', endTime: '08:45:00' }),
        scheduledClass('3', { startTime: '09:00:00', endTime: '09:45:00' }),
        scheduledClass('4', { endTime: '24:45:00' }),
        scheduledClass('5', { endTime: '07:59:00' })
    ])]));
    const result = await read({ classes });
    assert.deepEqual(result.bookings, []);
    assert.equal(result.missingDetailsCount, 5);
});

test('rejects anonymous and malformed identity before reading any schedule', async () => {
    for (const auth of [
        { user: { userId: '0' } },
        { user: { userId: '123', isNotLoggedIn: true } },
        { user: { userId: { secret: 'server-marker' } } },
        new Response('server-marker', { status: 401 })
    ]) {
        const calls = [];
        await assert.rejects(read({ auth, calls }), error => /login|auth/i.test(error.message) && !error.message.includes('server-marker'));
        assert.deepEqual(calls, [['POST', '/api/user/status']]);
    }
});

test('an authorization failure while enriching never yields a partial snapshot', async () => {
    const classes = schedule(day('2026-12-02', [slot('08:00:00', [
        scheduledClass('1', { state: 'CANCELLED' }), scheduledClass('2')
    ])]));
    await assert.rejects(read({
        classes: { ...classes, ...user },
        details: { 2: new Response('server-marker', { status: 403 }) }
    }), error => /login|auth/i.test(error.message) && !error.message.includes('server-marker'));
});

test('rejects a schedule carrying contradictory class or session identities', async () => {
    const cancelled = scheduledClass('2', { state: 'CANCELLED' });
    const classes = schedule(day('2026-12-02', [slot('08:00:00', [
        cancelled, scheduledClass('1', { classId: '2', state: 'CANCELLED' })
    ])]));
    await assert.rejects(read({ classes }), /schedule/i);
    for (const userId of [0, 456]) {
        await assert.rejects(read({
            classes: { ...schedule(), user: { userId } }
        }), /login|auth/i);
    }
});
