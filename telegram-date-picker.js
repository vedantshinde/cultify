const actionLabels = { block: 'Block', unblock: 'Unblock' };
const weekdays = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const monthLabel = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const kolkataDate = new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata',
});

function calendarDate(value) {
    if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

function button(text, callbackData = 'date:noop') {
    return { text, callback_data: callbackData };
}

function shiftMonth(firstDay, offset) {
    const adjacent = new Date(firstDay);
    adjacent.setUTCMonth(adjacent.getUTCMonth() + offset);
    return adjacent.toISOString().slice(0, 7);
}

function calendar(action, firstDay, start) {
    const month = firstDay.toISOString().slice(0, 7);
    const prefix = `date:${action}`;
    const monthCallback = `${prefix}:month:`;
    const suffix = start ? `:${start}` : '';
    const earliestMonth = start ? start.slice(0, 7) : '0001-01';
    const keyboard = [
        [
            month > earliestMonth ? button('‹', monthCallback + shiftMonth(firstDay, -1) + suffix) : button('·'),
            button(monthLabel.format(firstDay)),
            month < '9999-12' ? button('›', monthCallback + shiftMonth(firstDay, 1) + suffix) : button('·'),
        ],
        weekdays.map(day => button(day)),
    ];

    const lastDay = new Date(firstDay);
    lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
    const offset = (firstDay.getUTCDay() + 6) % 7;
    const days = Array.from({ length: offset }, () => button('·'));
    for (let day = 1; day <= lastDay.getUTCDate(); day++) {
        const date = `${month}-${String(day).padStart(2, '0')}`;
        const callbackData = start ? `${prefix}:end:${start}:${date}` : `${prefix}:start:${date}`;
        days.push(start && date < start ? button('·') : button(String(day), callbackData));
    }
    while (days.length % 7) days.push(button('·'));
    for (let index = 0; index < days.length; index += 7) keyboard.push(days.slice(index, index + 7));
    keyboard.push([button('Cancel', 'date:cancel')]);

    const prompt = start
        ? `Start date: ${start}\nChoose the end date (inclusive).`
        : 'Choose the start date.';
    return { text: `${actionLabels[action]} dates\n${prompt}`, keyboard };
}

function startDatePicker(action, today = kolkataDate.format(new Date())) {
    if (!Object.hasOwn(actionLabels, action) || !calendarDate(today)) return null;
    return calendar(action, calendarDate(`${today.slice(0, 7)}-01`));
}

function advanceDatePicker(data) {
    if (typeof data !== 'string' || Buffer.byteLength(data) > 64) return null;
    if (data === 'date:cancel') return { text: 'Date selection cancelled.', keyboard: [] };

    const [namespace, action, step, first, last, ...extra] = data.split(':');
    if (namespace !== 'date' || !Object.hasOwn(actionLabels, action) || extra.length) return null;

    if (step === 'month') {
        const firstDay = calendarDate(`${first}-01`);
        if (!firstDay || (last !== undefined && (!calendarDate(last) || first < last.slice(0, 7)))) return null;
        return calendar(action, firstDay, last);
    }
    if (!calendarDate(first)) return null;
    if (step === 'start' && last === undefined) return calendar(action, calendarDate(`${first.slice(0, 7)}-01`), first);
    if (!calendarDate(last) || last < first) return null;
    if (step === 'confirm') return { action, range: { start: first, end: last } };
    if (step !== 'end') return null;

    const dates = first === last ? first : `dates from ${first} to ${last}, inclusive`;
    return {
        text: `${actionLabels[action]} ${dates}?`,
        keyboard: [[button('Confirm', `date:${action}:confirm:${first}:${last}`), button('Cancel', 'date:cancel')]],
    };
}

module.exports = { startDatePicker, advanceDatePicker };
