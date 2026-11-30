'use strict';

const { randomUUID } = require('node:crypto');
const {
  DEVICE, PREFIX, TOPICS, ZERO_MAC, parse, validTelemetry, validEvent, validSummary,
  validResult, sign, eventText, summaryText, equalMac,
} = require('./contract');

class Supervisor {
  constructor({ store, key, mode, staleMs = 10000, summaryMs = 15000, syncMs = 15000,
    commandMs = 5000, now = Date.now }) {
    Object.assign(this, { store, key, mode, staleMs, summaryMs, syncMs, commandMs, now });
    this.telemetry = store.latestTelemetry();
    this.linkSession = null;
    this.seenLinkSessions = new Set();
    this.broker = false;
    this.sync = null;
    this.journal = null;
    store.run("UPDATE sync_sessions SET status='incomplete', reason='server_restart', finished_at=? WHERE status IN ('summary','events')", now());
    store.run("UPDATE commands SET status='timeout', finished_at=? WHERE status='pending'", now());
  }

  get fresh() {
    return this.telemetry !== null && this.now() - this.telemetry.received_at < this.staleMs;
  }

  envelope(topic, payload) {
    return { topic: PREFIX + topic, payload: { device_id: DEVICE, ...payload } };
  }

  decode(topic, payload, retained) {
    if (retained || !TOPICS.device.includes(topic)) return null;
    const type = topic.slice(PREFIX.length);
    const data = parse(payload);
    return { type, data };
  }

  reject(topic, message, reason) {
    this.store.reject(topic, message, reason, this.now());
    this.journal = null;
  }

  receiveTelemetry(data) {
    if (!validTelemetry(data)) return this.reject('telemetry', data, 'format');
    const newSession = this.linkSession !== data.link_session;
    if (newSession && this.seenLinkSessions.has(data.link_session)) return;
    const now = this.now();
    this.store.telemetry(data, now);
    this.telemetry = this.store.latestTelemetry();
    this.journal = null;
    if (!newSession) return;
    if (this.sync?.status === 'summary' || this.sync?.status === 'events') {
      this.finishSync('incomplete', 'replaced', null);
    }
    const sync = {
      request_id: randomUUID(), link_session: data.link_session, status: 'summary',
      baseline: this.store.head().last_seq, deadline: now + this.summaryMs,
    };
    this.store.run(`
      INSERT INTO sync_sessions (request_id, device_id, link_session, status, started_at, deadline, baseline)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, sync.request_id, DEVICE, sync.link_session, sync.status, now, sync.deadline, sync.baseline);
    this.linkSession = sync.link_session;
    this.seenLinkSessions.add(sync.link_session);
    this.sync = sync;
    return this.envelope('sync/request', { request_id: sync.request_id });
  }

  verifyEvent(data) {
    if (!validEvent(data)) return this.reject('events', data, 'format');
    if (!equalMac(sign(this.key, eventText(data)), data.mac)) return this.reject('events', data, 'hmac');
    return data;
  }

  storeEvent(data) {
    const result = this.store.acceptEvent(data, this.now());
    if (!result.ack) return this.reject('events', data, result.reason);
    if (!result.duplicate) this.journal = null;
    return this.envelope('ack', { seq: data.seq, mac: data.mac });
  }

  receiveSummary(data) {
    if (!validSummary(data)) return this.reject('sync/summary', data, 'format');
    if (this.sync?.status !== 'summary' || data.request_id !== this.sync.request_id) return;
    if (this.now() >= this.sync.deadline) return this.tick();
    if (!equalMac(sign(this.key, summaryText(data)), data.mac)) {
      return this.reject('sync/summary', data, 'hmac');
    }
    const deadline = this.now() + this.syncMs;
    this.store.run(`
      UPDATE sync_sessions SET status='events', deadline=?, last_seq=?, last_mac=?, pending=?, dropped=?
      WHERE request_id=?
    `, deadline, data.last_seq, data.last_mac, data.pending, data.dropped, data.request_id);
    Object.assign(this.sync, {
      status: 'events', deadline, last_seq: data.last_seq, last_mac: data.last_mac,
      pending: data.pending, dropped: data.dropped,
    });
    this.checkSync();
  }

  finishSync(status, reason, missing) {
    this.store.run(`
      UPDATE sync_sessions SET status=?, reason=?, missing=?, finished_at=? WHERE request_id=?
    `, status, reason, missing, this.now(), this.sync.request_id);
    Object.assign(this.sync, { status, reason, missing });
  }

  checkSync() {
    if (this.sync?.status !== 'events') return;
    const { baseline, last_seq, last_mac } = this.sync;
    if (last_seq < baseline) return this.finishSync('incomplete', 'rollback', 0);
    const missing = Math.max(0, last_seq - this.store.head().last_seq);
    if (missing > 0) {
      if (this.now() >= this.sync.deadline) this.finishSync('incomplete', 'missing', missing);
      return;
    }
    const acceptedMac = last_seq === 0 ? ZERO_MAC : this.store.eventAt(last_seq)?.mac;
    if (!equalMac(acceptedMac, last_mac)) return this.finishSync('incomplete', 'chain_break', 0);
    this.finishSync('complete', null, 0);
  }

  canCommand() {
    return this.broker && this.fresh && this.sync?.status === 'complete';
  }

  requestCommand() {
    const now = this.now();
    if (!this.canCommand()) return { statusCode: 409, body: { error: 'liaison_indisponible' } };
    const pending = this.store.one("SELECT request_id FROM commands WHERE status='pending'");
    if (pending) return { statusCode: 409, body: { error: 'commande_en_attente' } };
    const request_id = randomUUID();
    this.store.run(`
      INSERT INTO commands (request_id, device_id, status, requested_at, deadline) VALUES (?, ?, 'pending', ?, ?)
    `, request_id, DEVICE, now, now + this.commandMs);
    return {
      statusCode: 202, body: { request_id, status: 'pending' },
      outbound: this.envelope('command', { request_id, action: 'test_led' }),
    };
  }

  receiveResult(data) {
    if (!validResult(data)) return this.reject('command/result', data, 'format');
    const now = this.now();
    this.store.run(`
      UPDATE commands SET status=?, finished_at=? WHERE request_id=? AND status='pending' AND deadline>?
    `, data.status, now, data.request_id, now);
  }

  tick() {
    const now = this.now();
    if (this.sync?.status === 'summary' && now >= this.sync.deadline) {
      this.finishSync('incomplete', 'summary_timeout', null);
    }
    this.checkSync();
    this.store.run("UPDATE commands SET status='timeout', finished_at=? WHERE status='pending' AND deadline<=?", now, now);
  }

  snapshot() {
    this.journal ??= this.store.journals();
    const sync = this.sync ?? this.store.one('SELECT * FROM sync_sessions ORDER BY rowid DESC LIMIT 1');
    const command = this.store.one('SELECT request_id, status, requested_at, finished_at FROM commands ORDER BY rowid DESC LIMIT 1') ?? null;
    const authenticated = sync?.dropped !== null && sync?.dropped !== undefined
      ? sync : this.store.one('SELECT dropped FROM sync_sessions WHERE dropped IS NOT NULL ORDER BY rowid DESC LIMIT 1');
    let connection = 'waiting';
    if (this.telemetry) {
      if (!this.fresh || !this.broker) connection = 'stale';
      else if (sync?.status === 'incomplete') connection = 'incomplete';
      else connection = sync?.status === 'complete' ? 'online' : 'recovering';
    }
    return {
      device_id: DEVICE, mode: this.mode, broker: this.broker, connection, stale_ms: this.staleMs,
      can_command: this.canCommand() && command?.status !== 'pending',
      telemetry: this.telemetry,
      sync: sync ? { status: sync.status, target: sync.last_seq ?? null, pending: sync.pending ?? null,
        missing: sync.missing ?? null, reason: sync.reason ?? null } : null,
      dropped: authenticated?.dropped ?? null, command, ...this.journal,
    };
  }
}

module.exports = { Supervisor };
