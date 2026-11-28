'use strict';

const { randomInt } = require('node:crypto');
const { connect } = require('mqtt');
const { parseStatus } = require('./status');

const pollInterval = 30_000;
const staleAfter = 95_000;
const propertyStaleAfter = 150_000;

class RobotMonitor {
    constructor(cloud, robot, update, warn, mqttConnect = connect) {
        this.cloud = cloud;
        this.prefix = `${robot.topic}/${robot.serial}`;
        this.serial = robot.serial;
        this.update = update;
        this.warn = warn;
        this.mqttConnect = mqttConnect;
        this.values = new Map();
        this.delay = 15_000;
    }

    read(key) {
        if (key === 'fault') {
            return this.read('stateFault') ?? this.read('propertyFault');
        }
        const reading = this.values.get(key);
        if (reading && Date.now() < reading.expires) {
            return reading.value;
        }
    }

    async start() {
        try {
            const { url, clientId, headers } = await this.cloud.broker(this.serial);
            if (this.stopped) {
                return;
            }
            const client = this.mqttConnect(url, {
                clientId, clean: true, protocolId: 'MQIsdp', protocolVersion: 3,
                keepalive: 10, connectTimeout: 10_000, reconnectPeriod: 0,
                wsOptions: { headers, followRedirects: false, handshakeTimeout: 10_000 },
            });
            this.client = client;
            client.on('error', () => this.disconnected(client));
            client.on('close', () => this.disconnected(client));
            client.on('message', (topic, payload, packet) => {
                if (client === this.client && !packet.retain) {
                    this.receive(topic, payload);
                }
            });
            client.once('connect', () => {
                client.subscribe([`${this.prefix}/status`, `${this.prefix}/status/jdm`], (error, granted) => {
                    if (client !== this.client) {
                        return;
                    }
                    const primary = granted?.find(subscription => subscription.topic === `${this.prefix}/status`);
                    if (error || !primary || primary.qos >= 128) {
                        this.disconnected(client);
                        return;
                    }
                    const jdm = granted.some(subscription => subscription.topic === `${this.prefix}/status/jdm` && subscription.qos < 128);
                    this.poll(client, jdm);
                    this.timer = setInterval(() => this.poll(client, jdm), pollInterval);
                });
            });
        } catch (error) {
            if (!this.stopped) {
                if (error.status === 401 || error.status === 403) {
                    this.warn('MyDyson ha rechazado la sesión. Vuelve a conectarla en los ajustes del plugin.');
                    this.delay = 300_000;
                } else if (this.delay === 15_000) {
                    const code = Number.isInteger(error.status) ? ` (HTTP ${error.status})` : '';
                    this.warn(`No se pudo conectar con el servicio de estado de Dyson${code}.`);
                }
                this.retry();
            }
        }
    }

    poll(client, jdm) {
        this.update();
        const command = `${this.prefix}/command`;
        const time = new Date().toISOString();
        client.publish(command, JSON.stringify({ msg: 'REQUEST-CURRENT-STATE', time }), { qos: 1 });
        if (jdm && Date.now() >= (this.nextPropertyPoll ?? 0)) {
            this.nextPropertyPoll = Date.now() + 120_000;
            this.pendingId = String(randomInt(1, 2 ** 32));
            client.publish(`${command}/jdm`, JSON.stringify({
                msgId: this.pendingId, method: 'prop.get', time, version: '1.0.1',
                params: { property: ['fault', 'quantity'] },
            }), { qos: 1 });
        }
    }

    receive(topic, payload) {
        const jdm = topic === `${this.prefix}/status/jdm`;
        if (!jdm && topic !== `${this.prefix}/status`) {
            return;
        }
        const patch = parseStatus(payload, jdm, this.pendingId);
        if (!patch || Object.keys(patch).length === 0) {
            return;
        }
        if (patch.offline) {
            this.values.clear();
        } else {
            this.delay = 15_000;
            for (const [key, value] of Object.entries(patch)) {
                this.values.set(key, { value, expires: Date.now() + (jdm ? propertyStaleAfter : staleAfter) });
            }
        }
        this.update();
    }

    disconnected(client) {
        if (client !== this.client) {
            return;
        }
        this.closeClient();
        this.values.clear();
        this.update();
        this.retry();
    }

    closeClient() {
        const client = this.client;
        this.client = undefined;
        clearInterval(this.timer);
        this.pendingId = undefined;
        this.nextPropertyPoll = undefined;
        client?.end(true);
    }

    retry() {
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.start(), this.delay);
        this.delay = Math.min(this.delay * 2, 300_000);
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.retryTimer);
        this.closeClient();
    }
}

module.exports = { RobotMonitor };
