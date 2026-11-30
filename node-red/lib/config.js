'use strict';

const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { decodeKey } = require('./contract');

const root = resolve(__dirname, '../..');
const envFile = resolve(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} absent. Pour la démo locale, lancer npm run setup.`);
  return value;
}

function number(name, fallback, max = 3_600_000) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} hors plage.`);
  return value;
}

function getMode() {
  const mode = process.env.ALARMSEAL_MODE ?? 'demo';
  if (!['demo', 'real', 'public-demo'].includes(mode)) throw new Error('ALARMSEAL_MODE doit valoir demo, real ou public-demo.');
  return mode;
}

function mqttConfig(role) {
  const url = process.env.MQTT_URL ?? 'mqtts://127.0.0.1:8883';
  const parsed = new URL(url);
  if (parsed.username || parsed.password ||
    !['', '/'].includes(parsed.pathname) || parsed.search || parsed.hash) {
    throw new Error('MQTT_URL doit être une adresse de broker sans identifiants ni chemin.');
  }
  const options = { protocolVersion: Number(process.env.MQTT_PROTOCOL_VERSION ?? 4),
    connectTimeout: 4000, keepalive: 15, clean: true };
  if (getMode() === 'public-demo') {
    if (parsed.protocol !== 'mqtt:' || parsed.hostname !== 'broker.hivemq.com' || (parsed.port || '1883') !== '1883') {
      throw new Error('Le profil public-demo utilise mqtt://broker.hivemq.com:1883.');
    }
    return { url, options };
  }
  if (parsed.protocol !== 'mqtts:') {
    throw new Error('Ce profil exige une adresse mqtts:// avec vérification du certificat.');
  }
  const caFile = process.env.MQTT_CA_FILE ?? '.runtime/tls/ca.pem';
  return {
    url,
    options: {
      ...options,
      username: role === 'device' ? 'alarmseal-device' : 'alarmseal-server',
      password: required(role === 'device' ? 'MQTT_DEVICE_PASSWORD' : 'MQTT_SERVER_PASSWORD'),
      ca: caFile === 'system' ? undefined : readFileSync(resolve(root, caFile)),
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
  };
}

function supervisorConfig() {
  const mode = getMode();
  const key = mode === 'public-demo'
    ? Buffer.from(required('ALARMSEAL_PUBLIC_DEMO_HMAC_TEXT'), 'utf8') : decodeKey(required('ALARMSEAL_HMAC_KEY_HEX'));
  return {
    mode, key,
    database: resolve(root, process.env.ALARMSEAL_DB ?? `.runtime/${mode}/alarmseal.sqlite`),
    staleMs: number('STALE_MS', 10000), summaryMs: number('SUMMARY_TIMEOUT_MS', 15000),
    syncMs: number('SYNC_TIMEOUT_MS', 15000), commandMs: number('COMMAND_TIMEOUT_MS', 5000),
  };
}

module.exports = { root, required, number, getMode, mqttConfig, supervisorConfig };
