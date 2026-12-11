const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const {
    parseBlockedDateRanges,
    formatBlockedDateRanges,
    mergeBlockedDateRanges,
    subtractBlockedDateRanges,
} = require('../blocked-dates');

function loadConfig(blockedDates) {
    return spawnSync(process.execPath, [
        '-e', 'console.log(JSON.stringify(require("./config").blockedDateRanges ?? null))',
    ], {
        cwd: __dirname + '/..',
        encoding: 'utf8',
        env: {
            COOKIES: 'at=fixture',
            DOTENV_CONFIG_PATH: 'test/nonexistent.env',
            DOTENV_CONFIG_QUIET: 'true',
            ...(blockedDates === undefined ? {} : { BLOCKED_DATES: blockedDates }),
        },
    });
}

test('BLOCKED_DATES is optional', () => {
    for (const value of [undefined, '', '  ']) {
        const result = loadConfig(value);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), []);
    }
});

test('BLOCKED_DATES resolves dates and ranges to inclusive endpoints', () => {
    const result = loadConfig(' 2028-02-29, 2026-12-28 .. 2027-01-04 ');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
        { start: '2028-02-29', end: '2028-02-29' },
        { start: '2026-12-28', end: '2027-01-04' },
    ]);
});

for (const value of ['2026-02-29', '2026-04-31', '2026-12-03..2026-12-02', '2026-12-03..', '2026-12-03,']) {
    test(`BLOCKED_DATES rejects ${JSON.stringify(value)}`, () => {
        const result = loadConfig(value);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /BLOCKED_DATES/);
    });
}

test('the shared parser throws the validation error to its caller', () => {
    assert.throws(() => parseBlockedDateRanges('2026-12-01, 2026-02-29 '), {
        message: 'BLOCKED_DATES has invalid entry "2026-02-29". ' +
            'Use YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD, with the earlier date first.',
    });
});

test('formats singleton days and inclusive ranges as a comma-separated list', () => {
    assert.equal(formatBlockedDateRanges(parseBlockedDateRanges('2028-02-29, 2028-03-02 .. 2028-03-03')),
        '2028-02-29,2028-03-02..2028-03-03');
    assert.equal(formatBlockedDateRanges([]), '');
});

test('merges overlapping and adjacent ranges while retaining gaps', () => {
    const ranges = parseBlockedDateRanges('2028-01-01..2028-01-02,2027-12-30..2027-12-31,2027-12-31,2028-01-04');
    assert.deepEqual(mergeBlockedDateRanges(ranges), [
        { start: '2027-12-30', end: '2028-01-02' },
        { start: '2028-01-04', end: '2028-01-04' },
    ]);
    assert.deepEqual(ranges[1], { start: '2027-12-30', end: '2027-12-31' });
});

test('subtracts inclusive days at both ends and splits a range at leap day', () => {
    const ranges = parseBlockedDateRanges('2028-02-27..2028-03-04');
    const removals = parseBlockedDateRanges('2028-03-03..2028-03-05,2028-02-29,2028-02-26..2028-02-27');
    assert.deepEqual(subtractBlockedDateRanges(ranges, removals), [
        { start: '2028-02-28', end: '2028-02-28' },
        { start: '2028-03-01', end: '2028-03-02' },
    ]);
});

test('subtracts a removal spanning multiple ranges and handles the outermost dates', () => {
    const ranges = parseBlockedDateRanges('0001-01-01..0010-01-01,2026-12-30..2028-01-01,9999-12-31');
    const removals = parseBlockedDateRanges('0001-01-01..2026-12-31,9999-12-31');
    assert.deepEqual(subtractBlockedDateRanges(ranges, removals), [
        { start: '2027-01-01', end: '2028-01-01' },
    ]);
});
