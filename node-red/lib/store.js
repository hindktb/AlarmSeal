'use strict';

const { mkdirSync, readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DEVICE, ZERO_MAC, eventText, equalMac, integer, temperature, vibration, eventTypes } = require('./contract');

const TELEMETRY_LIMIT = 3600;
const sequenceWindow = 100;

class Store {
  constructor(filename) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(readFileSync(join(__dirname, '../../database/schema.sql'), 'utf8'));
    this.run('INSERT OR IGNORE INTO devices (device_id, last_mac) VALUES (?, ?)', DEVICE, ZERO_MAC);
  }

  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  telemetry(m, now) {
    this.transaction(() => {
      const { lastInsertRowid } = this.run(`
        INSERT INTO telemetry (device_id, link_session, temperature_deci_c, vibration_index,
          temperature_valid, vibration_valid, alarm_active, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, DEVICE, m.link_session, m.temperature_deci_c, m.vibration_index,
      +m.temperature_valid, +m.vibration_valid, +m.alarm_active, now);
      this.run('DELETE FROM telemetry WHERE id <= ?', Number(lastInsertRowid) - TELEMETRY_LIMIT);
    });
  }

  latestTelemetry() {
    return this.one('SELECT * FROM telemetry ORDER BY id DESC LIMIT 1') ?? null;
  }

  head() {
    return this.one('SELECT last_seq, last_mac FROM devices WHERE device_id = ?', DEVICE);
  }

  eventAt(seq) {
    return this.one('SELECT * FROM events WHERE device_id = ? AND seq = ?', DEVICE, seq);
  }

  acceptEvent(m, now) {
    return this.transaction(() => {
      const known = this.eventAt(m.seq);
      if (known) {
        const same = equalMac(known.mac, m.mac) && eventText({ ...known, offline: !!known.offline }) === eventText(m);
        return same ? { ack: true, duplicate: true } : { reason: 'sequence_conflict' };
      }
      const head = this.head();
      if (m.seq !== head.last_seq + 1) return { reason: 'sequence_gap' };
      if (!equalMac(m.prev_mac, head.last_mac)) return { reason: 'chain_break' };
      this.run(`
        INSERT INTO events (device_id, seq, type, temperature_deci_c, vibration_index,
          offline, prev_mac, mac, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, DEVICE, m.seq, m.type, m.temperature_deci_c, m.vibration_index, +m.offline, m.prev_mac, m.mac, now);
      this.run('UPDATE devices SET last_seq = ?, last_mac = ? WHERE device_id = ?', m.seq, m.mac, DEVICE);
      return { ack: true };
    });
  }

  reject(topic, m, reason, now) {
    this.run(`
      INSERT INTO rejections (device_id, topic, seq, type, temperature_deci_c, vibration_index,
        offline, reason, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, DEVICE, topic, integer(m?.seq, 1) ? m.seq : null, eventTypes.includes(m?.type) ? m.type : null,
    temperature(m?.temperature_deci_c) ? m.temperature_deci_c : null, vibration(m?.vibration_index) ? m.vibration_index : null,
    typeof m?.offline === 'boolean' ? +m.offline : null, reason, now);
  }

  journals() {
    return {
      events: this.all(`
        SELECT seq, type, temperature_deci_c, vibration_index, offline, received_at
        FROM events ORDER BY seq DESC LIMIT ?
      `, sequenceWindow),
      rejections: this.all(`
        SELECT topic, seq, type, temperature_deci_c, vibration_index, offline, reason, received_at
        FROM rejections ORDER BY id DESC LIMIT ?
      `, sequenceWindow),
      history: this.all(`
        SELECT temperature_deci_c, received_at FROM (
          SELECT id, temperature_deci_c, received_at FROM telemetry ORDER BY id DESC LIMIT ?
        ) ORDER BY id
      `, 90),
      counts: this.one(`
        SELECT (SELECT count(*) FROM events WHERE offline=1) AS recovered,
          (SELECT count(*) FROM events) AS verified,
          (SELECT count(*) FROM rejections) AS rejected
      `),
    };
  }
}

module.exports = { Store };
