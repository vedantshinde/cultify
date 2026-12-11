const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REQUEST_TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;
const IST_OFFSET_MS = 330 * 60_000;

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function calendarDateAtUtcMidnight(date) {
    if (typeof date !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
    const utc = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === date ? utc.getTime() : NaN;
}

function coversDate(event, day) {
    if (event?.status === 'cancelled' || typeof event?.summary !== 'string' ||
            event.summary.trim().toLowerCase() !== 'cultify block') return false;
    const start = calendarDateAtUtcMidnight(event.start?.date);
    const end = calendarDateAtUtcMidnight(event.end?.date);
    return start <= day && day < end;
}

function encodeId(id) {
    if (typeof id !== 'string' || id.length === 0 || id === '.' || id === '..') {
        throw new Error('Invalid Google Calendar identifier');
    }
    return encodeURIComponent(id);
}

function createGoogleCalendar({
    calendarId, clientId, clientSecret, refreshToken, fetchImpl = globalThis.fetch,
}) {
    const eventsUrl = `${CALENDAR_API}/calendars/${encodeId(calendarId)}/events`;
    let accessToken;
    let refreshAt = 0;
    let pendingRefresh;

    async function request(label, url, options, { allowNotFound = false } = {}) {
        const controller = new AbortController();
        const timeoutError = new Error(`${label} request timed out`);
        let timer;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(timeoutError);
            }, REQUEST_TIMEOUT_MS);
        });
        try {
            let response;
            try {
                const fetchResult = fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal });
                response = await Promise.race([fetchResult, deadline]);
            } catch {
                if (controller.signal.aborted) throw timeoutError;
                throw new Error(`${label} request failed`);
            }
            if (!response.ok) {
                response.body?.cancel().catch(() => {});
                const status = Number.isInteger(response.status) ? response.status : undefined;
                if (allowNotFound && status === 404) return null;
                const suffix = status === undefined ? '' : ` (HTTP ${status})`;
                const error = new Error(`${label} request failed${suffix}`);
                if (label === 'Google Calendar') error.status = status;
                throw error;
            }
            let data;
            try {
                data = await Promise.race([response.json(), deadline]);
            } catch {
                if (controller.signal.aborted) throw timeoutError;
                throw new Error(`${label} returned an invalid response`);
            }
            if (!isObject(data)) throw new Error(`${label} returned an invalid response`);
            return data;
        } finally {
            clearTimeout(timer);
        }
    }

    async function refreshAccessToken() {
        const startedAt = Date.now();
        const data = await request('Google OAuth', TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: clientId,
                client_secret: clientSecret,
                refresh_token: refreshToken,
            }),
        });
        if (typeof data.access_token !== 'string' || !/^[\x21-\x7E]+$/.test(data.access_token)) {
            throw new Error('Google OAuth returned an invalid access token');
        }
        accessToken = data.access_token;
        if (Number.isFinite(data.expires_in) && data.expires_in > 0) {
            const lifetimeMs = data.expires_in * 1_000;
            refreshAt = startedAt + lifetimeMs - Math.min(30_000, lifetimeMs / 10);
        } else {
            refreshAt = 0;
        }
        return accessToken;
    }

    async function getAccessToken() {
        if (accessToken && Date.now() < refreshAt) return accessToken;
        pendingRefresh ??= refreshAccessToken().finally(() => { pendingRefresh = undefined; });
        return pendingRefresh;
    }

    async function requestCalendar(url, method, { allowNotFound = false, body, etag } = {}) {
        const accessToken = await getAccessToken();
        const headers = { Authorization: `Bearer ${accessToken}` };
        const options = { method, headers };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            try {
                options.body = JSON.stringify(body);
            } catch {
                throw new Error('Invalid Google Calendar request body');
            }
        }
        if (etag !== undefined) headers['If-Match'] = etag;
        return request('Google Calendar', url, options, { allowNotFound });
    }

    async function* listEventPages(query) {
        const seenPageTokens = new Set();
        for (;;) {
            const { items = [], nextPageToken } = await requestCalendar(`${eventsUrl}?${query}`, 'GET');
            if (!Array.isArray(items)) throw new Error('Google Calendar returned an invalid event page');
            yield items;
            if (nextPageToken === undefined) return;
            if (typeof nextPageToken !== 'string' || !nextPageToken || seenPageTokens.has(nextPageToken)) {
                throw new Error('Google Calendar returned an invalid event page cursor');
            }
            seenPageTokens.add(nextPageToken);
            query.set('pageToken', nextPageToken);
        }
    }

    return {
        async getEvent(id) {
            return requestCalendar(`${eventsUrl}/${encodeId(id)}`, 'GET', { allowNotFound: true });
        },
        async insertEvent(body) {
            return requestCalendar(`${eventsUrl}?sendUpdates=none`, 'POST', { body });
        },
        async patchEvent(id, body, { etag } = {}) {
            return requestCalendar(`${eventsUrl}/${encodeId(id)}?sendUpdates=none`, 'PATCH', { body, etag });
        },
        async listOwnedEvents({ owner, timeMin }) {
            if (typeof owner !== 'string' || !owner.trim()) {
                throw new Error('Invalid Google Calendar owner');
            }
            const query = new URLSearchParams({
                privateExtendedProperty: `cultifyOwner=${owner}`,
                showDeleted: 'false',
                singleEvents: 'false',
                timeMin,
            });
            const events = [];
            for await (const items of listEventPages(query)) {
                for (const event of items) {
                    if (event?.extendedProperties?.private?.cultifyOwner === owner &&
                            event.status !== 'cancelled' && !event.recurringEventId && !event.recurrence?.length) {
                        events.push(event);
                    }
                }
            }
            return events;
        },
        async hasDateBlock(date) {
            const day = calendarDateAtUtcMidnight(date);
            if (!Number.isFinite(day)) throw new Error('Invalid class date for Google Calendar');

            const query = new URLSearchParams({
                timeMin: new Date(day - IST_OFFSET_MS).toISOString(),
                timeMax: new Date(day - IST_OFFSET_MS + DAY_MS).toISOString(),
                showDeleted: 'false',
                singleEvents: 'true',
                fields: 'nextPageToken,items(summary,status,start/date,end/date)',
            });
            for await (const items of listEventPages(query)) {
                if (items.some(event => coversDate(event, day))) return true;
            }
            return false;
        },
        async getBusy({ calendarIds, timeMin, timeMax }) {
            if (!Array.isArray(calendarIds) || calendarIds.some((id) => typeof id !== 'string' || !id.trim())) {
                throw new Error('Invalid Google Calendar conflict calendars');
            }
            const ids = [...new Set(calendarIds)];
            if (!ids.length) return [];

            const { calendars } = await requestCalendar(`${CALENDAR_API}/freeBusy`, 'POST', {
                body: { timeMin, timeMax, items: ids.map((id) => ({ id })) },
            });
            const intervals = [];
            for (const id of ids) {
                const calendar = isObject(calendars) && Object.hasOwn(calendars, id) ? calendars[id] : null;
                if (!isObject(calendar) || !Array.isArray(calendar.busy) ||
                        (calendar.errors !== undefined && (!Array.isArray(calendar.errors) || calendar.errors.length))) {
                    throw new Error('Google Calendar returned incomplete free/busy information');
                }
                for (const interval of calendar.busy) {
                    const start = typeof interval?.start === 'string' ? Date.parse(interval.start) : NaN;
                    const end = typeof interval?.end === 'string' ? Date.parse(interval.end) : NaN;
                    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
                        throw new Error('Google Calendar returned an invalid free/busy interval');
                    }
                    intervals.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
                }
            }
            return intervals;
        },
    };
}

module.exports = { createGoogleCalendar };
