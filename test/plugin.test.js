'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { mkdtemp, rm, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { encode } = require('cbor2');
const { name: packageName } = require('../package.json');
const { DysonCloud, loadToken, saveToken } = require('../src/cloud');
const { RobotMonitor } = require('../src/monitor');
const { parseStatus } = require('../src/status');
const pack = object => Buffer.from(JSON.stringify(object));
const robot = { name: 'Dyson de prueba', serial: 'RB05-TEST', topic: 'RB05' };
const device = { ...robot, serialNumber: robot.serial, model: 'RB05', variant: 'A',
    connectedConfiguration: { mqtt: { mqttRootTopicLevel: 'RB05' } } };

async function storage(t) {
    const folder = await mkdtemp(join(tmpdir(), 'dyson-spotscrub-test-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    return folder;
}

test('uses the MyDyson OTP flow and only attaches the desired model', async t => {
    const folder = await storage(t);
    const responses = [
        '5.0', { accountStatus: 'ACTIVE' }, { challengeId: 'fixture' }, { token: 'fixture-token' },
        [device, { ...device, variant: 'B', serialNumber: 'OTHER' }, { ...device, model: 'TP09',
            connectedConfiguration: { mqtt: { mqttRootTopicLevel: '520' } } }],
        { Endpoint: 'test-ats.iot.eu-west-1.amazonaws.com', IoTCredentials: {
            ClientId: 'client', TokenKey: 'token', TokenValue: 'fixture-iot',
            TokenSignature: 'fixture-signature', CustomAuthorizerName: 'authorizer',
        } },
    ];
    const calls = [];
    const cloud = new DysonCloud(undefined, async (url, options) => {
        calls.push({ path: new URL(url).pathname, method: options.method, auth: options.headers.Authorization,
            redirect: options.redirect, body: options.body && JSON.parse(options.body) });
        return Response.json(responses.shift());
    });
    const challenge = await cloud.startLogin('user@example.invalid');
    const token = await cloud.finishLogin('user@example.invalid', 'fixture-password', '123456', challenge);
    assert.deepEqual((await cloud.robots()).map(({ serial }) => serial), [robot.serial]);
    const broker = await cloud.broker(robot.serial);
    assert.equal(broker.url, 'wss://test-ats.iot.eu-west-1.amazonaws.com/mqtt');
    assert.equal(broker.headers.token, 'fixture-iot');
    assert.deepEqual(calls.slice(0, 4).map(c => c.path), ['/v1/provisioningservice/application/ios/version',
        '/v3/userregistration/email/userstatus', '/v3/userregistration/email/auth', '/v3/userregistration/email/verify']);
    assert.equal(calls[3].body.challengeId, 'fixture');
    assert.equal(calls[3].body.otpCode, '123456');
    assert.equal(calls[0].auth, undefined);
    assert.equal(calls[4].auth, 'Bearer fixture-token');
    assert.deepEqual(calls[5].body, { Serial: robot.serial });
    assert(calls.every(c => c.redirect === 'error'));
    assert.equal(await loadToken(folder), undefined);
    await saveToken(folder, token);
    assert.equal(await loadToken(folder), token);
    assert.equal((await stat(join(folder, '.dyson-spotscrub-session.json'))).mode & 0o777, 0o600);
});

test('rejects a broker outside AWS IoT', async () => {
    const cloud = new DysonCloud('fixture', async () => Response.json({ Endpoint: 'elsewhere.invalid' }));
    await assert.rejects(cloud.broker(robot.serial), /inesperadas/);
});

test('decodes RB05 snapshots, CBOR, JDM and fault transitions', () => {
    const cleaning = { msg: 'CURRENT-STATE', state: 'FULL_CLEAN_RUNNING', batteryChargeLevel: 63,
        activeFaults: [{ nextActionRequired: 'LOG_ONLY' }] };
    const expected = { state: 'FULL_CLEAN_RUNNING', cleaning: true, docked: false, charging: false, battery: 63, stateFault: false };
    assert.deepEqual(parseStatus(pack(cleaning)), expected);
    assert.deepEqual(parseStatus(pack({ bin: Buffer.from(encode(cleaning)).toString('base64') })), expected);
    assert.deepEqual(parseStatus(pack({ msg: 'CURRENT-STATE', state: 'INACTIVE_CHARGED' })),
        { state: 'INACTIVE_CHARGED', cleaning: false, docked: true, charging: false, stateFault: false });
    assert.deepEqual(parseStatus(pack({ msg: 'STATE-CHANGE', newstate: 'FULL_CLEAN_CHARGING',
        newActiveFaults: [{ nextActionRequired: 'USER_CONTINUE' }] })),
        { state: 'FULL_CLEAN_CHARGING', cleaning: false, docked: true, charging: true, stateFault: true });
    assert.deepEqual(parseStatus(pack({ msg: 'CURRENT-STATE', state: 'FAULT_ON_DOCK', activeFaults: [] })).stateFault, true);
    assert.deepEqual(parseStatus(pack({ msg: 'CURRENT-STATE', state: 'NEW_STATE' })),
        { state: undefined, cleaning: undefined, docked: undefined, charging: undefined });
    assert.deepEqual(parseStatus(pack({ msgId: '17', data: { quantity: 42 } }), true, '17'), { battery: 42 });
    assert.equal(parseStatus(pack({ msgId: '17', data: { quantity: 42 } }), true, '18'), undefined);
    assert.deepEqual(parseStatus(pack({ msg: 'GONE-AWAY' })), { offline: true });
    assert.deepEqual(parseStatus(pack({ msg: 'CURRENT-STATE', globalPosition: [], batteryChargeLevel: -1 })), {});
    assert.equal(parseStatus(Buffer.from('{malformed')), undefined);
});

test('requests status only, discards retained readings and recovers using new broker credentials', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const brokers = [];
    const requests = [];
    const monitor = new RobotMonitor({ broker: async () => ({ url: 'wss://fixture', clientId: 'fixture' }) },
        robot, () => {}, () => {}, () => {
            const client = new EventEmitter();
            client.subscribe = (topics, done) => done(null, topics.map(topic => ({ topic, qos: 0 })));
            client.publish = (topic, payload) => requests.push({ topic, ...JSON.parse(payload) });
            client.end = () => client.emit('close');
            brokers.push(client);
            return client;
        });
    t.after(() => monitor.stop());
    await monitor.start();
    brokers[0].emit('connect');
    assert.equal(requests[0].msg, 'REQUEST-CURRENT-STATE');
    assert.equal(requests[1].method, 'prop.get');
    assert.equal(requests[0].topic, 'RB05/RB05-TEST/command');
    const snapshot = pack({ msg: 'CURRENT-STATE', state: 'FULL_CLEAN_RUNNING', batteryChargeLevel: 45 });
    brokers[0].emit('message', 'RB05/RB05-TEST/status', snapshot, { retain: true });
    assert.equal(monitor.read('battery'), undefined);
    brokers[0].emit('message', 'RB05/RB05-TEST/status', snapshot, {});
    assert.equal(monitor.read('cleaning'), true);
    assert.equal(monitor.read('battery'), 45);
    t.mock.timers.tick(95_001);
    assert.equal(monitor.read('battery'), undefined);
    brokers[0].emit('error', new Error('connection lost'));
    t.mock.timers.tick(15_001);
    await Promise.resolve();
    assert.equal(brokers.length, 2);
    brokers[1].emit('connect');
    brokers[1].emit('message', 'RB05/RB05-TEST/status', pack({ msg: 'CURRENT-STATE', state: 'INACTIVE_CHARGING' }), {});
    assert.equal(monitor.read('docked'), true);
    assert.equal(monitor.read('charging'), true);
    brokers[1].emit('message', 'RB05/RB05-TEST/status', pack({ msg: 'GOODBYE' }), {});
    assert.equal(monitor.read('docked'), undefined);
});

test('Homebridge 2.5 registers the accessory and serves read-only HAP characteristics', async t => {
    const folder = await storage(t);
    await saveToken(folder, 'fixture-token');
    const modulePath = join(dirname(require.resolve('homebridge')), 'api.js');
    const { HomebridgeAPI } = await import(pathToFileURL(modulePath));
    const api = new HomebridgeAPI();
    t.mock.method(api.user, 'storagePath', () => folder);
    t.mock.method(global, 'fetch', async () => Response.json([device]));
    t.mock.method(RobotMonitor.prototype, 'start', async () => {});
    const quiet = { info() {}, warn() {} };
    let platform;
    api.on('registerPlatform', (name, Platform, pluginIdentifier) => {
        assert.equal(name, 'DysonSpotScrub');
        assert.equal(pluginIdentifier, packageName);
        platform = new Platform(quiet, {}, api);
    });
    t.after(() => api.signalShutdown());
    require('..')(api);
    const registered = once(api, 'registerPlatformAccessories');
    api.signalFinished();
    const [[accessory]] = await registered;
    assert.equal(accessory._associatedPlugin, packageName);
    const { Characteristic: C, Service, HAPStatus } = api.hap;
    const get = (type, subtype, characteristic) => accessory.getServiceById(type, subtype).getCharacteristic(characteristic);
    const cleaning = get(Service.MotionSensor, 'cleaning', C.MotionDetected);
    const battery = get(Service.Battery, 'battery', C.BatteryLevel);
    const motionRead = () => cleaning.handleGetRequest();
    await assert.rejects(motionRead(), code => code === HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    const view = platform.accessories.get(accessory.UUID);
    view.monitor.receive('RB05/RB05-TEST/status', pack({ msg: 'CURRENT-STATE', state: 'FULL_CLEAN_RUNNING', batteryChargeLevel: 82 }));
    assert.equal(await motionRead(), true);
    assert.equal(await battery.handleGetRequest(), 82);
    assert(!cleaning.props.perms.includes('pw'));
    assert(!battery.props.perms.includes('pw'));
    view.monitor.receive('RB05/RB05-TEST/status', pack({ msg: 'GOODBYE' }));
    await assert.rejects(motionRead(), code => code === HAPStatus.SERVICE_COMMUNICATION_FAILURE);
});

test('the Homebridge settings subprocess pairs the account without returning its secrets', { timeout: 5000 }, async t => {
    const { fork } = require('node:child_process');
    const { writeFile, readdir } = require('node:fs/promises');
    const folder = await storage(t);
    const preload = join(folder, 'fixture.cjs');
    await writeFile(preload, `global.fetch = async url => Response.json(({\n` +
        ` '/v1/provisioningservice/application/ios/version': '5.0',\n` +
        ` '/v3/userregistration/email/userstatus': {accountStatus:'ACTIVE'},\n` +
        ` '/v3/userregistration/email/auth': {challengeId:'challenge-fixture'},\n` +
        ` '/v3/userregistration/email/verify': {token:'session-fixture'},\n` +
        ` '/v3/manifest': ${JSON.stringify([device])}\n` +
        `})[new URL(url).pathname]);\n`);
    const child = fork(join(__dirname, '../homebridge-ui/server.js'), {
        execArgv: ['--require', preload], silent: true,
        env: { ...process.env, HOMEBRIDGE_STORAGE_PATH: folder },
    });
    t.after(() => { if (child.connected) child.disconnect(); });
    const [ready] = await once(child, 'message');
    assert.equal(ready.action, 'ready');
    let id = 0;
    async function request(path, body) {
        const received = once(child, 'message');
        const requestId = ++id;
        child.send({ action: 'request', path, body, requestId });
        const [{ payload }] = await received;
        assert.equal(payload.requestId, requestId);
        return payload;
    }
    assert.deepEqual((await request('/session')).data, { connected: false });
    assert.equal((await request('/finish', { password: 'fixture-password', code: '123456' })).success, false);
    assert.deepEqual((await request('/start', { email: 'user@example.invalid' })).data, {});
    const finished = await request('/finish', { password: 'fixture-password', code: '123456' });
    assert.equal(finished.success, true);
    assert.deepEqual(finished.data, { robots: 1 });
    assert.equal(await loadToken(folder), 'session-fixture');
    assert.deepEqual((await readdir(folder)).sort(), ['.dyson-spotscrub-session.json', 'fixture.cjs']);
    assert.deepEqual((await request('/session')).data, { connected: true });
});

test('Matter-only mode publishes one vacuum and reports Dyson state without controlling it', async t => {
    const folder = await storage(t);
    await saveToken(folder, 'fixture-token');
    const { HomebridgeAPI } = await import(pathToFileURL(join(dirname(require.resolve('homebridge')), 'api.js')));
    const api = new HomebridgeAPI();
    api._setHapEnabled(false);
    api._setMatterEnabled(true);
    const deviceType = { deviceType: 0x74 };
    const states = { Stopped: 0, Running: 1, Paused: 2, Error: 3, Charging: 65, Docked: 66 };
    const readOnlyError = class extends Error {};
    const clusters = {};
    let accessory;
    let matterRegistrations = 0;
    let hapRegistrations = 0;
    api._matterAPI = {
        deviceTypes: { RoboticVacuumCleaner: deviceType },
        types: { RvcOperationalState: { OperationalState: states, ErrorState: { NoError: 0, UnableToCompleteOperation: 2 } } },
        status: { InvalidAction: readOnlyError },
        async registerPlatformAccessories(plugin, platform, accessories) {
            assert.equal(plugin, packageName);
            assert.equal(platform, 'DysonSpotScrub');
            assert.equal(accessories.length, 1);
            [accessory] = accessories;
            matterRegistrations++;
        },
        async updateAccessoryState(uuid, cluster, values) {
            assert.equal(uuid, accessory.UUID);
            clusters[cluster] = values;
        },
    };
    t.mock.method(api.user, 'storagePath', () => folder);
    t.mock.method(global, 'fetch', async () => Response.json([device]));
    t.mock.method(RobotMonitor.prototype, 'start', async () => {});
    api.on('registerPlatformAccessories', () => hapRegistrations++);
    let platform;
    let ready;
    const discovered = new Promise(resolve => { ready = resolve; });
    api.on('registerPlatform', (_name, Platform) => {
        platform = new Platform({ info: ready, warn: assert.fail }, {}, api);
    });
    t.after(() => api.signalShutdown());
    require('..')(api);
    api.signalFinished();
    await discovered;
    const [{ monitor, matter }] = platform.robots.values();
    await matter.sync(monitor);
    assert.equal(matterRegistrations, 1);
    assert.equal(hapRegistrations, 0);
    assert.equal(accessory.deviceType, deviceType);
    assert.equal(accessory.displayName, robot.name);
    assert.equal(clusters.rvcOperationalState.operationalState, states.Error);
    assert.equal(clusters.powerSource.batPercentRemaining, null);
    const receive = async data => {
        monitor.receive('RB05/RB05-TEST/status', pack(data));
        await matter.sync(monitor);
    };
    await receive({ msg: 'CURRENT-STATE', state: 'FULL_CLEAN_RUNNING', batteryChargeLevel: 82 });
    assert.equal(clusters.rvcRunMode.currentMode, 1);
    assert.equal(clusters.rvcOperationalState.operationalState, states.Running);
    assert.equal(clusters.powerSource.batPercentRemaining, 164);
    await receive({ msg: 'STATE-CHANGE', newstate: 'FULL_CLEAN_PAUSED' });
    assert.equal(clusters.rvcOperationalState.operationalState, states.Paused);
    await receive({ msg: 'CURRENT-STATE', state: 'INACTIVE_CHARGING' });
    assert.equal(clusters.rvcRunMode.currentMode, 0);
    assert.equal(clusters.rvcOperationalState.operationalState, states.Charging);
    assert.equal(clusters.powerSource.batChargeState, 1);
    await receive({ msg: 'GOODBYE' });
    assert.equal(clusters.rvcOperationalState.operationalState, states.Error);
    assert.equal(clusters.powerSource.batPercentRemaining, null);
    assert.throws(() => accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 }), readOnlyError);
    assert.equal(matterRegistrations, 1);
});
