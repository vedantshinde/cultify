'use strict';

require('dotenv').config({ quiet: true });
const { syncCalendar } = require('./calendar-sync');
const { readCultBookings } = require('./cult-bookings');
const { createGoogleCalendar } = require('./google-calendar');

class ConfigurationError extends Error {}

function required(name) {
    const value = process.env[name]?.trim();
    if (!value) throw new ConfigurationError(`Missing ${name}. See the calendar setup in README.md.`);
    return value;
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--dry-run')) {
        throw new ConfigurationError('Usage: bun sync-calendar.js [--dry-run]');
    }
    const dryRun = args[0] === '--dry-run';
    let calendar;
    let conflictCalendarIds = [];

    if (!dryRun) {
        if (process.env.CULT_CALENDAR_ENABLED !== 'true') {
            throw new ConfigurationError('Live sync requires CULT_CALENDAR_ENABLED=true. Use --dry-run to validate Cult data.');
        }
        const calendarId = required('GOOGLE_CALENDAR_ID');
        if (!/^[^\s@]+@group\.calendar\.google\.com$/i.test(calendarId)) {
            throw new ConfigurationError('Use a dedicated destination for GOOGLE_CALENDAR_ID.');
        }
        calendar = createGoogleCalendar({
            calendarId,
            clientId: required('GOOGLE_OAUTH_CLIENT_ID'),
            clientSecret: required('GOOGLE_OAUTH_CLIENT_SECRET'),
            refreshToken: required('GOOGLE_OAUTH_REFRESH_TOKEN'),
        });
        conflictCalendarIds = [...new Set((process.env.GOOGLE_CONFLICT_CALENDAR_IDS || '')
            .split(',').map(id => id.trim()).filter(id => id && id.toLowerCase() !== calendarId.toLowerCase()))];
    }

    const snapshot = await readCultBookings(require('./config'));
    const stats = await syncCalendar({ snapshot, calendar, conflictCalendarIds, dryRun });
    console.log(`Calendar ${dryRun ? 'dry run' : 'sync'}: ${JSON.stringify(stats)}`);
    if (!dryRun && (stats.missingDetails || stats.unresolved || stats.conflictCheckFailures)) process.exitCode = 1;
}

main().catch(error => {
    if (error instanceof ConfigurationError) console.error(error.message);
    else if (error.status === 401 || error.status === 403) {
        console.error('Calendar sync could not authenticate. Check Cult session and Google Calendar authorization.');
    } else {
        console.error('Calendar sync failed. Check the configured centre, connectivity and Google Calendar credentials.');
    }
    process.exitCode = 1;
});
