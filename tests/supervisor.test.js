'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../node-red/lib/store');
const { Supervisor } = require('../node-red/lib/supervisor');
const { DEVICE, PREFIX, ZERO_MAC, eventText, summaryText, decodeKey, sign } = require('../node-red/lib/contract');
const fixture = require('./fixtures/hmac-vector.json');

function harness(t) {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const key = decodeKey(fixture.key_hex_test_only);
  let clock = 100000;
  const service = new Supervisor({ store, key, mode: 'demo', now: () => clock });
  service.broker = true;
  const event = data => {
    const e = { ...fixture.event, ...data };
    return { ...e, mac: sign(key, eventText(e)) };
  };
  const summary = (request_id, extra) => {
    const s = { device_id: DEVICE, request_id, last_seq: 0, pending: 0, dropped: 0, last_mac: ZERO_MAC, ...extra };
    return { ...s, mac: sign(key, summaryText(s)) };
  };
  const telemetry = (link_session = 's1') => service.receiveTelemetry({
    device_id: DEVICE, link_session, temperature_deci_c: 400, vibration_index: 20,
    temperature_valid: true, vibration_valid: true, alarm_active: false,
  });
  return { store, service, event, summary, telemetry, step: ms => { clock += ms; } };
}

test('Le premier numéro doit être 1 et prolonger les 64 zéros', t => {
  const { service, event, store } = harness(t);
  assert.equal(service.storeEvent(service.verifyEvent(event({ seq: 12 }))), undefined);
  assert.equal(service.storeEvent(service.verifyEvent(event({ prev_mac: 'a'.repeat(64) }))), undefined);
  assert.equal(store.head().last_seq, 0);
  assert.deepEqual(service.snapshot().rejections.map(r => r.reason), ['chain_break', 'sequence_gap']);
});

test('ACK après commit, répétition identique et conflit signé sur un numéro existant', t => {
  const { service, store, event } = harness(t);
  const record = event();
  const ack = service.storeEvent(service.verifyEvent(record));
  assert.equal(ack.topic, PREFIX + 'ack');
  assert.equal(store.eventAt(1).mac, ack.payload.mac);
  assert.deepEqual(service.storeEvent(service.verifyEvent(record)), ack);
  assert.equal(service.storeEvent(service.verifyEvent(event({ temperature_deci_c: 810 }))), undefined);
  assert.equal(service.verifyEvent({ ...record, temperature_deci_c: 450 }), undefined);
  assert.deepEqual(service.snapshot().rejections.map(r => r.reason), ['hmac', 'sequence_conflict']);
  assert.equal(service.snapshot().counts.verified, 1);
  assert.equal(store.eventAt(1).temperature_deci_c, 800);
});

test('Échec SQLite réel pendant le commit logique, rollback et aucune confirmation', t => {
  const { service, store, event } = harness(t);
  store.db.exec("CREATE TRIGGER block_head BEFORE UPDATE ON devices BEGIN SELECT RAISE(ABORT, 'disk write test'); END;");
  assert.throws(() => service.storeEvent(service.verifyEvent(event())), /disk write test/);
  assert.equal(store.eventAt(1), undefined);
  assert.equal(store.head().last_seq, 0);
  store.db.exec('DROP TRIGGER block_head');
  assert.equal(service.storeEvent(service.verifyEvent(event())).payload.seq, 1);
});

test('Un résumé doit correspondre à la demande et au HMAC final, même sans numéro manquant', t => {
  const { service, telemetry, event, summary } = harness(t);
  const req = telemetry();
  assert.equal(telemetry(), undefined);
  service.receiveSummary(summary('other'));
  assert.equal(service.snapshot().connection, 'recovering');
  const pending = summary(req.payload.request_id, { last_seq: 1, pending: 1, dropped: 3, last_mac: 'a'.repeat(64) });
  service.receiveSummary({ ...pending, mac: 'b'.repeat(64) });
  assert.equal(service.snapshot().sync.status, 'summary');
  service.receiveSummary(pending);
  service.storeEvent(service.verifyEvent(event()));
  service.checkSync();
  const state = service.snapshot();
  assert.equal(state.connection, 'incomplete');
  assert.equal(state.sync.reason, 'chain_break');
  assert.equal(state.sync.missing, 0);
  assert.equal(state.dropped, 3);
});

test('Un résumé absent expire côté serveur et la télémétrie périmée reste visible', t => {
  const { service, telemetry, step } = harness(t);
  telemetry();
  step(10000);
  service.tick();
  assert.equal(service.snapshot().connection, 'stale');
  assert.equal(service.snapshot().telemetry.temperature_deci_c, 400);
  assert.equal(service.requestCommand().statusCode, 409);
  step(5100);
  service.tick();
  telemetry();
  assert.equal(service.snapshot().connection, 'incomplete');
  assert.equal(service.snapshot().sync.reason, 'summary_timeout');
});

test('La télémétrie d’une session remplacée ne rafraîchit pas l’écran et ne relance pas la reprise', t => {
  const { service, store, telemetry, summary, step } = harness(t);
  service.receiveSummary(summary(telemetry('ancienne').payload.request_id));
  step(2000);
  service.receiveSummary(summary(telemetry('courante').payload.request_id));
  const lastReceived = service.snapshot().telemetry.received_at;
  step(9000);
  assert.equal(telemetry('ancienne'), undefined);
  assert.equal(service.snapshot().telemetry.link_session, 'courante');
  assert.equal(service.snapshot().telemetry.received_at, lastReceived);
  assert.equal(store.one('SELECT count(*) AS total FROM sync_sessions').total, 2);
  step(1000);
  assert.equal(service.snapshot().connection, 'stale');
  assert.ok(telemetry('reconnexion')?.payload.request_id);
});

test('Les résultats LED sont corrélés et les réponses tardives ne remplacent pas le délai expiré', t => {
  const { service, telemetry, summary, step } = harness(t);
  service.receiveSummary(summary(telemetry().payload.request_id));
  const request = service.requestCommand();
  assert.equal(request.statusCode, 202);
  assert.equal(service.requestCommand().statusCode, 409);
  service.receiveResult({ device_id: DEVICE, request_id: 'other', status: 'test_lance' });
  assert.equal(service.snapshot().command.status, 'pending');
  service.receiveResult({ device_id: DEVICE, request_id: request.body.request_id, status: 'alerte_prioritaire' });
  assert.equal(service.snapshot().command.status, 'alerte_prioritaire');
  const retry = service.requestCommand();
  step(5001);
  service.receiveResult({ device_id: DEVICE, request_id: retry.body.request_id, status: 'test_lance' });
  service.tick();
  assert.equal(service.snapshot().command.status, 'timeout');
});
