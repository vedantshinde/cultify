const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');

const apiUrl = 'https://api.github.com';
const repository = 'owner/repo';
const token = 'test-workflow-token';
const key = '2a'.repeat(32);
const branch = 'cultify-date-settings';
const resource = `${apiUrl}/repos/${repository}/contents/.cultify/blocked-dates.enc`;
const dates = '2026-12-22,2026-12-24..2026-12-26';

function contentsApi() {
    const { dateState } = require('../github-date-state');
    let file = null;
    let latestWrite;

    async function fetch(url, { method, headers, body, signal }) {
        assert.equal(headers.Authorization, `Bearer ${token}`);
        assert.ok(signal instanceof AbortSignal);
        if (method === 'GET') {
            assert.equal(url, `${resource}?ref=${branch}`);
            return file ? Response.json(file) : new Response(null, { status: 404 });
        }
        assert.equal(method, 'PUT');
        assert.equal(url, resource);
        latestWrite = JSON.parse(body);
        assert.equal(latestWrite.branch, branch);
        if (latestWrite.sha !== file?.sha) return new Response(null, { status: 409 });

        const status = file ? 200 : 201;
        const content = Buffer.from(latestWrite.content, 'base64');
        file = {
            type: 'file',
            encoding: 'base64',
            sha: createHash('sha1').update(content).digest('hex'),
            content: content.toString('base64').match(/.{1,60}/g).join('\n'),
        };
        return Response.json({ content: file }, { status });
    }

    return {
        open: (options = {}) => dateState({ apiUrl, repository, token, key, fetch, ...options }),
        latestWrite: () => latestWrite,
        alterPayload(change) {
            const payload = JSON.parse(Buffer.from(file.content, 'base64'));
            file.content = Buffer.from(JSON.stringify(change(payload))).toString('base64');
        },
    };
}

test('creates encrypted settings and reads them using a fresh client', async () => {
    const api = contentsApi();
    const writer = api.open();
    assert.equal(await writer.read(), '');
    await writer.write(dates);

    const { content, message } = api.latestWrite();
    assert.doesNotMatch(Buffer.from(content, 'base64').toString('utf8'), /2026-12/);
    assert.doesNotMatch(message, /2026-12/);
    assert.equal(await api.open().read(), dates);
});

test('booking reads fail closed until the encrypted state has been initialized', async () => {
    await assert.rejects(contentsApi().open().read({ allowMissing: false }), /settings are missing/);
});

test('rewriting the same value produces fresh ciphertext', async () => {
    const api = contentsApi();
    const state = api.open();
    await state.read();
    await state.write(dates);
    const original = api.latestWrite().content;

    await state.read();
    await state.write(dates);
    const updated = api.latestWrite().content;

    assert.notEqual(updated, original);
    assert.equal(await api.open().read(), dates);
});

test('clearing the last date persists an empty value', async () => {
    const api = contentsApi();
    const state = api.open();
    await state.read();
    await state.write(dates);
    assert.equal(await state.read(), dates);
    await state.write('');
    assert.equal(await api.open().read(), '');
});

test('a stale read cannot overwrite a competing update', async () => {
    const api = contentsApi();
    const first = api.open();
    const second = api.open();
    await first.read();
    await first.write(dates);
    await first.read();
    await second.read();
    await first.write('2026-12-30');

    await assert.rejects(second.write('2026-12-31'), /HTTP 409/);
    assert.equal(await api.open().read(), '2026-12-30');
});

test('a failed read invalidates the previous snapshot', async () => {
    const api = contentsApi();
    const state = api.open();
    await state.read();
    await state.write(dates);
    await state.read();
    api.alterPayload(payload => ({ ...payload, version: 0 }));

    await assert.rejects(state.read(), /encrypted.*settings/i);
    await assert.rejects(state.write('2026-12-30'), /read/i);
});

test('rejects malformed keys before reading the repository', () => {
    const api = contentsApi();
    for (const invalid of [undefined, '2a'.repeat(31), '2a'.repeat(33), 'zz'.repeat(32)]) {
        assert.throws(() => api.open({ key: invalid }), /64 hexadecimal/i);
    }
});

test('rejects encrypted state when the configured key is different', async () => {
    const api = contentsApi();
    const state = api.open();
    await state.read();
    await state.write(dates);

    await assert.rejects(api.open({ key: '1c'.repeat(32) }).read(), /encrypted.*settings/i);
});

test('rejects a truncated GCM tag', async () => {
    const api = contentsApi();
    const state = api.open();
    await state.read();
    await state.write(dates);
    api.alterPayload(payload => ({
        ...payload,
        tag: Buffer.from(payload.tag, 'base64').subarray(0, 12).toString('base64'),
    }));

    await assert.rejects(api.open().read(), /encrypted.*settings/i);
});

test('a GitHub authentication failure is surfaced to the caller', async () => {
    const state = contentsApi().open({ fetch: async () => new Response(null, { status: 401 }) });
    await assert.rejects(state.read(), /HTTP 401/);
});
