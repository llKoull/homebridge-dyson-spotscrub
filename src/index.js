'use strict';

const { name: plugin } = require('../package.json');
const { DysonCloud, loadToken } = require('./cloud');
const { MatterVacuum } = require('./matter');
const { RobotMonitor } = require('./monitor');
const platform = 'DysonSpotScrub';

class DysonPlatform {
    constructor(log, _config, api) {
        this.log = log;
        this.api = api;
        this.accessories = new Map();
        this.robots = new Map();
        api.on('didFinishLaunching', () => void this.discover());
        api.on('shutdown', () => {
            this.stopped = true;
            clearTimeout(this.discoveryTimer);
            for (const { monitor, matter } of this.robots.values()) {
                matter?.stop();
                monitor.stop();
            }
        });
    }

    configureAccessory(accessory) {
        this.accessories.set(accessory.UUID, new RobotView(this.api.hap, accessory));
    }

    async discover() {
        try {
            const token = await loadToken(this.api.user.storagePath());
            if (!token) {
                this.log.info('Conecta tu cuenta MyDyson en los ajustes del plugin.');
            } else {
                const cloud = new DysonCloud(token);
                const robots = await cloud.robots();
                if (!this.stopped && robots.length) {
                    for (const robot of robots) {
                        this.registerRobot(cloud, robot);
                    }
                    this.log.info(`Robots Spot+Scrub Ai detectados (${robots.length}).`);
                    return;
                }
                if (!this.stopped) {
                    this.log.warn('La cuenta MyDyson no contiene ningún Spot+Scrub Ai conectado.');
                }
            }
        } catch (error) {
            if (!this.stopped) {
                const code = Number.isInteger(error.status) ? ` (HTTP ${error.status})` : '';
                this.log.warn(`No se pudo consultar MyDyson${code}. Comprueba la sesión en los ajustes del plugin.`);
            }
        }
        if (!this.stopped) {
            this.discoveryTimer = setTimeout(() => void this.discover(), 120_000);
        }
    }

    registerRobot(cloud, robot) {
        const uuid = this.api.hap.uuid.generate(`${platform}:${robot.serial}`);
        if (this.robots.has(uuid)) {
            return;
        }
        const warn = message => this.log.warn(message);
        const matter = this.api.isMatterEnabled() && this.api.matter
            ? new MatterVacuum(this.api.matter, plugin, platform, uuid, robot, warn)
            : undefined;
        const view = this.api.isHapEnabled() ? this.getHapView(uuid, robot) : undefined;
        const monitor = new RobotMonitor(cloud, robot, () => {
            view?.update();
            void matter?.sync(monitor);
        }, warn);
        this.robots.set(uuid, { monitor, matter });
        view?.attach(robot, monitor);
        void matter?.sync(monitor);
        void monitor.start();
    }

    getHapView(uuid, robot) {
        let view = this.accessories.get(uuid);
        if (!view) {
            const accessory = new this.api.platformAccessory(robot.name, uuid);
            this.configureAccessory(accessory);
            view = this.accessories.get(uuid);
            this.api.registerPlatformAccessories(plugin, platform, [accessory]);
        }
        return view;
    }
}

class RobotView {
    constructor(hap, accessory) {
        this.hap = hap;
        this.accessory = accessory;
        this.bindings = [];
        const { Service, Characteristic: C } = hap;
        const name = accessory.displayName;
        const getService = (type, label, subtype) => accessory.getServiceById(type, subtype) ||
            accessory.addService(type, label, subtype);
        const cleaning = getService(Service.MotionSensor, `${name} Limpieza`, 'cleaning');
        const dock = getService(Service.ContactSensor, `${name} Base`, 'dock');
        const fault = getService(Service.ContactSensor, `${name} Aviso`, 'fault');
        const battery = getService(Service.Battery, `${name} Batería`, 'battery');
        cleaning.setPrimaryService(true);
        cleaning.addLinkedService(battery);
        this.bind(cleaning, C.MotionDetected, 'cleaning');
        this.bind(dock, C.ContactSensorState, 'docked', value => value ? C.ContactSensorState.CONTACT_DETECTED : C.ContactSensorState.CONTACT_NOT_DETECTED);
        this.bind(fault, C.ContactSensorState, 'fault', value => value ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED);
        this.bind(battery, C.BatteryLevel, 'battery');
        this.bind(battery, C.StatusLowBattery, 'battery', value => value <= 20 ? C.StatusLowBattery.BATTERY_LEVEL_LOW : C.StatusLowBattery.BATTERY_LEVEL_NORMAL);
        this.bind(battery, C.ChargingState, 'charging', value => value ? C.ChargingState.CHARGING : C.ChargingState.NOT_CHARGING);
        this.update();
    }

    bind(service, type, key, convert = value => value) {
        const characteristic = service.getCharacteristic(type);
        const read = () => {
            const value = this.monitor?.read(key);
            return value === undefined ? undefined : convert(value);
        };
        characteristic.onGet(() => {
            const value = read();
            if (value === undefined) {
                throw this.unavailable();
            }
            return value;
        });
        this.bindings.push({ characteristic, read, previous: null });
    }

    unavailable() {
        return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    update() {
        for (const binding of this.bindings) {
            const value = binding.read();
            if (value !== binding.previous) {
                binding.previous = value;
                binding.characteristic.updateValue(value === undefined ? this.unavailable() : value);
            }
        }
    }

    attach(robot, monitor) {
        const { Service, Characteristic: C } = this.hap;
        const info = this.accessory.getService(Service.AccessoryInformation);
        info.updateCharacteristic(C.Manufacturer, 'Dyson');
        info.updateCharacteristic(C.Model, 'Spot+Scrub Ai (RB05)');
        info.updateCharacteristic(C.SerialNumber, robot.serial);
        if (typeof robot.firmware === 'string' && robot.firmware) {
            info.updateCharacteristic(C.FirmwareRevision, robot.firmware);
        }
        this.monitor = monitor;
        this.update();
    }
}

module.exports = api => api.registerPlatform(plugin, platform, DysonPlatform);
