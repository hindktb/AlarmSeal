'use strict';

const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { root, getMode, mqttConfig, supervisorConfig } = require('../node-red/lib/config');
const { startBroker } = require('../mqtt/local-broker');

async function start() {
  supervisorConfig();
  const { url } = mqttConfig('server');
  const endpoint = new URL(url);
  const profile = process.argv[2] ?? '';
  const wokwi = ['wokwi', 'wokwi-local'].includes(profile);
  if (!['localhost', '127.0.0.1'].includes(endpoint.hostname)) {
    throw new Error('Pour un broker externe, lancer npm run server.');
  }
  if (getMode() !== (wokwi ? 'real' : 'demo')) {
    throw new Error('Utiliser npm start pour la démo ou le script de démarrage correspondant au profil Wokwi.');
  }
  if (process.env.MQTT_PROTOCOL_VERSION && process.env.MQTT_PROTOCOL_VERSION !== '4') {
    throw new Error('Le broker local utilise MQTT 3.1.1. Utiliser MQTT_PROTOCOL_VERSION=4.');
  }
  const dir = join(root, '.runtime', wokwi ? profile : '', 'tls');
  const broker = await startBroker({ dir, port: Number(endpoint.port || 8883) });
  console.log(`Broker MQTT TLS local sur 127.0.0.1:${broker.port}`);
  const server = spawn(process.execPath, [join(root, 'node_modules/node-red/red.js'), '--settings', join(root, 'node-red/settings.js')],
    { cwd: root, stdio: 'inherit' });
  server.on('error', error => { console.error(error.message); process.exitCode = 1; broker.close(); });
  server.on('exit', code => { process.exitCode = code ?? 0; broker.close(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.kill());
}

start().catch(error => { console.error(error.message); process.exitCode = 1; });
