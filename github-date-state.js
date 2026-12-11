const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');

const branch = 'cultify-date-settings';
const path = '.cultify/blocked-dates.enc';
const algorithm = 'aes-256-gcm';
const version = 1;
const ivLength = 12;
const authTagLength = 16;

function encrypt(value, key) {
    const iv = randomBytes(ivLength);
    const cipher = createCipheriv(algorithm, key, iv, { authTagLength });
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.from(JSON.stringify({
        version,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
    })).toString('base64');
}

function decodeBase64(value) {
    if (typeof value !== 'string') throw new Error('Expected a base64 string.');
    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64') !== value) throw new Error('Invalid base64 string.');
    return decoded;
}

function decrypt(content, key) {
    const payload = JSON.parse(decodeBase64(content.replace(/\r?\n/g, '')).toString('utf8'));
    if (payload?.version !== version) throw new Error('Unsupported encrypted date settings version.');

    const iv = decodeBase64(payload.iv);
    if (iv.length !== ivLength) throw new Error('Invalid IV length.');
    const decipher = createDecipheriv(algorithm, key, iv, { authTagLength });
    decipher.setAuthTag(decodeBase64(payload.tag));
    return Buffer.concat([
        decipher.update(decodeBase64(payload.ciphertext)),
        decipher.final(),
    ]).toString('utf8');
}

function dateState({ apiUrl, repository, token, key, fetch = globalThis.fetch }) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key)) {
        throw new Error('The date settings encryption key must contain 64 hexadecimal characters.');
    }
    if (typeof token !== 'string' || !token.trim()) {
        throw new Error('A GitHub token is required to access date settings.');
    }

    const encryptionKey = Buffer.from(key, 'hex');
    const resource = `${apiUrl.replace(/\/$/, '')}/repos/${repository}/contents/${path}`;
    let sha;

    function request(url, method, body) {
        return fetch(url, {
            method,
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(10000),
        });
    }

    return {
        async read({ allowMissing = true } = {}) {
            sha = undefined;
            const response = await request(`${resource}?ref=${branch}`, 'GET');
            if (response.status === 404) {
                if (!allowMissing) throw new Error('Encrypted date settings are missing. Initialize them before booking.');
                sha = null;
                return '';
            }
            if (!response.ok) throw new Error(`GitHub could not read date settings (HTTP ${response.status}).`);

            try {
                const file = await response.json();
                if (file.type !== 'file' || file.encoding !== 'base64' || typeof file.sha !== 'string' || !file.sha) {
                    throw new Error('Invalid GitHub file response.');
                }
                const value = decrypt(file.content, encryptionKey);
                sha = file.sha;
                return value;
            } catch {
                throw new Error('Could not read encrypted date settings. Check the encryption key and state file.');
            }
        },
        async write(value) {
            if (sha === undefined) throw new Error('Read the date settings before writing them.');
            const previousSha = sha;
            sha = undefined;

            const response = await request(resource, 'PUT', {
                message: 'Update date settings',
                content: encrypt(value, encryptionKey),
                branch,
                sha: previousSha ?? undefined,
            });
            if (!response.ok) throw new Error(`GitHub could not write date settings (HTTP ${response.status}).`);
        },
    };
}

module.exports = { dateState };
