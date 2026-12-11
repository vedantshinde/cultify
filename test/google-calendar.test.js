const assert = require('node:assert/strict');
const test = require('node:test');
const { inspect } = require('node:util');
const { createGoogleCalendar } = require('../google-calendar');

const credentials = {
    calendarId: 'test/private+calendar@example.test',
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    refreshToken: 'test-refresh-token',
};
const tokenUrl = 'https://oauth2.googleapis.com/token';
const api = 'https://www.googleapis.com/calendar/v3';
const eventsPath = '/calendar/v3/calendars/test%2Fprivate%2Bcalendar%40example.test/events';

function mockGoogle(...responses) {
    const calls = [];
    const calendar = createGoogleCalendar({
        ...credentials,
        async fetchImpl(url, options) {
            calls.push({ url: new URL(url), ...options });
            const response = responses.shift();
            if (response === undefined) throw new Error('Unexpected fetch');
            return typeof response === 'function' ? response() : response;
        },
    });
    return { calendar, calls };
}

function reply(data, status = 200) {
    return new Response(JSON.stringify(data), { status });
}

function token(accessToken = 'test-access-token', expiresIn = 3600) {
    return reply({ access_token: accessToken, expires_in: expiresIn, token_type: 'Bearer' });
}

test('uses the offline OAuth refresh grant for authenticated event reads', async () => {
    const event = { id: 'abc123', status: 'confirmed' };
    const { calendar, calls } = mockGoogle(token(), reply(event));

    assert.deepEqual(await calendar.getEvent('abc123'), event);
    assert.equal(calls.length, 2);
    const [oauthCall, eventCall] = calls;
    assert.equal(oauthCall.url.href, tokenUrl);
    assert.equal(oauthCall.method, 'POST');
    assert.equal(new Headers(oauthCall.headers).get('content-type'), 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(oauthCall.body)), {
        grant_type: 'refresh_token',
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: credentials.refreshToken,
    });
    assert.equal(eventCall.url.href, new URL(eventsPath + '/abc123', api).href);
    assert.equal(eventCall.method, 'GET');
    assert.equal(new Headers(eventCall.headers).get('authorization'), 'Bearer test-access-token');
    assert.equal(oauthCall.redirect, 'error');
    assert.equal(eventCall.redirect, 'error');
});

test('reuses an access token until it expires and shares a pending refresh', async (t) => {
    let now = 100_000;
    t.mock.method(Date, 'now', () => now);
    const event = { id: 'abc123' };
    const { calendar, calls } = mockGoogle(
        token('first-access-token', 5), reply(event), reply(event), reply(event),
        token('next-access-token'), reply(event),
    );

    await Promise.all([calendar.getEvent('abc123'), calendar.getEvent('abc123')]);
    await calendar.getEvent('abc123');
    now += 5_000;
    await calendar.getEvent('abc123');

    assert.deepEqual(calls.map((call) => (
        call.url.href === tokenUrl ? 'refresh' : new Headers(call.headers).get('authorization')
    )), [
        'refresh', 'Bearer first-access-token', 'Bearer first-access-token', 'Bearer first-access-token',
        'refresh', 'Bearer next-access-token',
    ]);
});

function safeGoogleError(status) {
    return (error) => {
        assert.equal(error.status, status);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(
            inspect(error),
            /test-private-body|test-access-token|test-client|test-refresh-token|private(?:\+|%2B)calendar|https:\/\//,
        );
        return true;
    };
}

test('getEvent returns null for an event 404 and preserves a 410', async () => {
    const privateError = { error: { message: 'test-private-body' } };
    const { calendar, calls } = mockGoogle(token(), reply(privateError, 404), reply(privateError, 410));

    assert.equal(await calendar.getEvent('private/id'), null);
    assert.equal(calls[1].url.pathname, eventsPath + '/private%2Fid');
    await assert.rejects(calendar.getEvent('abc123'), safeGoogleError(410));
});

test('an OAuth 404 rejects the request and permits a later refresh', async () => {
    const event = { id: 'abc123' };
    const { calendar } = mockGoogle(reply({ error: 'test-private-body' }, 404), token(), reply(event));

    await assert.rejects(calendar.getEvent('abc123'), safeGoogleError());
    assert.deepEqual(await calendar.getEvent('abc123'), event);
});

test('an OAuth HTTP failure cannot be interpreted as an event conflict or tombstone', async () => {
    const { calendar } = mockGoogle(
        reply({ error: 'test-private-body' }, 409), reply({ error: 'test-private-body' }, 410),
    );

    await assert.rejects(calendar.insertEvent({ id: 'abc123' }), safeGoogleError());
    await assert.rejects(calendar.getEvent('abc123'), safeGoogleError());
});

test('inserts events with no guest updates and exposes a safe HTTP conflict', async () => {
    const event = {
        id: 'abc123',
        summary: 'Yoga',
        extendedProperties: { private: { cultifyOwner: 'owner', cultifyClassId: 'class' } },
    };
    const { calendar, calls } = mockGoogle(
        token(), reply(event), reply({ error: 'test-private-body' }, 409),
    );

    assert.deepEqual(await calendar.insertEvent(event), event);
    const insert = calls[1];
    assert.equal(insert.url.pathname, eventsPath);
    assert.equal(insert.url.searchParams.get('sendUpdates'), 'none');
    assert.equal(insert.method, 'POST');
    assert.equal(new Headers(insert.headers).get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(insert.body), event);
    await assert.rejects(calendar.insertEvent(event), safeGoogleError(409));
    assert.equal(calls.length, 3);
});

test('patches only the submitted fields, with guest updates disabled and optional If-Match', async () => {
    const updates = { status: 'cancelled' };
    const event = { id: 'abc123', ...updates };
    const { calendar, calls } = mockGoogle(
        token(), reply(event), reply({ error: 'test-private-body' }, 412),
    );

    assert.deepEqual(await calendar.patchEvent('abc123', updates), event);
    await assert.rejects(calendar.patchEvent('abc123', updates, { etag: '"owned-version"' }), safeGoogleError(412));
    const [, normal, conditional] = calls;
    for (const patch of [normal, conditional]) {
        assert.equal(patch.url.pathname, eventsPath + '/abc123');
        assert.equal(patch.url.searchParams.get('sendUpdates'), 'none');
        assert.equal(patch.method, 'PATCH');
        assert.deepEqual(JSON.parse(patch.body), updates);
    }
    assert.equal(new Headers(normal.headers).get('if-match'), null);
    assert.equal(new Headers(conditional.headers).get('if-match'), '"owned-version"');
});

test('follows the private-owner cursor and returns only owned one-off events', async () => {
    const owner = 'owner+123';
    const timeMin = '2026-12-01T09:00:00+05:30';
    const fields = { extendedProperties: { private: { cultifyOwner: owner } } };
    const first = { id: 'first', ...fields };
    const last = { id: 'last', ...fields };
    const { calendar, calls } = mockGoogle(
        token(),
        reply({
            items: [
                first,
                { id: 'series', recurrence: ['RRULE:FREQ=WEEKLY'], ...fields },
                { id: 'instance', recurringEventId: 'series', ...fields },
                { id: 'deleted', status: 'cancelled', ...fields },
                { id: 'other', extendedProperties: { private: { cultifyOwner: 'another-owner' } } },
                { id: 'public-only', extendedProperties: { shared: { cultifyOwner: owner } } },
            ],
            nextPageToken: 'next+/=',
        }),
        reply({ nextPageToken: 'final' }),
        reply({ items: [last] }),
    );

    assert.deepEqual(await calendar.listOwnedEvents({ owner, timeMin }), [first, last]);
    assert.deepEqual(calls.slice(1).map((call) => call.url.searchParams.get('pageToken')), [null, 'next+/=', 'final']);
    for (const call of calls.slice(1)) {
        assert.equal(call.url.pathname, eventsPath);
        assert.equal(call.url.searchParams.get('privateExtendedProperty'), 'cultifyOwner=owner+123');
        assert.equal(call.url.searchParams.get('timeMin'), timeMin);
        assert.equal(call.url.searchParams.get('singleEvents'), 'false');
        assert.equal(call.url.searchParams.get('showDeleted'), 'false');
        assert.equal(call.method, 'GET');
    }
});

test('rejects a repeated page cursor instead of listing indefinitely', async () => {
    const { calendar, calls } = mockGoogle(
        token(), reply({ nextPageToken: 'test-private-body' }), reply({ nextPageToken: 'test-private-body' }),
    );

    await assert.rejects(calendar.listOwnedEvents({
        owner: 'owner', timeMin: '2026-12-01T09:00:00Z',
    }), safeGoogleError());
    assert.equal(calls.length, 3);
});

test('finds a date block on a later page of the IST day query', async () => {
    const { calendar, calls } = mockGoogle(
        token(),
        reply({ nextPageToken: 'next+/=' }),
        reply({ items: [{
            id: 'block',
            status: 'confirmed',
            summary: '  CuLtIfY BlOcK  ',
            start: { date: '2026-12-31' },
            end: { date: '2027-01-02' },
        }] }),
    );

    assert.equal(await calendar.hasDateBlock('2026-12-31'), true);
    assert.deepEqual(calls.slice(1).map((call) => call.url.searchParams.get('pageToken')), [null, 'next+/=']);
    for (const call of calls.slice(1)) {
        assert.equal(call.url.pathname, eventsPath);
        assert.equal(call.method, 'GET');
        assert.equal(Date.parse(call.url.searchParams.get('timeMin')), Date.parse('2026-12-30T18:30:00Z'));
        assert.equal(Date.parse(call.url.searchParams.get('timeMax')), Date.parse('2026-12-31T18:30:00Z'));
        assert.equal(call.url.searchParams.get('singleEvents'), 'true');
        assert.equal(call.url.searchParams.get('showDeleted'), 'false');
    }
});

test('covers the interior of an all-day block and excludes its end date', async () => {
    const block = {
        id: 'block',
        summary: 'Cultify block',
        start: { date: '2026-12-01' },
        end: { date: '2026-12-03' },
    };
    const { calendar } = mockGoogle(token(), reply({ items: [block] }), reply({ items: [block] }));

    assert.equal(await calendar.hasDateBlock('2026-12-02'), true);
    assert.equal(await calendar.hasDateBlock('2026-12-03'), false);
});

test('ignores other events that appear in the date block query', async () => {
    const marker = {
        summary: 'Cultify block',
        start: { date: '2026-12-02' },
        end: { date: '2026-12-03' },
    };
    const { calendar } = mockGoogle(token(), reply({ items: [
        { ...marker, id: 'cancelled', status: 'cancelled' },
        { ...marker, id: 'ordinary', summary: 'Cultify booking' },
        { ...marker, id: 'suffix', summary: 'Cultify block for travel' },
        { ...marker, id: 'next-day', start: { date: '2026-12-03' }, end: { date: '2026-12-04' } },
        { ...marker, id: 'malformed', end: { date: '2026-12-32' } },
        { ...marker, id: 'timed', start: { dateTime: '2026-12-02T09:00:00+05:30' },
            end: { dateTime: '2026-12-02T10:00:00+05:30' } },
    ] }));

    assert.equal(await calendar.hasDateBlock('2026-12-02'), false);
});

test('rejects an invalid date before querying Calendar for a date block', async () => {
    const { calendar, calls } = mockGoogle();

    await assert.rejects(calendar.hasDateBlock('2026-02-30'), /invalid.*date/i);
    assert.equal(calls.length, 0);
});

test('reports a Calendar read failure instead of returning an unblocked date', async () => {
    const { calendar } = mockGoogle(token(), reply({ error: 'test-private-body' }, 503));

    await assert.rejects(calendar.hasDateBlock('2026-12-02'), safeGoogleError(503));
});

const busyWindow = {
    timeMin: '2026-12-01T09:00:00Z',
    timeMax: '2026-12-01T13:00:00Z',
};

test('normalizes busy ranges from the selected calendars without exposing calendar metadata', async () => {
    const { calendar, calls } = mockGoogle(token(), reply({
        kind: 'calendar#freeBusy',
        ...busyWindow,
        calendars: {
            'private+calendar@example.test': {
                busy: [{ start: '2026-12-01T15:30:00+05:30', end: '2026-12-01T16:00:00+05:30', extra: 'private' }],
            },
            'other@example.test': { busy: [{ start: '2026-12-01T11:00:00Z', end: '2026-12-01T11:30:00Z' }] },
            'free@example.test': { busy: [] },
        },
    }));
    const calendarIds = ['private+calendar@example.test', 'other@example.test', 'free@example.test'];

    assert.deepEqual(await calendar.getBusy({ calendarIds, ...busyWindow }), [
        { start: '2026-12-01T10:00:00.000Z', end: '2026-12-01T10:30:00.000Z' },
        { start: '2026-12-01T11:00:00.000Z', end: '2026-12-01T11:30:00.000Z' },
    ]);
    const call = calls[1];
    assert.equal(call.url.href, api + '/freeBusy');
    assert.equal(call.method, 'POST');
    assert.deepEqual(JSON.parse(call.body), { ...busyWindow, items: [
        { id: 'private+calendar@example.test' }, { id: 'other@example.test' }, { id: 'free@example.test' },
    ] });
});

test('rejects the whole busy result when a selected calendar is missing or has an error', async () => {
    const valid = { busy: [{ start: '2026-12-01T10:00:00Z', end: '2026-12-01T10:30:00Z' }] };
    const { calendar } = mockGoogle(
        token(),
        reply({
            calendars: {
                good: valid,
                'private+calendar@example.test': { errors: [{ reason: 'test-private-body' }], busy: [] },
            },
        }),
        reply({ calendars: { good: valid } }),
    );
    const query = { calendarIds: ['good', 'private+calendar@example.test'], ...busyWindow };

    await assert.rejects(calendar.getBusy(query), safeGoogleError());
    await assert.rejects(calendar.getBusy(query), safeGoogleError());
});

test('rejects malformed or reversed busy intervals', async () => {
    const { calendar } = mockGoogle(
        token(),
        reply({ calendars: { private: { busy: [{ start: 'test-private-body', end: busyWindow.timeMax }] } } }),
        reply({ calendars: { private: { busy: [{ start: busyWindow.timeMax, end: busyWindow.timeMin }] } } }),
    );
    const query = { calendarIds: ['private'], ...busyWindow };
    await assert.rejects(calendar.getBusy(query), safeGoogleError());
    await assert.rejects(calendar.getBusy(query), safeGoogleError());
});

test('does not contact Google if there are no conflict calendars', async () => {
    const { calendar, calls } = mockGoogle();
    assert.deepEqual(await calendar.getBusy({ calendarIds: [], ...busyWindow }), []);
    assert.equal(calls.length, 0);
});

test('bounds a stalled request even if the transport ignores the abort signal', async (t) => {
    const setTimer = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, delay) => setTimer(callback, Math.min(delay, 5)));
    const { calendar, calls } = mockGoogle(token(), () => new Promise((resolve) => {
        setTimer(() => resolve(reply({ id: 'abc123' })), 25);
    }));

    await assert.rejects(calendar.getEvent('abc123'), { message: /Google Calendar request timed out/ });
    assert.equal(calls[1].signal.aborted, true);
});

test('keeps the timeout active while reading the OAuth response body', async (t) => {
    const setTimer = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, delay) => setTimer(callback, Math.min(delay, 5)));
    const { calendar, calls } = mockGoogle({
        ok: true,
        json: () => new Promise((resolve) => {
            setTimer(() => resolve({ access_token: 'test-access-token' }), 25);
        }),
    });

    await assert.rejects(calendar.getEvent('abc123'), { message: /Google OAuth request timed out/ });
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(calls.length, 1);
});

test('strips transport failures and malformed JSON from errors', async () => {
    const { calendar } = mockGoogle(
        token(),
        () => { throw new Error('test-private-body test-access-token https://example.test/'); },
        new Response('test-private-body', { status: 200 }),
    );

    await assert.rejects(calendar.getEvent('abc123'), safeGoogleError());
    await assert.rejects(calendar.getEvent('abc123'), safeGoogleError());
});

test('rejects an unusable OAuth token without calling Calendar', async () => {
    const { calendar, calls } = mockGoogle(token('test-private-body\ninvalid'));

    await assert.rejects(calendar.getEvent('abc123'), safeGoogleError());
    assert.equal(calls.length, 1);
});

test('requires an explicit owner before listing events', async () => {
    const { calendar, calls } = mockGoogle(token(), reply({ items: [{ id: 'unowned' }] }));

    await assert.rejects(calendar.listOwnedEvents({ timeMin: busyWindow.timeMin }), /invalid.*owner/i);
    assert.equal(calls.length, 0);
});

test('rejects an invalid calendar list instead of treating it as available', async () => {
    const { calendar, calls } = mockGoogle();

    await assert.rejects(calendar.getBusy({ ...busyWindow }), /invalid.*calendar/i);
    assert.equal(calls.length, 0);
});
