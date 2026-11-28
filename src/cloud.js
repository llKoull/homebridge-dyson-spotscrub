'use strict';

const { mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { version, name } = require('../package.json');
const origin = 'https://appapi.cp.dyson.com';
const segment = /^[A-Za-z0-9-]+$/;

class DysonCloud {
    constructor(token, fetcher = fetch) {
        this.token = token;
        this.fetcher = fetcher;
    }

    async request(path, body) {
        const headers = { Accept: 'application/json', 'User-Agent': `${name}/${version}` };
        if (this.token) {
            headers.Authorization = `Bearer ${this.token}`;
        }
        if (body) {
            headers['Content-Type'] = 'application/json';
        }
        const response = await this.fetcher(origin + path, {
            method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
            redirect: 'error', signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            const error = new Error(`MyDyson respondió con HTTP ${response.status}.`);
            error.status = response.status;
            throw error;
        }
        return response.json();
    }

    async startLogin(email) {
        await this.request('/v1/provisioningservice/application/ios/version');
        const status = await this.request('/v3/userregistration/email/userstatus', { email });
        if (status.accountStatus !== 'ACTIVE') {
            throw new Error('La cuenta de MyDyson no está activa.');
        }
        const { challengeId } = await this.request('/v3/userregistration/email/auth', { email });
        if (typeof challengeId !== 'string' || !challengeId) {
            throw new Error('MyDyson no devolvió una solicitud de inicio de sesión.');
        }
        return challengeId;
    }

    async finishLogin(email, password, otpCode, challengeId) {
        const { token } = await this.request('/v3/userregistration/email/verify', {
            challengeId, email, otpCode, password,
        });
        if (typeof token !== 'string' || !token || /\s/.test(token)) {
            throw new Error('MyDyson no devolvió una sesión válida.');
        }
        this.token = token;
        return token;
    }

    async robots() {
        const devices = await this.request('/v3/manifest');
        if (!Array.isArray(devices)) {
            throw new Error('MyDyson devolvió un listado de dispositivos desconocido.');
        }
        const robots = new Map();
        for (const device of devices) {
            const connected = device?.connectedConfiguration;
            const topic = connected?.mqtt?.mqttRootTopicLevel;
            const serial = device?.serialNumber;
            const identified = device?.model === 'RB05' || topic === 'RB05' ||
                /^804[AE]?$/i.test(device?.type ?? '') || /spot\s*\+\s*scrub.*ai/i.test(device?.productName ?? '');
            if (!identified || /nurovi|\buv\b/i.test(device.productName ?? '') ||
                ['B', 'F'].includes(String(device.variant).trim().toUpperCase()) ||
                typeof topic !== 'string' || !segment.test(topic) || typeof serial !== 'string' || !segment.test(serial)) {
                continue;
            }
            robots.set(serial, {
                serial, topic, name: (typeof device.name === 'string' && device.name.trim()) || 'Dyson Spot+Scrub Ai',
                firmware: connected.firmware?.version,
            });
        }
        return [...robots.values()];
    }

    async broker(serial) {
        const { Endpoint, IoTCredentials: credentials } = await this.request('/v2/authorize/iot-credentials', { Serial: serial });
        if (typeof Endpoint !== 'string' || !/^[a-z0-9-]+\.iot\.[a-z0-9-]+\.amazonaws\.com$/i.test(Endpoint) ||
            credentials?.TokenKey !== 'token' ||
            !['ClientId', 'TokenValue', 'TokenSignature', 'CustomAuthorizerName'].every(key =>
                typeof credentials[key] === 'string' && credentials[key] && !/[\r\n]/.test(credentials[key]))) {
            throw new Error('MyDyson devolvió credenciales de conexión inesperadas.');
        }
        return {
            url: `wss://${Endpoint}/mqtt`, clientId: credentials.ClientId,
            headers: {
                token: credentials.TokenValue,
                'X-Amz-CustomAuthorizer-Name': credentials.CustomAuthorizerName,
                'X-Amz-CustomAuthorizer-Signature': credentials.TokenSignature,
            },
        };
    }
}

const tokenFile = storage => resolve(storage, '.dyson-spotscrub-session.json');

async function loadToken(storage) {
    try {
        const { token } = JSON.parse(await readFile(tokenFile(storage), 'utf8'));
        if (typeof token === 'string' && token && !/\s/.test(token)) {
            return token;
        }
        throw new Error('La sesión guardada de MyDyson no es válida.');
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
}

async function saveToken(storage, token) {
    const directory = await mkdtemp(join(storage, '.dyson-spotscrub-'));
    try {
        const staged = join(directory, 'session.json');
        await writeFile(staged, JSON.stringify({ token }), { mode: 0o600 });
        await rename(staged, tokenFile(storage));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

module.exports = { DysonCloud, loadToken, saveToken };
