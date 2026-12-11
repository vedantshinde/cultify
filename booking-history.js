const { createHmac } = require('node:crypto');
const { readFileSync, renameSync, writeFileSync } = require('node:fs');

function openBookingHistory({ file, key, accountId, dryRun }) {
    if (!file) return null;
    if (!key || !accountId) {
        throw new Error('Booking history requires BOOKING_HISTORY_KEY and a verified Cult account.');
    }

    // GitHub caches in public repositories can be read from forked pull requests.
    // Keep only keyed fingerprints, without account IDs or booking dates.
    const fingerprint = date => createHmac('sha256', key)
        .update(JSON.stringify([accountId, date]))
        .digest('hex');

    let saved = '';
    try {
        saved = readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const entries = new Set(saved.split('\n').filter(Boolean));
    if ([...entries].some(entry => !/^[0-9a-f]{64}$/.test(entry))) {
        throw new Error('Booking history is malformed.');
    }

    return {
        has(date) {
            return entries.has(fingerprint(date));
        },
        remember(dates) {
            const before = entries.size;
            for (const date of dates) entries.add(fingerprint(date));
            if (dryRun || entries.size === before) return;
            const temporaryFile = `${file}.${process.pid}.tmp`;
            writeFileSync(temporaryFile, [...entries].join('\n') + '\n', { mode: 0o600 });
            renameSync(temporaryFile, file);
        }
    };
}

module.exports = { openBookingHistory };
