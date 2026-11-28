'use strict';

const { decode } = require('cbor2');
const cleaningStates = new Set(['FULL_CLEAN_INITIATED', 'FULL_CLEAN_DISCOVERING', 'FULL_CLEAN_RUNNING', 'FULL_CLEAN_TRAVERSING']);
const chargingStates = new Set(['INACTIVE_CHARGING', 'FULL_CLEAN_CHARGING', 'MAPPING_CHARGING', 'FAULT_ON_DOCK_CHARGING']);
const dockedStates = new Set([...chargingStates, 'INACTIVE_CHARGED', 'FAULT_ON_DOCK', 'FAULT_ON_DOCK_CHARGED']);
const otherStates = new Set([
    'MACHINE_OFF', 'ABORTED', 'INACTIVE_DISCHARGING', 'FULL_CLEAN_ABANDONED', 'FULL_CLEAN_ABORTED',
    'FULL_CLEAN_FINISHED', 'FULL_CLEAN_NEEDS_CHARGE', 'FULL_CLEAN_PAUSED', 'MAPPING_ABORTED', 'MAPPING_FINISHED',
    'MAPPING_INITIATED', 'MAPPING_NEEDS_CHARGE', 'MAPPING_PAUSED', 'MAPPING_RUNNING',
    'FAULT_CALL_HELPLINE', 'FAULT_CONTACT_HELPLINE', 'FAULT_CRITICAL', 'FAULT_GETTING_INFO', 'FAULT_LOST',
    'FAULT_POWER_CYCLE', 'FAULT_REPLACE_ON_DOCK', 'FAULT_RETURN_TO_DOCK', 'FAULT_RUNNING_DIAGNOSTIC', 'FAULT_USER_RECOVERABLE',
]);

function batteryLevel(value) {
    return Number.isInteger(value) && value >= 0 && value <= 100 ? value : undefined;
}

function parseStatus(payload, jdm, pendingId) {
    if (payload.length > 128 * 1024) {
        return;
    }
    let message;
    try {
        message = JSON.parse(payload.toString('utf8'));
        if (typeof message?.bin === 'string') {
            message = decode(Buffer.from(message.bin, 'base64'));
        }
    } catch {
        return;
    }
    if (!message || typeof message !== 'object') {
        return;
    }

    if (jdm) {
        const matchingReply = pendingId && message.msgId === pendingId &&
            (message.method === undefined || message.method === 'prop.get');
        const props = matchingReply ? message.data : message.method === 'prop.post' ? message.params : undefined;
        if (!props || typeof props !== 'object') {
            return;
        }
        const patch = {};
        const battery = batteryLevel(props.quantity);
        if (battery !== undefined) {
            patch.battery = battery;
        }
        if (Number.isInteger(props.fault) && props.fault >= 0) {
            patch.propertyFault = props.fault !== 0;
        }
        return patch;
    }

    if (message.msg === 'GOODBYE' || message.msg === 'GONE-AWAY') {
        return { offline: true };
    }
    if (message.msg !== 'CURRENT-STATE' && message.msg !== 'STATE-CHANGE') {
        return;
    }
    const full = message.msg === 'CURRENT-STATE';
    const state = full ? message.state : message.newstate;
    const patch = {};
    const known = cleaningStates.has(state) || dockedStates.has(state) || otherStates.has(state);
    if (typeof state === 'string') {
        patch.state = known ? state : undefined;
        patch.cleaning = known ? cleaningStates.has(state) : undefined;
        patch.docked = known ? dockedStates.has(state) : undefined;
        patch.charging = known ? chargingStates.has(state) : undefined;
    }
    const battery = batteryLevel(message.batteryChargeLevel ?? message['battery-charge-level']);
    if (battery !== undefined) {
        patch.battery = battery;
    }
    const faults = message.newActiveFaults ?? message['new-active-faults'] ?? message.activeFaults ?? message['active-faults'];
    if (typeof state === 'string' && state.startsWith('FAULT_')) {
        patch.stateFault = true;
    } else if (Array.isArray(faults)) {
        patch.stateFault = faults.some(fault => fault && fault.present !== 'NOT_PRESENT' && fault.nextActionRequired !== 'LOG_ONLY');
    } else if (known && full) {
        patch.stateFault = false;
    }
    return patch;
}

module.exports = { parseStatus };
