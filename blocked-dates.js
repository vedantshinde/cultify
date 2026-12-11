function validCalendarDate(date) {
    if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const utc = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(utc.getTime()) && utc.toISOString().slice(0, 10) === date;
}

function parseBlockedDateRanges(value) {
    if (!value || !value.trim()) return [];

    return value.split(',').map(entry => {
        const endpoints = entry.split('..').map(date => date.trim());
        const [start, end = start] = endpoints;
        if (endpoints.length > 2 || !validCalendarDate(start) || !validCalendarDate(end) || start > end) {
            throw new Error(`BLOCKED_DATES has invalid entry ${JSON.stringify(entry.trim())}. ` +
                'Use YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD, with the earlier date first.');
        }
        return { start, end };
    });
}

function formatBlockedDateRanges(ranges) {
    return ranges.map(({ start, end }) => start === end ? start : `${start}..${end}`).join(',');
}

function shiftCalendarDate(date, days) {
    const utc = new Date(`${date}T00:00:00Z`);
    utc.setUTCDate(utc.getUTCDate() + days);
    return utc.toISOString().slice(0, 10);
}

function mergeBlockedDateRanges(ranges) {
    const sorted = [...ranges].sort((first, second) => first.start.localeCompare(second.start));
    const merged = [];
    for (const { start, end } of sorted) {
        const previous = merged.at(-1);
        if (!previous || (start > previous.end && start !== shiftCalendarDate(previous.end, 1))) {
            merged.push({ start, end });
        } else if (end > previous.end) {
            previous.end = end;
        }
    }
    return merged;
}

function subtractBlockedDateRanges(ranges, removals) {
    const exclusions = mergeBlockedDateRanges(removals);
    const remaining = [];
    let nextExclusion = 0;

    for (const range of mergeBlockedDateRanges(ranges)) {
        let { start } = range;
        while (nextExclusion < exclusions.length) {
            const exclusion = exclusions[nextExclusion];
            if (exclusion.start > range.end) break;
            if (exclusion.end < start) {
                nextExclusion++;
                continue;
            }
            if (exclusion.start > start) {
                remaining.push({ start, end: shiftCalendarDate(exclusion.start, -1) });
            }
            if (exclusion.end >= range.end) {
                // This exclusion can extend into the next range.
                start = null;
                break;
            }
            start = shiftCalendarDate(exclusion.end, 1);
            nextExclusion++;
        }
        if (start !== null) remaining.push({ start, end: range.end });
    }
    return remaining;
}

module.exports = {
    parseBlockedDateRanges,
    formatBlockedDateRanges,
    mergeBlockedDateRanges,
    subtractBlockedDateRanges,
};
