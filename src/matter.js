'use strict';

const { isDeepStrictEqual } = require('node:util');

const runMode = { Idle: 0, Cleaning: 1, Mapping: 2 };
const modeTags = { Idle: 0x4000, Cleaning: 0x4001, Mapping: 0x4002 };
const batteryChargeState = { Unknown: 0, Charging: 1, Full: 2, NotCharging: 3 };
const jobStates = new Set([
    'FULL_CLEAN_PAUSED', 'FULL_CLEAN_CHARGING', 'FULL_CLEAN_NEEDS_CHARGE',
    'MAPPING_INITIATED', 'MAPPING_RUNNING', 'MAPPING_PAUSED', 'MAPPING_CHARGING', 'MAPPING_NEEDS_CHARGE',
]);

class MatterVacuum {
    constructor(api, plugin, platform, uuid, robot, warn) {
        this.api = api;
        this.plugin = plugin;
        this.platform = platform;
        this.warn = warn;
        this.published = {};
        const { OperationalState, ErrorState } = api.types.RvcOperationalState;
        const readOnly = () => { throw new api.status.InvalidAction('El estado del Dyson es de solo lectura.'); };
        this.accessory = {
            UUID: uuid, deviceType: api.deviceTypes.RoboticVacuumCleaner, displayName: robot.name,
            manufacturer: 'Dyson', model: 'Spot+Scrub Ai (RB05)', serialNumber: robot.serial,
            firmwareRevision: robot.firmware, context: {},
            clusters: {
                rvcRunMode: {
                    supportedModes: Object.entries(runMode).map(([label, mode]) => ({ label, mode, modeTags: [{ value: modeTags[label] }] })),
                    currentMode: runMode.Idle,
                },
                rvcOperationalState: {
                    operationalStateList: ['Stopped', 'Running', 'Paused', 'Error', 'Charging', 'Docked']
                        .map(state => OperationalState[state])
                        .map(operationalStateId => ({ operationalStateId })),
                    operationalState: OperationalState.Error,
                    operationalError: { errorStateId: ErrorState.UnableToCompleteOperation },
                },
                powerSource: {
                    status: 1, order: 0, description: 'Batería', batReplaceability: 0,
                    batPercentRemaining: null, batChargeLevel: 0, batChargeState: batteryChargeState.Unknown,
                },
            },
            handlers: {
                rvcRunMode: { changeToMode: readOnly },
                rvcOperationalState: { pause: readOnly, resume: readOnly, goHome: readOnly },
            },
        };
    }

    sync(monitor) {
        this.dirty = true;
        this.syncing ??= this.flush(monitor).then(() => {
            this.failed = false;
        }, () => {
            if (!this.failed && !this.stopped) {
                this.warn('No se pudo publicar o actualizar el Dyson en Matter.');
            }
            this.failed = true;
        }).finally(() => { this.syncing = undefined; });
        return this.syncing;
    }

    async flush(monitor) {
        if (!this.registered && !this.stopped) {
            await this.api.registerPlatformAccessories(this.plugin, this.platform, [this.accessory]);
            this.registered = true;
        }
        while (this.dirty && !this.stopped) {
            this.dirty = false;
            for (const [cluster, values] of Object.entries(this.clusterState(monitor))) {
                if (this.stopped) {
                    return;
                }
                if (!isDeepStrictEqual(this.published[cluster], values)) {
                    await this.api.updateAccessoryState(this.accessory.UUID, cluster, values);
                    this.published[cluster] = values;
                }
            }
        }
    }

    clusterState(monitor) {
        const { OperationalState, ErrorState } = this.api.types.RvcOperationalState;
        const state = monitor.read('state');
        const cleaning = monitor.read('cleaning');
        const charging = monitor.read('charging');
        const docked = monitor.read('docked');
        const battery = monitor.read('battery');
        const fault = monitor.read('fault');
        let operationalState = OperationalState.Stopped;
        if (fault || !state) {
            operationalState = OperationalState.Error;
        } else if (charging) {
            operationalState = OperationalState.Charging;
        } else if (docked) {
            operationalState = OperationalState.Docked;
        } else if (state.endsWith('_PAUSED') || state.endsWith('_NEEDS_CHARGE')) {
            operationalState = OperationalState.Paused;
        } else if (cleaning || state === 'MAPPING_RUNNING' || state === 'MAPPING_INITIATED') {
            operationalState = OperationalState.Running;
        }
        let chargeState = batteryChargeState.Unknown;
        if (charging) {
            chargeState = batteryChargeState.Charging;
        } else if (charging === false) {
            chargeState = docked && battery === 100 ? batteryChargeState.Full : batteryChargeState.NotCharging;
        }
        const errorStateId = operationalState === OperationalState.Error ? ErrorState.UnableToCompleteOperation : ErrorState.NoError;
        const clusters = {
            rvcOperationalState: { operationalState, operationalError: { errorStateId } },
            powerSource: {
                batPercentRemaining: battery === undefined ? null : battery * 2,
                batChargeLevel: battery !== undefined && battery <= 20 ? 1 : 0,
                batChargeState: chargeState,
            },
        };
        if (state) {
            const active = cleaning || jobStates.has(state);
            const jobMode = state.startsWith('MAPPING_') ? runMode.Mapping : runMode.Cleaning;
            const currentMode = active ? jobMode : runMode.Idle;
            clusters.rvcRunMode = { currentMode };
        }
        return clusters;
    }

    stop() {
        this.stopped = true;
    }
}

module.exports = { MatterVacuum };
