const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startDatePicker, advanceDatePicker } = require('../telegram-date-picker');

function button(view, label) {
    const match = view.keyboard.flat().find(item => item.text === label);
    assert.ok(match, `Expected to find ${label} in the keyboard`);
    assert.ok(Buffer.byteLength(match.callback_data) <= 64);
    return match.callback_data;
}

function press(view, label) {
    return advanceDatePicker(button(view, label));
}

test('blocks an inclusive range that crosses into a new year after confirmation', () => {
    const firstDate = startDatePicker('block', '2026-12-11');
    button(firstDate, 'December 2026');
    const lastDate = press(firstDate, '21');
    assert.match(lastDate.text, /2026-12-21/);
    assert.equal(lastDate.keyboard.flat().some(item => item.text === '20'), false);

    const january = press(lastDate, '›');
    button(january, 'January 2027');
    button(press(january, '‹'), 'December 2026');
    const confirmation = press(january, '1');
    assert.match(confirmation.text, /2026-12-21.*2027-01-01.*inclusive/);
    assert.deepEqual(press(confirmation, 'Confirm'), {
        action: 'block',
        range: { start: '2026-12-21', end: '2027-01-01' },
    });
});

test('unblocks a single leap day after confirmation', () => {
    const march = startDatePicker('unblock', '2028-03-01');
    const february = press(march, '‹');
    const lastDate = press(february, '29');
    const confirmation = press(lastDate, '29');
    assert.match(confirmation.text, /Unblock 2028-02-29/);
    assert.deepEqual(press(confirmation, 'Confirm'), {
        action: 'unblock',
        range: { start: '2028-02-29', end: '2028-02-29' },
    });
});

test('cancels pending changes and removes the keyboard', () => {
    const view = startDatePicker('block', '2026-12-11');
    const result = press(press(view, '21'), 'Cancel');
    assert.match(result.text, /cancelled/i);
    assert.deepEqual(result.keyboard, []);
});

test('ignores unrelated data and forged callbacks with invalid dates', () => {
    const view = startDatePicker('block', '2026-12-11');
    const end = press(view, '21');
    const confirm = button(press(end, '22'), 'Confirm');
    assert.equal(press(view, 'December 2026'), null);
    assert.equal(advanceDatePicker('/block 2026-12-11'), null);
    assert.equal(advanceDatePicker(confirm.replace('block', 'blocked')), null);
    assert.equal(advanceDatePicker(confirm.replace('2026-12-22', '2027-02-29')), null);
    assert.equal(advanceDatePicker(confirm.replace('2026-12-22', '2026-12-20')), null);
    assert.equal(advanceDatePicker(`${confirm}:extra`), null);
    assert.equal(advanceDatePicker(null), null);
});
