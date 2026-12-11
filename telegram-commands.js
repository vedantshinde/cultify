const {
    parseBlockedDateRanges,
    formatBlockedDateRanges,
    mergeBlockedDateRanges,
    subtractBlockedDateRanges
} = require('./blocked-dates');
const { dateState } = require('./github-date-state');
const { startDatePicker, advanceDatePicker } = require('./telegram-date-picker');

const dateSyntax = 'Use YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD. Separate multiple entries with commas.';

async function replyWithRanges(telegram, ranges) {
    if (!ranges.length) {
        await telegram.reply('No dates are blocked.');
        return;
    }
    let message = 'Blocked class dates (inclusive):';
    for (const range of formatBlockedDateRanges(ranges).split(',')) {
        if (message.length + range.length + 1 > 4096) {
            await telegram.reply(message);
            message = 'Blocked class dates (continued):';
        }
        message += '\n' + range;
    }
    await telegram.reply(message);
}

async function handleCommand(text, telegram, variables) {
    const match = /^\/(block|unblock|blocked)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return;
    const [, command, input = ''] = match;
    if ((command === 'block' || command === 'unblock') && !input) {
        const picker = startDatePicker(command);
        await telegram.reply(picker.text, picker.keyboard);
        return true;
    }

    let requested;
    if (command !== 'blocked') {
        try {
            requested = parseBlockedDateRanges(input);
        } catch {
            await telegram.reply(dateSyntax);
            return;
        }
        if (!requested.length) {
            await telegram.reply(dateSyntax);
            return;
        }
    } else if (input) {
        await telegram.reply('Use /blocked to list blocked dates.');
        return;
    }

    await replyWithRanges(telegram, await applyCommand(command, requested, variables));
}

async function applyCommand(command, requested, variables) {
    const current = mergeBlockedDateRanges(parseBlockedDateRanges(await variables.read()));
    if (command === 'blocked') {
        return current;
    }

    const next = command === 'block'
        ? mergeBlockedDateRanges([...current, ...requested])
        : subtractBlockedDateRanges(current, requested);
    const value = formatBlockedDateRanges(next);
    if (value !== formatBlockedDateRanges(current)) await variables.write(value);
    return next;
}

function isPrivateOwner(chat, sender, chatId) {
    return chat?.type === 'private' && String(chat.id) === chatId && String(sender?.id) === chatId;
}

async function handlePicker(callback, telegram, variables) {
    await telegram.answerPicker(callback.id);
    const next = advanceDatePicker(callback.data);
    if (!next) return false;
    const messageId = callback.message.message_id;
    if (!next.action) {
        await telegram.editPicker(messageId, next.text, next.keyboard);
        return next.keyboard.length > 0;
    }
    const ranges = await applyCommand(next.action, [next.range], variables);
    const { start, end } = next.range;
    const label = next.action === 'block' ? 'Blocked' : 'Unblocked';
    await telegram.editPicker(messageId, `${label} ${start} through ${end}.`, []);
    await replyWithRanges(telegram, ranges);
    return false;
}

async function processCommands({ chatId, telegram, variables, openBlockPicker = false }) {
    if (openBlockPicker) {
        const picker = startDatePicker('block');
        await telegram.reply(picker.text, picker.keyboard);
        console.log('Telegram accepted the block-date picker.');
    }
    let update = await telegram.getUpdate(undefined, openBlockPicker ? 25 : 0);
    // Advancing the offset acknowledges only the completed update. A failed
    // write leaves the command queued, and repeating an add or removal is safe.
    for (let count = 0; update && count < 25; count++) {
        if (!Number.isSafeInteger(update.update_id)) throw new Error('Telegram returned an invalid update ID.');
        const message = update.message;
        const callback = update.callback_query;
        let interactive = false;
        if (isPrivateOwner(message?.chat, message?.from, chatId) && typeof message.text === 'string') {
            interactive = await handleCommand(message.text, telegram, variables);
        } else if (isPrivateOwner(callback?.message?.chat, callback?.from, chatId) &&
            typeof callback.data === 'string' && typeof callback.id === 'string' &&
            Number.isSafeInteger(callback.message.message_id)) {
            interactive = await handlePicker(callback, telegram, variables);
        }
        update = await telegram.getUpdate(update.update_id + 1, interactive ? 25 : 0);
    }
}

function telegramClient(token, chatId, fetch = globalThis.fetch) {
    async function call(method, body, { timeout = 10000, harmlessDescription } = {}) {
        const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeout)
        });
        const result = await response.json();
        if (!response.ok || !result.ok) {
            if (response.status === 400 && harmlessDescription?.test(result.description)) return;
            throw new Error(`Telegram ${method} failed (HTTP ${response.status}).`);
        }
        return result.result;
    }
    return {
        async getUpdate(offset, timeout = 0) {
            const updates = await call('getUpdates', {
                offset, limit: 1, timeout, allowed_updates: ['message', 'callback_query']
            }, { timeout: (timeout + 10) * 1000 });
            if (!Array.isArray(updates)) throw new Error('Telegram returned invalid updates.');
            return updates[0];
        },
        reply: (text, keyboard) => call('sendMessage', {
            chat_id: chatId, text, reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined
        }),
        answerPicker: id => call('answerCallbackQuery', { callback_query_id: id }, {
            harmlessDescription: /query is too old|query ID is invalid/i
        }),
        editPicker: (messageId, text, keyboard) => call('editMessageText', {
            chat_id: chatId, message_id: messageId, text, reply_markup: { inline_keyboard: keyboard }
        }, { harmlessDescription: /message is not modified|message to edit not found/i })
    };
}

async function main() {
    const {
        TELEGRAM_BOT_TOKEN: botToken,
        TELEGRAM_CHAT_ID: chatId,
        GITHUB_TOKEN: token,
        CULTIFY_DATE_STATE_KEY: key,
        CULTIFY_PENDING_BLOCK: pendingBlock,
        APPLY_PENDING_BLOCK: applyPendingBlock,
        OPEN_BLOCK_PICKER: openBlockPicker,
        GITHUB_REPOSITORY: repository,
        GITHUB_API_URL: apiUrl = 'https://api.github.com'
    } = process.env;
    if (!botToken || !/^\d+$/.test(chatId || '') || !token || !repository || !key) {
        throw new Error('Set TELEGRAM_BOT_TOKEN, the private TELEGRAM_CHAT_ID, GITHUB_TOKEN, and CULTIFY_DATE_STATE_KEY.');
    }
    const telegram = telegramClient(botToken, chatId);
    const variables = dateState({ apiUrl, repository, token, key });
    if (applyPendingBlock === 'true') {
        const ranges = parseBlockedDateRanges(pendingBlock);
        if (!ranges.length) throw new Error('CULTIFY_PENDING_BLOCK contains no dates.');
        await replyWithRanges(telegram, await applyCommand('block', ranges, variables));
        console.log('Saved the pending date block and sent its Telegram confirmation.');
    }
    await processCommands({
        chatId, telegram, variables,
        openBlockPicker: openBlockPicker === 'true'
    });
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { processCommands, telegramClient };
