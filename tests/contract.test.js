'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  eventText, summaryText, validEvent, validSummary, validTelemetry, parse, ZERO_MAC,
  decodeKey, sign, equalMac,
} = require('../node-red/lib/contract');
const fixture = require('./fixtures/hmac-vector.json');

test('Le format canonique est compact, ordonné, UTF-8, avec null et booléens JSON', () => {
  assert.equal(eventText(fixture.event), '["event","moteur-01",1,"temp_over",800,20,true,"' + ZERO_MAC + '"]');
  assert.equal(eventText({ ...fixture.event, vibration_index: null, offline: false }),
    '["event","moteur-01",1,"temp_over",800,null,false,"' + ZERO_MAC + '"]');
  assert.equal(summaryText(fixture.summary), '["summary","moteur-01","sync-test",1,1,0,"' + fixture.event.mac + '"]');
});

test('Les signatures de l’événement et du résumé concordent avec le vecteur de référence', () => {
  const key = decodeKey(fixture.key_hex_test_only);
  assert.equal(key.length, 32);
  assert.ok(validEvent(fixture.event) && validSummary(fixture.summary));
  assert.ok(equalMac(sign(key, eventText(fixture.event)), fixture.event.mac));
  assert.ok(equalMac(sign(key, summaryText(fixture.summary)), fixture.summary.mac));
});

test('Clé, MAC et champs invalides sont refusés', () => {
  assert.throws(() => decodeKey('bad'));
  assert.throws(() => decodeKey(fixture.key_hex_test_only.toUpperCase()));
  assert.equal(equalMac(fixture.event.mac, 'G'.repeat(64)), false);
  assert.equal(equalMac(sign(Buffer.alloc(32), eventText(fixture.event)), fixture.event.mac), false);
  assert.equal(validEvent({ ...fixture.event, temperature_deci_c: null }), false);
  assert.equal(validEvent({ ...fixture.event, seq: '1' }), false);
  assert.equal(validSummary({ ...fixture.summary, pending: 21 }), false);
  const m = { device_id: 'moteur-01', link_session: 'session-001', temperature_deci_c: null, vibration_index: 20,
    temperature_valid: false, vibration_valid: true, alarm_active: false };
  assert.ok(validTelemetry(m));
  for (const invalid of [{ temperature_deci_c: 0 }, { vibration_index: 101 }, { temperature_valid: true }, { alarm_active: 0 }]) {
    assert.equal(validTelemetry({ ...m, ...invalid }), false);
  }
});

test('Le parseur rejette le JSON malformé, les scalaires et l’UTF-8 invalide', () => {
  for (const raw of ['{?', '[]', 'null', '12', '"json"', '{}'.padEnd(4097)]) assert.equal(parse(Buffer.from(raw)), null);
  assert.equal(parse(Buffer.from([0xff])), null);
  assert.deepEqual(parse(Buffer.from('{"temperature_deci_c":400}')), { temperature_deci_c: 400 });
});
