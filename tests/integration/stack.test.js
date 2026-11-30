'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createServer, createConnection } = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { randomBytes, randomUUID } = require('node:crypto');
const { connect } = require('mqtt');
const { root } = require('../../node-red/lib/config');
const { DEVICE, PREFIX, decodeKey } = require('../../node-red/lib/contract');
const { Store } = require('../../node-red/lib/store');
const { startBroker } = require('../../mqtt/local-broker');
const { DeviceSimulator } = require('../../simulator/device-simulator');
const { provisionTls, provisionPasswords } = require('../../scripts/setup');

async function eventually(fn, predicate, timeout = 5000) {
  const until = Date.now() + timeout;
  let lastError;
  do {
    try {
      const value = await fn();
      if (predicate(value)) return value;
      lastError = new Error('Dernière observation : ' + JSON.stringify(value).slice(0, 500));
    } catch (error) { lastError = error; }
    await sleep(60);
  } while (Date.now() < until);
  throw lastError;
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startMosquitto(t, base, tlsDir, devicePassword, serverPassword) {
  const port = await freePort();
  const secrets = join(tlsDir, 'passwords');
  provisionPasswords(secrets, devicePassword, serverPassword);
  const paths = {
    password_file: secrets, acl_file: join(root, 'mqtt/acl.conf'),
    certfile: join(tlsDir, 'server.pem'), keyfile: join(tlsDir, 'server.key'),
  };
  const config = readFileSync(join(root, 'mqtt/mosquitto.conf'), 'utf8')
    .replace(/^listener .+$/m, `listener ${port} 127.0.0.1`)
    .replace(/^(password_file|acl_file|certfile|keyfile) .+$/gm, (_, key) => `${key} ${paths[key]}`);
  const file = join(base, 'mosquitto.conf');
  writeFileSync(file, config);
  const broker = spawn(process.env.ALARMSEAL_MOSQUITTO, ['-c', file, '-v'], { cwd: base });
  let output = '';
  for (const stream of [broker.stdout, broker.stderr]) stream.on('data', data => { output = (output + data).slice(-6000); });
  t.after(async () => {
    if (broker.exitCode !== null || broker.signalCode !== null || !broker.pid) return;
    const exited = once(broker, 'exit');
    broker.kill();
    await exited;
  });
  broker.on('error', error => { output += error.message; });
  const listening = () => new Promise(resolve => {
    const client = createConnection({ host: '127.0.0.1', port });
    client.once('connect', () => { client.destroy(); resolve(true); });
    client.once('error', () => resolve(false));
  });
  try { await eventually(listening, Boolean, 5500); }
  catch { throw new Error('Démarrage Mosquitto impossible : ' + output); }
  return { port };
}

async function prepare(t) {
  const local = join(root, '.runtime');
  mkdirSync(local, { recursive: true });
  const base = mkdtempSync(join(local, 'integration-'));
  const tlsDir = join(base, 'tls');
  provisionTls(tlsDir);
  const devicePassword = randomBytes(24).toString('hex');
  const serverPassword = randomBytes(24).toString('hex');
  const keyHex = randomBytes(32).toString('hex');
  const mosquitto = Boolean(process.env.ALARMSEAL_MOSQUITTO);
  const broker = mosquitto ? await startMosquitto(t, base, tlsDir, devicePassword, serverPassword) :
    await startBroker({ dir: tlsDir, port: 0, devicePassword, serverPassword });
  if (!mosquitto) t.after(() => broker.close());
  const url = `mqtts://127.0.0.1:${broker.port}`;
  const caPath = join(tlsDir, 'ca.pem');
  const ca = readFileSync(caPath);
  const connection = { url, options: { username: 'alarmseal-device', password: devicePassword,
    ca, rejectUnauthorized: true, protocolVersion: 4, connectTimeout: 3500 } };
  const httpPort = await freePort();
  const database = join(base, 'server.sqlite');
  const origin = `http://127.0.0.1:${httpPort}`;
  const getState = async () => {
    const response = await fetch(origin + '/api/alarmseal/state');
    assert.equal(response.status, 200);
    return response.json();
  };
  const awaitState = (condition, ms) => eventually(getState, condition, ms);
  const command = () => fetch(origin + '/api/alarmseal/test-led', { method: 'POST' });
  const env = {
    ...process.env,
    HTTP_HOST: '127.0.0.1', HTTP_PORT: String(httpPort), MQTT_URL: url, MQTT_CA_FILE: caPath,
    MQTT_PROTOCOL_VERSION: String(connection.options.protocolVersion),
    MQTT_SERVER_PASSWORD: serverPassword, ALARMSEAL_HMAC_KEY_HEX: keyHex, ALARMSEAL_CREDENTIAL_SECRET: randomUUID(),
    DASHBOARD_USER: '', DASHBOARD_PASSWORD_HASH: '', NODE_RED_ADMIN_HASH: '', ALARMSEAL_MODE: 'demo',
    NODE_RED_USER_DIR: join(base, 'nodered'), ALARMSEAL_DB: database,
    STALE_MS: '10000', SUMMARY_TIMEOUT_MS: '3500', SYNC_TIMEOUT_MS: '1800', COMMAND_TIMEOUT_MS: '1700',
  };
  let server;
  let log = '';
  const stopServer = async () => {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  };
  const startServer = async () => {
    log = '';
    server = spawn(process.execPath, ['node_modules/node-red/red.js', '--settings', 'node-red/settings.js'], { cwd: root, env });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { log = (log + data).slice(-12000); });
    try { await awaitState(state => state.broker, 18000); }
    catch (error) { throw new Error(log, { cause: error }); }
  };
  t.after(stopServer);
  await startServer();
  function makeDevice(capacity = 20) {
    const device = new DeviceSimulator({ connection, key: decodeKey(keyHex), file: join(base, 'device.json'),
      sampleMs: 400, retryMs: 350, capacity });
    t.after(() => device.disconnect());
    return device;
  }
  return { origin, url, ca, devicePassword, serverPassword, getState, awaitState, command,
    startServer, stopServer, database, makeDevice, connection, mosquitto };
}

async function browserSetup(t, origin) {
  if (process.env.ALARMSEAL_CAPTURE !== '1') return null;
  const { chromium } = require('playwright-core');
  const executablePath = process.env.ALARMSEAL_BROWSER || undefined;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'msedge' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, locale: 'fr-FR', timezoneId: 'Africa/Casablanca' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error' && msg.text().includes('errorCaptured')) errors.push(msg.text()); });
  const open = async () => {
    const response = await page.goto(origin + '/dashboard/supervision', { waitUntil: 'domcontentloaded' });
    assert.equal(response.status(), 200);
    try { await page.locator('.alarmseal h1').waitFor({ timeout: 8500 }); }
    catch (error) { throw new Error('Dashboard : ' + errors.join(' | '), { cause: error }); }
  };
  await open();
  const directory = join(root, 'docs/captures');
  mkdirSync(directory, { recursive: true });
  return {
    page, open,
    async capture(file, selector, expected) {
      await eventually(() => page.locator(selector).innerText({ timeout: 1000 }), text => text.includes(expected), 6500);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: join(directory, file + '.png'), fullPage: true });
    },
    async captureDiagnostic() {
      const panel = page.locator('#diagnostic');
      await eventually(() => panel.innerText({ timeout: 1000 }), text => text.includes('Alerte prioritaire'));
      await panel.screenshot({ path: join(directory, '05-diagnostic-alerte-prioritaire.png') });
    },
    async mobile() {
      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await mobile.goto(origin + '/dashboard/supervision', { waitUntil: 'domcontentloaded' });
      await mobile.locator('.alarmseal h1').waitFor();
      assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390);
      assert.ok(await mobile.getByRole('button', { name: 'Tester le voyant' }).isVisible());
      assert.ok(await mobile.locator('.as-table-wrap').first().evaluate(el => el.scrollWidth > el.clientWidth));
      await mobile.getByRole('link', { name: 'Journal', exact: true }).click();
      assert.equal(await mobile.evaluate(() => location.hash), '#journal');
      await mobile.screenshot({ path: join(root, '.runtime/mobile-qa.png'), fullPage: true });
      await mobile.close();
    },
  };
}

test('Recette AlarmSeal · broker TLS, Node-RED, FlowFuse, SQLite et ESP32 logiciel', { timeout: 95000 }, async t => {
  const stack = await prepare(t);
  const view = await browserSetup(t, stack.origin);
  let device = stack.makeDevice();
  let original;

  await t.test('01 · Aller-retour MQTT, mesures nominales et LED logicielle pendant 3 s', async () => {
    await device.connect();
    const state = await stack.awaitState(s => s.connection === 'online');
    assert.equal(state.telemetry.temperature_deci_c, 400);
    assert.equal(state.telemetry.vibration_index, 20);
    assert.equal(state.telemetry.alarm_active, 0);
    if (!stack.mosquitto) {
      const duplicate = connect(stack.url, { ...stack.connection.options, reconnectPeriod: 0 });
      try {
        const [error] = await once(duplicate, 'error');
        assert.equal(error.code, 5);
      } finally { await duplicate.endAsync(true); }
    }
    const reply = once(device, 'command');
    if (view) await view.page.getByRole('button', { name: 'Tester le voyant' }).click();
    else assert.equal((await stack.command()).status, 202);
    const [result] = await Promise.race([reply, sleep(3500).then(() => assert.fail('Résultat LED absent'))]);
    assert.equal(result.status, 'test_lance');
    assert.ok(device.ledOn && device.ledUntil - Date.now() > 2600 && device.ledUntil - Date.now() <= 3000);
    await stack.awaitState(s => s.command?.status === 'test_lance');
    await sleep(1500);
    assert.equal(device.ledOn, true);
    await eventually(() => device.ledOn, led => !led, 2000);
    if (view) await view.capture('01-normal', '.as-linkbox', 'En ligne');
  });

  await t.test('02 · Hystérésis 69 → 71 → 68 → 70 → 65 et vibration indépendante', async () => {
    for (const value of [690, 710, 680, 700, 650]) await device.sample(value);
    const state = await stack.awaitState(s => s.counts.verified === 2);
    assert.deepEqual(state.events.map(e => [e.type, e.temperature_deci_c]), [['temp_clear', 650], ['temp_over', 710]]);
    await device.sample(400, 83);
    assert.equal(device.ledOn, true);
    await device.sample(400, 65);
    assert.equal(device.ledOn, true);
    await device.sample(400, 20);
    await stack.awaitState(s => s.counts.verified === 4 && s.telemetry.temperature_deci_c === 400);
    await eventually(() => device.state.queue.length, n => n === 0);
  });

  await t.test('03 · Coupure, dernière réception conservée et journal local à 80 °C', async () => {
    await device.disconnect();
    const before = await stack.getState();
    await device.sample(800);
    original = device.lastEvent;
    assert.equal(original.offline, true);
    assert.equal(original.temperature_deci_c, 800);
    assert.equal(device.ledOn, true);
    assert.equal(JSON.parse(readFileSync(device.file)).queue[0].seq, original.seq);
    const stale = await stack.awaitState(s => s.connection === 'stale', 12500);
    assert.equal(stale.telemetry.temperature_deci_c, 400);
    assert.equal(stale.telemetry.received_at, before.telemetry.received_at);
    assert.ok(Date.now() - stale.telemetry.received_at >= 10000);
    assert.equal(stale.can_command, false);
    assert.equal(stale.events.some(e => e.seq === original.seq), false);
    assert.equal((await stack.command()).status, 409);
    if (view) {
      await view.capture('02-perimee', '.as-linkbox', 'Périmée');
      assert.ok(await view.page.getByRole('button', { name: 'Tester le voyant' }).isDisabled());
    }
  });

  await t.test('04 · Reprise ordonnée, ACK après lecture SQLite et doublon sans nouvelle ligne', async () => {
    const persistedAtAck = [];
    const observe = msg => {
      const store = new Store(stack.database);
      try { persistedAtAck.push(store.eventAt(msg.seq)?.mac === msg.mac); } finally { store.db.close(); }
    };
    device.on('ack', observe);
    await device.connect();
    await stack.awaitState(s => s.connection === 'online' && s.events[0]?.seq === original.seq);
    await eventually(() => device.state.queue.length, n => n === 0);
    const duplicateAck = once(device, 'ack');
    await device.replayCopy(false, original);
    const [ack] = await Promise.race([duplicateAck, sleep(3000).then(() => assert.fail('ACK du doublon absent'))]);
    assert.equal(ack.seq, original.seq);
    assert.deepEqual(persistedAtAck, [true, true]);
    device.off('ack', observe);
    await device.sample(400);
    const updated = await stack.awaitState(s => s.telemetry.temperature_deci_c === 400);
    assert.equal(updated.events.filter(e => e.seq === original.seq).length, 1);
    assert.equal(updated.events.find(e => e.seq === original.seq).temperature_deci_c, 800);
    assert.equal(updated.events.find(e => e.seq === original.seq).offline, 1);
    if (view) await view.capture('03-reprise-verifiee', '#journal', 'Récupérée — Vérifiée');
    await eventually(() => device.state.queue.length, n => n === 0);
  });

  await t.test('05 · HMAC de la copie à 45 °C refusé, aucun ACK et original conservé', async () => {
    let acks = 0;
    const observer = () => { acks++; };
    device.on('ack', observer);
    await device.replayCopy(true, original);
    const state = await stack.awaitState(s => s.rejections.some(r => r.reason === 'hmac'));
    const rejected = state.rejections.find(r => r.reason === 'hmac');
    assert.equal(rejected.temperature_deci_c, 450);
    assert.equal(rejected.seq, original.seq);
    assert.equal(state.events.find(e => e.seq === original.seq).temperature_deci_c, 800);
    await sleep(250);
    assert.equal(acks, 0);
    device.off('ack', observer);
    assert.ok(!JSON.stringify(state).includes(original.mac));
    if (view) await view.capture('04-copie-rejetee', '.as-rejections', 'Intégrité non vérifiée — Rejetée');
  });

  await t.test('06 · Commande inconnue, priorité d’alerte et expiration sans réponse', async () => {
    const probe = connect(stack.url, { ...stack.connection.options, username: 'alarmseal-server',
      password: stack.serverPassword, reconnectPeriod: 0 });
    probe.on('error', () => {});
    try {
      await once(probe, 'connect');
      const unknown = once(device, 'command');
      await probe.publishAsync(PREFIX + 'command', JSON.stringify({ device_id: DEVICE, request_id: 'cmd-inconnue', action: 'inconnue' }), { qos: 1 });
      assert.equal((await unknown)[0].status, 'refusee');
      await device.sample(800);
      await stack.awaitState(s => s.telemetry.alarm_active === 1);
      assert.equal((await stack.command()).status, 202);
      await stack.awaitState(s => s.command?.status === 'alerte_prioritaire');
      assert.equal(device.ledOn, true);
      if (view) await view.captureDiagnostic();
      await device.sample(400);
      device.replyCommands = false;
      assert.equal((await stack.command()).status, 202);
      await stack.awaitState(s => s.command?.status === 'timeout', 3800);
      device.replyCommands = true;
      assert.equal((await fetch(stack.origin + '/api/alarmseal/test-led', { method: 'POST', headers: { Origin: 'http://autre.local' } })).status, 403);
    } finally { await probe.endAsync(true); }
  });

  await t.test('07 · Redémarrage du serveur et du dispositif avec alerte en attente', async () => {
    await eventually(() => device.state.queue.length, n => n === 0);
    await device.disconnect();
    await device.sample(800);
    const seq = device.lastEvent.seq;
    await stack.stopServer();
    await stack.startServer();
    const restarted = await stack.getState();
    assert.equal(restarted.events.find(e => e.seq === original.seq).temperature_deci_c, 800);
    device = stack.makeDevice();
    assert.equal(device.state.queue[0].seq, seq);
    assert.equal(device.ledOn, true);
    await device.connect();
    await stack.awaitState(s => s.connection === 'online' && s.events[0]?.seq === seq);
    await eventually(() => device.state.queue.length, n => n === 0);
  });

  await t.test('08 · Résumé signé, événement annoncé absent et reprise incomplète', async () => {
    await device.disconnect();
    await device.sample(400);
    device.withholdSeq = device.lastEvent.seq;
    await device.connect();
    const state = await stack.awaitState(s => s.connection === 'incomplete', 5500);
    assert.equal(state.sync.target, device.withholdSeq);
    assert.equal(state.sync.missing, 1);
    assert.equal(state.sync.reason, 'missing');
    assert.equal(state.dropped, 0);
    assert.equal(state.can_command, false);
    await device.disconnect();
    device.withholdSeq = null;
    await device.connect();
    await stack.awaitState(s => s.connection === 'online');
    await eventually(() => device.state.queue.length, n => n === 0);
  });

  await t.test('09 · File de 3, quatre transitions, trois écritures et une perte déclarée', async () => {
    await device.disconnect();
    device = stack.makeDevice(3);
    const first = device.state.seq + 1;
    for (const value of [800, 400, 800, 400]) await device.sample(value);
    assert.deepEqual(device.state.queue.map(e => e.seq), [first, first + 1, first + 2]);
    assert.equal(device.state.dropped, 1);
    await device.connect();
    const state = await stack.awaitState(s => s.connection === 'online' && s.dropped === 1);
    assert.equal(state.sync.missing, 0);
    assert.equal(state.events.filter(e => e.seq >= first).length, 3);
    assert.equal(state.telemetry.alarm_active, 0);
  });

  await t.test('10 · Mesure invalide, abonnement et publication ACL refusés, CA non approuvée', async () => {
    await device.sample(800);
    await stack.awaitState(s => s.telemetry.alarm_active === 1);
    await device.sample(null, 101);
    const state = await stack.awaitState(s => s.telemetry.temperature_valid === 0 && s.telemetry.vibration_valid === 0);
    assert.equal(state.telemetry.temperature_deci_c, null);
    assert.equal(state.telemetry.vibration_index, null);
    assert.equal(state.telemetry.alarm_active, 1);
    if (!stack.mosquitto) await device.disconnect();
    const forbidden = connect(stack.url, { ...stack.connection.options, protocolVersion: stack.mosquitto ? 5 : 4, reconnectPeriod: 0 });
    forbidden.on('error', () => {});
    let delivered = false;
    const observe = result => { if (result.request_id === 'acl-probe') delivered = true; };
    device.on('command', observe);
    try {
      await once(forbidden, 'connect');
      const bogusCommand = JSON.stringify({ device_id: DEVICE, request_id: 'acl-probe', action: 'test_led' });
      if (stack.mosquitto) {
        // Les ACL Mosquitto 2.0 filtrent la livraison même lorsqu’un filtre est enregistré.
        let readable = false;
        forbidden.on('message', () => { readable = true; });
        await forbidden.subscribeAsync(PREFIX + 'events', { qos: 1 });
        await device.sample(400);
        await stack.awaitState(s => s.events[0]?.type === 'temp_clear');
        const denial = await forbidden.publishAsync(PREFIX + 'command', bogusCommand, { qos: 1 })
          .catch(error => ({ reasonCode: error.code }));
        assert.equal(denial.reasonCode, 135);
        await sleep(250);
        assert.equal(readable, false);
      } else {
        await assert.rejects(forbidden.subscribeAsync(PREFIX + 'events'), error => error.packet?.granted?.[0] === 128);
        await forbidden.subscribeAsync(PREFIX + 'command');
        forbidden.on('message', () => { delivered = true; });
        const closed = once(forbidden, 'close');
        forbidden.publish(PREFIX + 'command', bogusCommand, { qos: 1 });
        await Promise.race([closed, sleep(2100).then(() => assert.fail('La publication hors ACL n’a pas fermé le client'))]);
      }
      assert.equal(delivered, false);
    } finally { device.off('command', observe); await forbidden.endAsync(true); }
    const untrusted = connect(stack.url, { ...stack.connection.options, ca: undefined, reconnectPeriod: 0 });
    const error = await once(untrusted, 'error');
    assert.match(error[0].code, /CERT|VERIFY|ISSUER/);
    await untrusted.endAsync(true);
    const anonymous = connect(stack.url, { ...stack.connection.options, username: undefined, password: undefined, reconnectPeriod: 0 });
    const [authError] = await once(anonymous, 'error');
    assert.match(authError.message, /auth|credential|password/i);
    await anonymous.endAsync(true);
    if (view) await view.mobile();
  });
});
