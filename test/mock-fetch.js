// Preloaded by test/run.sh: replaces fetch with canned cult.fit responses. No network.
// Shapes mirror what www.cult.fit returned on 2026-11-29 for /api/cult/classes?center=N,
// /api/cult/center and /api/user/status.
const scenario = process.env.MOCK_SCENARIO || 'available';
let scheduleGets = 0;

const cls = (id, workoutName, state, seats, wl) => ({
    id: String(id), productType: 'FITNESS', workoutId: 69, centerID: 151, workoutName, state,
    availableSeats: seats, waitlistInfo: { waitlistedUserCount: wl || 0 }
});
// A class at a different, "nearby" center: must never be booked.
const nearby = id => [{ centerId: 999, centerName: 'Other Center', classes: [cls(id, 'HRX WORKOUT', 'AVAILABLE', 5)] }];

function dayList(id) {
    const hrxState = { full: 'WAITLIST_AVAILABLE' }[scenario] || 'AVAILABLE';
    return {
        id, widgetType: 'BROWSE_CLASS_LIST',
        classByTimeList: [
            { id: '07:00:00', classes: [cls(2, 'BURN', 'AVAILABLE', 3)], nearbyCenters: nearby(1) },
            { id: '08:00:00', classes: [
                cls(3, 'HRX WORKOUT', hrxState, hrxState === 'AVAILABLE' ? 4 : 0, 7),
                cls(4, 'Yoga', scenario === 'booked' ? 'BOOKED' : 'AVAILABLE', 2)
            ] },
            { id: '17:00:00', classes: [cls(6, 'HRX WORKOUT', 'AVAILABLE', 6)] },
            { id: '17:30:00', classes: [], nearbyCenters: nearby(7) },
            { id: '18:00:00', classes: [cls(5, 'HRX WORKOUT', 'AVAILABLE', 6)] }
        ]
    };
}

function centerSchedule() {
    const days = [{ id: '2026-12-01' }, { id: '2026-12-02' }];
    if (scenario === 'opening' && ++scheduleGets === 1) {
        // Before the window opens: the newest day is 12-01, and it has a bookable class we must NOT take.
        return { title: 'Cult Test Center', days: [days[0]], classByDateList: [dayList('2026-12-01')] };
    }
    return { title: 'Cult Test Center', days, classByDateList: [{ id: '2026-12-01', classByTimeList: [] }, dayList('2026-12-02')] };
}

const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

global.fetch = async (url, opts) => {
    const u = new URL(url);
    if (u.hostname === 'oauth2.googleapis.com') {
        return reply(200, { access_token: 'calendar-token', expires_in: 3600 });
    }
    if (u.hostname === 'www.googleapis.com') {
        if (scenario === 'calendar-unavailable') return reply(403, { error: 'Calendar unavailable' });
        return reply(200, { items: scenario === 'calendar-blocked' ? [{
            summary: 'Cultify block',
            start: { date: '2026-12-02' },
            end: { date: '2026-12-03' }
        }] : [] });
    }
    if (u.hostname === 'api.telegram.org') {
        const body = JSON.parse(opts.body);
        console.log(`MOCK TELEGRAM chat=${body.chat_id} ${body.text.replace(/\n/g, ' | ')}`);
        return reply(u.pathname.includes('botBADTOKEN') ? 401 : 200, { ok: true });
    }
    const cookie = opts.headers.Cookie || '';
    if (scenario === 'expired' || !cookie.includes('at=TESTTOKEN')) return reply(401, { message: 'Login Required!' });

    if (u.hostname === 'next.cult.fit' && u.pathname === '/fitness/class-details') {
        const focus = process.env.MOCK_FOCUS || 'Chest & Triceps';
        const widgets = [{ widgetType: 'FORMAT_SUMMARY_WIDGET' }];
        if (focus !== 'none') widgets.push({ widgetType: 'WOD_INFO_WIDGET_V2', focus, mainWorkoutInfo: [{ workoutComponents: [{ title: 'Bench Press' }, { title: 'Push-ups' }] }] });
        return reply(200, { ok: true, data: { widgets } });
    }
    if (opts.method !== 'POST' && /^\/api\/cult\/class\/\d+$/.test(u.pathname)) {
        return reply(200, { id: u.pathname.split('/').pop(), bookingCancellationLimit: 60, dropoutStartTime: '07:00:00' });
    }
    if (u.pathname === '/api/user/status') {
        const anon = scenario === 'anon';
        return reply(200, { user: { userId: anon ? '0' : '123', isNotLoggedIn: anon }, activeMembershipPresent: scenario !== 'nomember' });
    }
    if (u.pathname === '/api/cult/center') {
        return reply(200, [
            { id: 999, name: 'Other Center', action: '/cult/center/elsewhere/other-center/999' },
            { id: 151, name: 'Cult Test Center ', action: '/cult/center/indiranagar/cult-test-center/151' }
        ]);
    }
    if (u.pathname === '/api/cult/classes' && u.searchParams.get('center') === '151') return reply(200, centerSchedule());
    if (u.pathname === '/api/cult/classes') return reply(200, { title: 'Empty', days: [{ id: '2026-12-02' }], classByDateList: [{ id: '2026-12-02', classByTimeList: [] }] });
    if (opts.method === 'POST' && /\/api\/cult\/class\/\d+\/book$/.test(u.pathname)) {
        console.log(`MOCK POST ${u.pathname}`);
        if (scenario === 'booking-body-error') {
            return { ok: true, status: 200, text: async () => { throw new Error('Body interrupted'); } };
        }
        return reply(200, { ok: true });
    }
    return reply(404, { message: `mock: no route for ${opts.method} ${u.pathname}` });
};
