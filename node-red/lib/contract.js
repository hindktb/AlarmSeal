'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { TextDecoder } = require('node:util');

const DEVICE = 'moteur-01';
const PREFIX = `alarmseal/${DEVICE}/`;
const ZERO_MAC = '0'.repeat(64);
const TOPICS = Object.freeze({
  device: ['telemetry', 'events', 'sync/summary', 'command/result'].map(topic => PREFIX + topic),
  server: ['sync/request', 'ack', 'command'].map(topic => PREFIX + topic),
});
const eventTypes = ['temp_over', 'temp_clear', 'vib_over', 'vib_clear'];
const commandResults = ['test_lance', 'alerte_prioritaire', 'refusee'];
const decoder = new TextDecoder('utf-8', { fatal: true });

const isMac = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,96}$/.test(value);
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const temperature = value => integer(value, -550, 1250);
const vibration = value => integer(value, 0, 100);

function parse(payload) {
  if (!Buffer.isBuffer(payload) || payload.length > 4096) return null;
  try {
    const value = JSON.parse(decoder.decode(payload));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function validMeasurement(value, valid, validator) {
  return valid === true ? validator(value) : valid === false && value === null;
}

function validTelemetry(m) {
  return m?.device_id === DEVICE && isId(m.link_session) &&
    validMeasurement(m.temperature_deci_c, m.temperature_valid, temperature) &&
    validMeasurement(m.vibration_index, m.vibration_valid, vibration) &&
    typeof m.alarm_active === 'boolean';
}

function validEvent(m) {
  return m?.device_id === DEVICE && integer(m.seq, 1) && eventTypes.includes(m.type) &&
    (m.temperature_deci_c === null || temperature(m.temperature_deci_c)) &&
    (m.vibration_index === null || vibration(m.vibration_index)) &&
    (m.type.startsWith('temp_') ? temperature(m.temperature_deci_c) : vibration(m.vibration_index)) &&
    typeof m.offline === 'boolean' && isMac(m.prev_mac) && isMac(m.mac);
}

function validSummary(m) {
  return m?.device_id === DEVICE && isId(m.request_id) && integer(m.last_seq, 0) &&
    integer(m.pending, 0, Math.min(20, m.last_seq)) && integer(m.dropped, 0) &&
    isMac(m.last_mac) && (m.last_seq === 0 ? m.last_mac === ZERO_MAC : m.last_mac !== ZERO_MAC) && isMac(m.mac);
}

function validResult(m) {
  return m?.device_id === DEVICE && isId(m.request_id) && commandResults.includes(m.status);
}

function eventText(m) {
  return JSON.stringify(['event', m.device_id, m.seq, m.type, m.temperature_deci_c,
    m.vibration_index, m.offline, m.prev_mac]);
}

function summaryText(m) {
  return JSON.stringify(['summary', m.device_id, m.request_id, m.last_seq, m.pending, m.dropped, m.last_mac]);
}

function decodeKey(value) {
  if (!isMac(value)) throw new Error('ALARMSEAL_HMAC_KEY_HEX doit contenir 64 caractères hexadécimaux minuscules.');
  return Buffer.from(value, 'hex');
}

function sign(key, canonical) {
  return createHmac('sha256', key).update(canonical, 'utf8').digest('hex');
}

function equalMac(left, right) {
  return isMac(left) && isMac(right) && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

module.exports = {
  DEVICE, PREFIX, TOPICS, ZERO_MAC, eventTypes, integer, isId, temperature, vibration,
  parse, validTelemetry, validEvent, validSummary, validResult, eventText, summaryText, decodeKey, sign, equalMac,
};
