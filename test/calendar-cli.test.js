const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

if (process.env.CULTIFY_CALENDAR_CLI_FIXTURE === 'true') {
    globalThis.fetch = async (input, init) => {
        const url = new URL(input);
        let body;
        if (url.hostname === 'www.cult.fit' && url.pathname === '/api/user/status' && init?.method === 'POST') {
            body = { user: { userId: 42, isNotLoggedIn: false } };
        } else if (url.hostname === 'www.cult.fit' && url.pathname === '/api/cult/classes' && (!init?.method || init.method === 'GET')) {
            body = {
                title: 'Fixture centre', days: [{ id: '2099-12-04' }],
                classByDateList: [{ id: '2099-12-04', classByTimeList: [{
                    id: '20:00:00', classes: [{ id: '193', state: 'BOOKED',
                        workoutName: 'Fixture workout', endTime: '20:50:00', centerID: 151 }]
                }] }]
            };
        } else if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token' && init?.method === 'POST') {
            body = { access_token: 'fixture', expires_in: 3600 };
        } else if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/freeBusy')) {
            return Response.json({}, { status: 403 });
        } else if (url.hostname === 'www.googleapis.com' && /\/events\/cult[a-f0-9]+$/.test(url.pathname) && init?.method === 'GET') {
            return Response.json({}, { status: 404 });
        } else if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/events') && init?.method === 'POST') {
            body = JSON.parse(init.body);
            assert.equal(body.visibility, 'private');
        } else {
            throw new Error('Unexpected fixture request');
        }
        return Response.json(body);
    };
} else {
    const cli = path.join(__dirname, '..', 'sync-calendar.js');

    function run(args, overrides = {}, cwd = path.dirname(cli)) {
        return spawnSync(process.execPath, ['--require', __filename, cli, ...args], {
            encoding: 'utf8', cwd,
            env: {
                PATH: process.env.PATH,
                CURL_COMMAND: "curl 'https://www.cult.fit' -b 'at=fixture'",
                PREFERRED_CENTER: '151',
                DOTENV_CONFIG_QUIET: 'true',
                CULTIFY_CALENDAR_CLI_FIXTURE: 'true',
                ...overrides,
            },
        });
    }

    test('a dry run verifies bookings without Google credentials and reports counts only', () => {
        const result = run(['--dry-run']);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /bookings[" ]*:\s*1/);
        assert.doesNotMatch(result.stdout, /Fixture workout|Fixture centre|at=fixture/);
    });

    test('live sync is explicitly enabled and requires Google configuration', () => {
        const disabled = run([]);
        assert.equal(disabled.status, 1);
        assert.match(disabled.stderr, /CULT_CALENDAR_ENABLED/);
        const unconfigured = run([], { CULT_CALENDAR_ENABLED: 'true' });
        assert.equal(unconfigured.status, 1);
        assert.match(unconfigured.stderr, /GOOGLE_CALENDAR_ID/);
    });

    test('Node loads local settings before checking the live opt-in', () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cultify-cli-test-'));
        try {
            fs.writeFileSync(path.join(cwd, '.env'), 'CULT_CALENDAR_ENABLED=true\n');
            const result = run([], {}, cwd);
            assert.equal(result.status, 1);
            assert.match(result.stderr, /Missing GOOGLE_CALENDAR_ID/);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    test('rejects the primary calendar even when supplied as an email address', () => {
        const result = run([], { CULT_CALENDAR_ENABLED: 'true', GOOGLE_CALENDAR_ID: 'personal@example.com' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /dedicated destination/);
    });

    test('reports failed conflict checks after saving the verified booking', () => {
        const result = run([], {
            CULT_CALENDAR_ENABLED: 'true', GOOGLE_CALENDAR_ID: 'fixture@group.calendar.google.com',
            GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
            GOOGLE_OAUTH_REFRESH_TOKEN: 'fixture', GOOGLE_CONFLICT_CALENDAR_IDS: 'primary',
        });
        assert.equal(result.status, 1);
        assert.match(result.stdout, /"created":1/);
        assert.match(result.stdout, /"conflictCheckFailures":1/);
    });
}
