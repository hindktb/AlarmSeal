'use strict';

const mqtt = require('mqtt');
const { mqttConfig } = require('../lib/config');
const { TOPICS } = require('../lib/contract');

module.exports = function register(RED) {
  function Transport(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const { url, options } = mqttConfig('server');
    const transport = url.startsWith('mqtts:') ? 'MQTT TLS' : 'MQTT public';
    const client = mqtt.connect(url, { ...options, resubscribe: false, queueQoSZero: false, reconnectPeriod: 1000 });
    let ready = false;
    function status(connected) {
      ready = connected;
      node.status({ fill: connected ? 'green' : 'grey', shape: connected ? 'dot' : 'ring',
        text: connected ? `${transport} connecté` : 'MQTT indisponible' });
      node.send([null, { payload: connected }]);
    }
    client.on('connect', () => {
      client.subscribe(TOPICS.device, { qos: 1 }, (error, grants) => {
        if (error || grants?.length !== TOPICS.device.length || grants.some(grant => grant.qos > 2)) {
          node.error('Souscriptions MQTT indisponibles. Vérifier les ACL du compte serveur.');
          client.stream.destroy();
          return;
        }
        status(true);
      });
    });
    client.on('close', () => status(false));
    client.on('error', error => {
      node.warn(`${transport} : ${error.code ?? 'connexion refusée'}`);
      if (ready) status(false);
    });
    client.on('message', (topic, payload, packet) => node.send([{ topic, payload, retained: packet.retain }, null]));
    node.on('input', (msg, send, done) => {
      if (!TOPICS.server.includes(msg.topic) || !ready || !client.connected) return done(new Error('Publication MQTT indisponible'));
      client.publish(msg.topic, JSON.stringify(msg.payload), { qos: 1, retain: false }, error => done(error));
    });
    node.on('close', (removed, done) => client.end(true, done));
  }

  RED.nodes.registerType('alarmseal-mqtt', Transport);
};
