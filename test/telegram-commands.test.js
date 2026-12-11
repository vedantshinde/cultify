const assert = require('node:assert/strict');
const test = require('node:test');
const { processCommands, telegramClient } = require('../telegram-commands');

function update(id, text, { user = 42, chat = 42, type = 'private' } = {}) {
    return { update_id: id, message: { text, from: { id: user }, chat: { id: chat, type } } };
}

function fixture(updates, initial = '') {
    let value = initial;
    const offsets = [];
    const replies = [];
    const writes = [];
    return {
        offsets, replies, writes,
        run: () => processCommands({
            chatId: '42',
            telegram: {
                async getUpdate(offset) {
                    offsets.push(offset);
                    return updates.find(item => item.update_id >= (offset ?? 0));
                },
                async reply(text) { replies.push(text); }
            },
            variables: {
                async read() { return value; },
                async write(next) {
                    writes.push(next);
                    value = next;
                }
            }
        })
    };
}

test('adds multiple ranges, unblocks an interval in the middle and lists the result', async () => {
    const bot = fixture([
        update(1, '/block 2026-12-21..2027-01-01, 2027-01-10..2027-01-12'),
        update(2, '/unblock 2026-12-25..2026-12-26'),
        update(3, '/blocked')
    ]);
    await bot.run();
    assert.deepEqual(bot.writes, [
        '2026-12-21..2027-01-01,2027-01-10..2027-01-12',
        '2026-12-21..2026-12-24,2026-12-27..2027-01-01,2027-01-10..2027-01-12'
    ]);
    assert.match(bot.replies.at(-1), /2026-12-21\.\.2026-12-24\n2026-12-27\.\.2027-01-01\n2027-01-10\.\.2027-01-12/);
    assert.deepEqual(bot.offsets, [undefined, 2, 3, 4]);
});

test('accepts only commands from the configured user in their private chat', async () => {
    const bot = fixture([
        update(1, '/block 2026-12-21', { user: 17 }),
        update(2, '/block 2026-12-22', { chat: 17 }),
        update(3, '/block 2026-12-23', { type: 'group' }),
        update(4, 'hi'),
        update(5, '/blocked')
    ]);
    await bot.run();
    assert.deepEqual(bot.writes, []);
    assert.deepEqual(bot.replies, ['No dates are blocked.']);
});

test('a bare block command opens a date picker without changing GitHub', async () => {
    const replies = [];
    await processCommands({
        chatId: '42',
        telegram: {
            async getUpdate(offset) { return offset ? undefined : update(1, '/block'); },
            async reply(text, keyboard) { replies.push({ text, keyboard }); }
        },
        variables: { async read() { assert.fail('picker did not confirm dates'); } }
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /start/i);
    assert.ok(replies[0].keyboard.flat().some(button => button.callback_data));
});

test('a picker saves the cross-year range only after its owner confirms', async () => {
    const confirm = 'date:block:confirm:2026-12-21:2027-01-01';
    function callback(id, data, sender = 42) {
        return {
            update_id: id,
            callback_query: {
                id: String(id), data, from: { id: sender },
                message: { message_id: 17, chat: { id: 42, type: 'private' } }
            }
        };
    }
    const updates = [
        callback(1, confirm, 19),
        callback(2, 'date:block:end:2026-12-21:2027-01-01'),
        callback(3, confirm)
    ];
    const events = [];
    await processCommands({
        chatId: '42',
        telegram: {
            async getUpdate(offset = 1) { return updates.find(item => item.update_id >= offset); },
            async answerPicker(id) { events.push(id); },
            async editPicker(id, text, keyboard) {
                assert.equal(id, 17);
                events.push(keyboard.length ? 'show confirmation' : 'close picker');
            },
            async reply() { events.push('reply'); }
        },
        variables: {
            async read() { return ''; },
            async write(value) { events.push(value); }
        }
    });
    assert.deepEqual(events, ['2', 'show confirmation', '3', '2026-12-21..2027-01-01', 'close picker', 'reply']);
});

test('rejects invalid dates and makes duplicate or missing changes idempotent', async () => {
    const bot = fixture([
        update(1, '/block 2026-02-29'),
        update(2, '/block 2026-12-21'),
        update(3, '/unblock 2026-12-22'),
        update(4, '/unblock 2026-12-21')
    ], '2026-12-21');
    await bot.run();
    assert.deepEqual(bot.writes, ['']);
    assert.match(bot.replies[0], /YYYY-MM-DD/);
    assert.equal(bot.replies.at(-1), 'No dates are blocked.');
});

test('does not acknowledge an update if the GitHub write fails', async () => {
    const offsets = [];
    await assert.rejects(processCommands({
        chatId: '42',
        telegram: {
            async getUpdate(offset) {
                offsets.push(offset);
                return update(1, '/block 2026-12-21');
            },
            async reply() { assert.fail('success reply after a failed write'); }
        },
        variables: {
            async read() { return ''; },
            async write() { throw new Error('GitHub write failed'); }
        }
    }), /GitHub write failed/);
    assert.deepEqual(offsets, [undefined]);
});

test('polls Telegram, saves the split range, replies and acknowledges the update', async () => {
    const requests = [];
    const fetch = async (url, options) => {
        const request = { url, method: options.method, body: options.body && JSON.parse(options.body) };
        requests.push(request);
        if (url.endsWith('/getUpdates')) {
            const result = request.body.offset ? [] : [update(99, '/unblock 2026-12-25..2026-12-26')];
            return Response.json({ ok: true, result });
        }
        if (url.endsWith('/sendMessage')) return Response.json({ ok: true, result: {} });
        assert.fail('unexpected API request');
    };
    await processCommands({
        chatId: '42',
        telegram: telegramClient('fake', '42', fetch),
        variables: {
            async read() { return '2026-12-21..2027-01-01'; },
            async write(value) { requests.push({ url: 'state', method: 'WRITE', body: { value } }); }
        }
    });
    assert.deepEqual(requests.map(({ url, method }) => [url.split('/').at(-1), method]), [
        ['getUpdates', 'POST'], ['state', 'WRITE'],
        ['sendMessage', 'POST'], ['getUpdates', 'POST']
    ]);
    assert.equal(requests[1].body.value, '2026-12-21..2026-12-24,2026-12-27..2027-01-01');
    assert.equal(requests[2].body.chat_id, '42');
    assert.match(requests[2].body.text, /2026-12-27\.\.2027-01-01/);
    assert.equal(requests[3].body.offset, 100);
});
