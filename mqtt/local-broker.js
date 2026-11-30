'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');
const { createServer } = require('node:tls');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const aedes = require('aedes');
const { root, required } = require('../node-red/lib/config');
const { TOPICS } = require('../node-red/lib/contract');

function startBroker({ dir = join(root, '.runtime/tls'), port = 8883,
  devicePassword = required('MQTT_DEVICE_PASSWORD'), serverPassword = required('MQTT_SERVER_PASSWORD') } = {}) {
  const hash = password => createHash('sha256').update(password).digest();
  const accounts = new Map([
    ['alarmseal-device', { digest: hash(devicePassword), read: TOPICS.server, write: TOPICS.device }],
    ['alarmseal-server', { digest: hash(serverPassword), read: TOPICS.device, write: TOPICS.server }],
  ]);
  if (devicePassword === serverPassword) throw new Error('Les deux secrets MQTT doivent être distincts.');
  const broker = aedes({ queueLimit: 128 });
  let activeDevice;
  broker.authenticate = (client, username, password, callback) => {
    const account = accounts.get(username);
    if (!account || !password || !timingSafeEqual(hash(password), account.digest)) return callback(null, false);
    if (username === 'alarmseal-device') {
      // Le contrat vise un seul moteur. Une reconnexion MQTT du même client reste possible.
      if (activeDevice && !activeDevice.closed && activeDevice.id !== client.id) return callback(null, false);
      activeDevice = client;
      client.conn.once('close', () => {
        if (activeDevice === client) activeDevice = undefined;
      });
    }
    client.permissions = account;
    callback(null, true);
  };
  broker.authorizeSubscribe = (client, subscription, callback) => {
    callback(null, client.permissions.read.includes(subscription.topic) ? subscription : null);
  };
  broker.authorizePublish = (client, packet, callback) => {
    const allowed = !client || (!packet.retain && packet.payload.length <= 4096 &&
      client.permissions.write.includes(packet.topic));
    callback(allowed ? null : new Error('Publication refusée'));
  };
  broker.authorizeForward = (client, packet) => client.permissions.read.includes(packet.topic) ? packet : null;
  const server = createServer({
    key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')), minVersion: 'TLSv1.2',
  }, broker.handle);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({
        port: server.address().port,
        close: () => new Promise(done => {
          server.close();
          broker.close(done);
        }),
      });
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.MQTT_LOCAL_PORT ?? new URL(process.env.MQTT_URL ?? 'mqtts://127.0.0.1:8883').port);
  startBroker({ port }).then(broker => {
    console.log(`Broker MQTT TLS local sur 127.0.0.1:${broker.port}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => broker.close());
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { startBroker };
