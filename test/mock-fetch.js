// Preloaded by test/run.sh: replaces fetch with canned cult.fit responses. No network.
const scenario = process.env.MOCK_SCENARIO || 'available';
let gets = 0;

const cls = (id, workoutName, state, seats, wl) => ({
    id, workoutId: 69, workoutName, state, availableSeats: seats,
    waitlistInfo: { waitlistedUserCount: wl || 0 }
});

function schedule() {
    const hrxState = { available: 'AVAILABLE', full: 'WAITLIST_AVAILABLE', booked: 'AVAILABLE' }[scenario] || 'AVAILABLE';
    const day = {
        classByTimeList: [
            { id: '07:00:00', centerWiseClasses: [
                { centerId: 999, centerName: 'Other Center', classes: [cls(1, 'HRX WORKOUT', 'AVAILABLE', 5)] },
                { centerId: 151, centerName: 'Cult Test Center', classes: [cls(2, 'BURN', 'AVAILABLE', 3)] }
            ] },
            { id: '08:00:00', centerWiseClasses: [
                { centerId: 151, centerName: 'Cult Test Center', classes: [
                    cls(3, 'HRX WORKOUT', hrxState, hrxState === 'AVAILABLE' ? 4 : 0, 7),
                    cls(4, 'Yoga', scenario === 'booked' ? 'BOOKED' : 'AVAILABLE', 2)
                ] }
            ] },
            { id: '18:00:00', centerWiseClasses: [
                { centerId: 151, centerName: 'Cult Test Center', classes: [cls(5, 'HRX WORKOUT', 'AVAILABLE', 6)] }
            ] },
            { id: '17:00:00', centerWiseClasses: [
                { centerId: 151, centerName: 'Cult Test Center', classes: [cls(6, 'HRX WORKOUT', 'AVAILABLE', 6)] }
            ] }
        ]
    };
    if (scenario === 'opening' && ++gets === 1) {
        // Before the window opens: the newest day is 12-01, and it has a bookable class we must NOT take.
        return { days: [{ id: '2026-12-01' }], classByDateMap: { '2026-12-01': day } };
    }
    return { days: [{ id: '2026-12-01' }, { id: '2026-12-02' }], classByDateMap: { '2026-12-01': { classByTimeList: [] }, '2026-12-02': day } };
}

const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

global.fetch = async (url, opts) => {
    const cookie = opts.headers.Cookie || '';
    if (scenario === 'expired' || !cookie.includes('at=TESTTOKEN')) return reply(401, { message: 'Login Required!' });
    if (opts.method === 'POST') {
        console.log(`MOCK POST ${new URL(url).pathname}`);
        return reply(200, { ok: true });
    }
    return reply(200, schedule());
};
