'use strict';

const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createInterface } = require('node:readline');
const mqtt = require('mqtt');
const { root, getMode, mqttConfig, required } = require('../node-red/lib/config');
const {
  DEVICE, PREFIX, ZERO_MAC, TOPICS, eventText, summaryText, sign, parse,
  decodeKey, isId, temperature, vibration,
} = require('../node-red/lib/contract');

class DeviceSimulator extends EventEmitter {
  constructor({ connection, key, file, capacity = 20, sampleMs = 2000, retryMs = 1200, logger = () => {} }) {
    super();
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) throw new Error('Capacité attendue de 1 à 20.');
    Object.assign(this, { connection, key, file, capacity, sampleMs, retryMs, logger });
    this.state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {
      seq: 0, mac: ZERO_MAC, queue: [], dropped: 0, tempAlarm: false, vibAlarm: false,
      temperature: 400, vibration: 20,
    };
    this.ledUntil = 0;
    this.ready = false;
    this.replaying = false;
    this.replyCommands = true;
    this.summarize = true;
    this.withholdSeq = null;
    this.lastEvent = this.state.queue.at(-1) ?? null;
  }

  persist() {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = this.file + '.tmp';
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600, flush: true });
    renameSync(temp, this.file);
  }

  get alarmActive() { return this.state.tempAlarm || this.state.vibAlarm; }
  get ledOn() { return this.alarmActive || Date.now() < this.ledUntil; }

  publish(relative, payload) {
    if (!this.ready) return Promise.reject(new Error('Le simulateur est hors ligne.'));
    return this.client.publishAsync(PREFIX + relative, JSON.stringify({ device_id: DEVICE, ...payload }), {
      qos: 1, retain: false,
    });
  }

  async connect() {
    if (this.client) throw new Error('Le simulateur a déjà une connexion.');
    const { url, options } = this.connection;
    const client = mqtt.connect(url, { ...options, reconnectPeriod: 1000, resubscribe: false, queueQoSZero: false });
    this.client = client;
    client.on('error', error => this.logger(`MQTT : ${error.code ?? error.message}`));
    const connected = new Promise((resolve, reject) => {
      const onError = error => reject(error);
      client.once('error', onError);
      client.on('connect', async () => {
        try {
          const grants = await client.subscribeAsync(TOPICS.server, { qos: 1 });
          if (grants.length !== TOPICS.server.length || grants.some(grant => grant.qos > 2)) {
            throw new Error('Droits de souscription insuffisants.');
          }
          this.ready = true;
          this.linkSession = randomUUID();
          this.replaying = false;
          await this.telemetry();
          this.logger(`MQTT connecté · session ${this.linkSession}`);
          client.off('error', onError);
          resolve();
        } catch (error) {
          reject(error);
          this.logger(error.message);
        }
      });
    });
    client.on('close', () => { this.ready = false; this.replaying = false; this.inFlight = null; });
    client.on('message', (topic, raw, packet) => {
      if (!packet.retain) this.receive(topic.slice(PREFIX.length), parse(raw)).catch(error => this.logger(error.message));
    });
    const timer = setTimeout(() => {
      if (!this.ready) client.emit('error', new Error('Délai de connexion MQTT dépassé.'));
    }, options.connectTimeout ?? 4000);
    try {
      await connected;
      this.sampleTimer = setInterval(() => {
        if (this.ready) this.telemetry().catch(error => this.logger(error.message));
      }, this.sampleMs);
      this.retryTimer = setInterval(() => this.flush().catch(error => this.logger(error.message)), this.retryMs);
    } catch (error) {
      await this.disconnect();
      throw error;
    } finally { clearTimeout(timer); }
  }

  async disconnect() {
    clearInterval(this.sampleTimer);
    clearInterval(this.retryTimer);
    this.ready = false;
    this.replaying = false;
    this.inFlight = null;
    if (this.client) {
      const client = this.client;
      this.client = null;
      await client.endAsync(true);
      this.logger('Liaison coupée');
    }
  }

  telemetry() {
    const m = this.state;
    return this.publish('telemetry', {
      link_session: this.linkSession, temperature_deci_c: m.temperature, vibration_index: m.vibration,
      temperature_valid: m.temperature !== null, vibration_valid: m.vibration !== null, alarm_active: this.alarmActive,
    });
  }

  async sample(temp = this.state.temperature, vib = this.state.vibration) {
    const m = this.state;
    const previous = { ...m, queue: [...m.queue] };
    m.temperature = temperature(temp) ? temp : null;
    m.vibration = vibration(vib) ? vib : null;
    const transitions = [];
    if (m.temperature !== null) {
      m.tempAlarm = m.tempAlarm ? m.temperature > 650 : m.temperature >= 700;
      if (m.tempAlarm !== previous.tempAlarm) transitions.push(m.tempAlarm ? 'temp_over' : 'temp_clear');
    }
    if (m.vibration !== null) {
      m.vibAlarm = m.vibAlarm ? m.vibration > 60 : m.vibration >= 70;
      if (m.vibAlarm !== previous.vibAlarm) transitions.push(m.vibAlarm ? 'vib_over' : 'vib_clear');
    }
    const recorded = [];
    for (const type of transitions) {
      if (m.queue.length >= this.capacity) {
        m.dropped++;
        this.logger(`Journal plein · transition ${type} perdue · total ${m.dropped}`);
        continue;
      }
      const event = {
        device_id: DEVICE, seq: m.seq + 1, type, temperature_deci_c: m.temperature,
        vibration_index: m.vibration, offline: !this.ready, prev_mac: m.mac,
      };
      event.mac = sign(this.key, eventText(event));
      m.seq = event.seq;
      m.mac = event.mac;
      m.queue.push(event);
      recorded.push(event);
    }
    try { this.persist(); } catch (error) { this.state = previous; throw error; }
    for (const event of recorded) {
      this.lastEvent = event;
      this.logger(`Événement ${event.seq} · ${event.type} · ${event.temperature_deci_c === null ? 'mesure invalide' :
        event.temperature_deci_c / 10 + ' °C'} · ${event.offline ? 'hors ligne' : 'en ligne'}`);
    }
    if (this.ready) {
      await this.telemetry();
      await this.flush(false);
    }
  }

  async flush(resend = true) {
    const event = this.state.queue[0];
    if (!this.ready || !this.replaying || !event || event.seq === this.withholdSeq ||
      (!resend && this.inFlight === event.seq)) return;
    this.inFlight = event.seq;
    await this.publish('events', event);
  }

  async receive(topic, message) {
    if (message?.device_id !== DEVICE) return;
    if (topic === 'sync/request' && isId(message.request_id) && this.summarize) {
      const m = this.state;
      const summary = { device_id: DEVICE, request_id: message.request_id, last_seq: m.seq,
        pending: m.queue.length, dropped: m.dropped, last_mac: m.mac };
      await this.publish('sync/summary', { ...summary, mac: sign(this.key, summaryText(summary)) });
      this.replaying = true;
      await this.flush(false);
    }
    if (topic === 'ack') {
      this.emit('ack', message);
      const event = this.state.queue[0];
      if (!event || message.seq !== event.seq || message.mac !== event.mac) return;
      this.state.queue.shift();
      try { this.persist(); } catch (error) { this.state.queue.unshift(event); throw error; }
      this.inFlight = null;
      this.logger(`ACK applicatif reçu · événement ${message.seq}`);
      await this.flush(false);
    }
    if (topic === 'command' && isId(message.request_id) && this.replyCommands) {
      let status = 'refusee';
      if (message.action === 'test_led') {
        if (this.alarmActive) status = 'alerte_prioritaire';
        else {
          this.ledUntil = Date.now() + 3000;
          status = 'test_lance';
        }
      }
      await this.publish('command/result', { request_id: message.request_id, status });
      this.emit('command', { request_id: message.request_id, status });
      this.logger(`Commande ${message.action} · ${status}`);
    }
  }

  replayCopy(modified = false, event = this.lastEvent) {
    if (!event) throw new Error('Aucun événement à republier.');
    return this.publish('events', modified ? { ...event, temperature_deci_c: 450 } : event);
  }
}

async function run() {
  if (getMode() !== 'demo') throw new Error('Le simulateur est réservé à ALARMSEAL_MODE=demo.');
  const file = resolve(root, process.env.SIM_STATE ?? '.runtime/demo/device.json');
  const device = new DeviceSimulator({
    connection: mqttConfig('device'), key: decodeKey(required('ALARMSEAL_HMAC_KEY_HEX')), file,
    capacity: Number(process.env.SIM_CAPACITY ?? 20), logger: console.log,
  });
  const abort = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort());
  await device.connect();
  try {
    if (process.argv[2] === 'demo') {
      const wait = ms => sleep(ms, undefined, { signal: abort.signal });
      await device.sample(400, 20);
      console.log('Situation normale · 12 s pour tester le voyant dans le dashboard.');
      await wait(12000);
      await device.disconnect();
      await device.sample(800);
      const original = device.lastEvent;
      console.log('Surchauffe hors ligne · voyant du simulateur allumé · attente 13 s.');
      await wait(13000);
      await device.connect();
      await wait(2000);
      await device.sample(400);
      if (original?.offline && original.temperature_deci_c === 800 &&
          !device.state.queue.some(event => event.seq === original.seq)) {
        console.log('Original à 80 °C vérifié après reprise · température courante revenue à 40 °C.');
        await wait(8000);
        await device.replayCopy(false, original);
        await device.replayCopy(true, original);
        console.log('Doublon et copie à 45 °C envoyés. Ctrl+C pour arrêter.');
      } else {
        throw new Error('L’ACK de la surchauffe de démo manque. Vérifier que serveur et appareil utilisent les journaux correspondants.');
      }
      await new Promise(resolve => {
        if (abort.signal.aborted) resolve();
        else abort.signal.addEventListener('abort', resolve, { once: true });
      });
    } else {
      const actions = {
        normal: () => device.sample(400, 20), chaud: () => device.sample(800), vibration: () => device.sample(undefined, 85),
        invalide: () => device.sample(null, null), couper: () => device.disconnect(), relier: () => device.connect(),
        doublon: () => device.replayCopy(), copie: () => device.replayCopy(true),
        incomplet: () => { device.withholdSeq = device.state.queue[0]?.seq ?? device.state.seq + 1; },
        complet: () => { device.withholdSeq = null; return device.flush(); },
        etat: () => console.log(`Voyant ${device.ledOn ? 'allumé' : 'éteint'} · file ${device.state.queue.length} · pertes ${device.state.dropped}`),
      };
      const terminal = createInterface({ input: process.stdin, output: process.stdout, signal: abort.signal });
      console.log(`Commandes · ${Object.keys(actions).join(', ')} · quitter`);
      for await (const line of terminal) {
        const name = line.trim().toLowerCase();
        if (name === 'quitter') break;
        const action = Object.hasOwn(actions, name) ? actions[name] : null;
        if (!action) { console.log('Commande inconnue.'); continue; }
        try { await action(); } catch (error) { console.log(error.message); }
      }
      terminal.close();
    }
  } finally { await device.disconnect(); }
}

if (require.main === module) run().catch(error => {
  if (error.name !== 'AbortError') { console.error(error.message); process.exitCode = 1; }
});

module.exports = { DeviceSimulator };
