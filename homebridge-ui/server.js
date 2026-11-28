'use strict';

const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');
const { DysonCloud, loadToken, saveToken } = require('../src/cloud');

class UiServer extends HomebridgePluginUiServer {
    constructor() {
        super();
        this.onRequest('/session', () => this.handle(async () => ({
            connected: Boolean(await loadToken(this.homebridgeStoragePath)),
        })));
        this.onRequest('/start', body => this.handle(async () => {
            const email = typeof body?.email === 'string' ? body.email.trim() : '';
            if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                throw new RequestError('Introduce el correo de MyDyson.', { status: 400 });
            }
            const id = await new DysonCloud().startLogin(email);
            this.challenge = { id, email, created: Date.now() };
            return {};
        }));
        this.onRequest('/finish', body => this.handle(async () => {
            if (!this.challenge || Date.now() - this.challenge.created > 600_000) {
                throw new RequestError('Pide un código nuevo de MyDyson.', { status: 400 });
            }
            const { password, code } = body ?? {};
            if (typeof password !== 'string' || !password || password.length > 1024 ||
                typeof code !== 'string' || !/^\d{4,12}$/.test(code.trim())) {
                throw new RequestError('Introduce tu contraseña y el código del correo.', { status: 400 });
            }
            const { id, email } = this.challenge;
            const cloud = new DysonCloud();
            const token = await cloud.finishLogin(email, password, code.trim(), id);
            const robots = await cloud.robots();
            if (!robots.length) {
                throw new RequestError('La cuenta no contiene un Dyson Spot+Scrub Ai conectado.', { status: 404 });
            }
            await saveToken(this.homebridgeStoragePath, token);
            this.challenge = undefined;
            return { robots: robots.length };
        }));
        this.ready();
    }

    async handle(action) {
        if (this.busy) {
            throw new RequestError('Espera a que termine la solicitud anterior.', { status: 409 });
        }
        this.busy = true;
        try {
            return await action();
        } catch (error) {
            if (error instanceof RequestError) {
                throw error;
            }
            const status = error.status;
            const messages = {
                400: 'MyDyson rechazó los datos. Comprueba el código y la contraseña.',
                401: 'MyDyson rechazó la autorización. Comprueba el código y la contraseña.',
                403: 'MyDyson denegó la conexión desde este servidor.',
                429: 'MyDyson ha limitado los intentos. Espera antes de pedir otro código.',
            };
            throw new RequestError(messages[status] ?? 'No se pudo completar la conexión con MyDyson.', { status: status ?? 502 });
        } finally {
            this.busy = false;
        }
    }
}

new UiServer();
