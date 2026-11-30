'use strict';

const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const folder = join(__dirname, '../node-red');
const tab = 'alarmseal';
const nodes = [{ id: tab, type: 'tab', label: 'AlarmSeal · supervision MQTT', disabled: false, info:
  'Contrat MQTT sur TLS, vérification HMAC et journal SQLite. Les identifiants et les clés proviennent de l’environnement.' }];
const add = (id, type, x, y, params = {}, wires = []) => nodes.push({ id, type, z: tab, x, y, ...params, wires });
const note = (id, name, info, x, y) => add(id, 'comment', x, y, { name, info });
const fn = (id, name, body, x, y, wires) => add(id, 'function', x, y, {
  name, func: "const service = global.get('alarmseal');\n" + body, outputs: wires.length, initialize: '', finalize: '', libs: [],
}, wires);
const state = 'dashboard-state';
const mqtt = 'mqtt-transport';

note('note-mqtt', '1 · Entrée MQTT', 'Abonnements exacts aux quatre topics du moteur. Les profils TLS vérifient le nom et le certificat. Le profil public-demo utilise le broker de démonstration.', 145, 60);
add(mqtt, 'alarmseal-mqtt', 145, 110, { name: 'MQTT · moteur-01' }, [['decode'], ['broker-status']]);
fn('decode', 'Topic et JSON', `
const input = service.decode(msg.topic, msg.payload, msg.retained);
if (!input) return null;
const routes = ['telemetry', 'events', 'sync/summary', 'command/result'];
return routes.map(route => route === input.type ? { payload: input.data } : null);`, 370, 110,
[['telemetry'], ['event-auth'], ['summary'], ['command-result']]);
fn('broker-status', 'État du broker', 'service.broker = msg.payload;\nreturn {};', 380, 170, [[state]]);

note('note-telemetry', '2 · Télémétrie et nouvelle session', 'Contrôle des unités, plages et booléens. Une nouvelle session déclenche une demande de reprise.', 220, 230);
fn('telemetry', 'Valider et stocker la télémétrie', `
const outbound = service.receiveTelemetry(msg.payload);
return [outbound ?? null, {}];`, 280, 280, [[mqtt], [state]]);

note('note-events', '3 · Événement, HMAC et commit', 'Authentifier avant de contrôler l’ordre. Le HMAC est vérifié à temps constant. SQLite confirme par commit avant la publication de l’ACK.', 210, 340);
fn('event-auth', 'Valider et vérifier HMAC', `
const event = service.verifyEvent(msg.payload);
return event ? [{ payload: event }, null] : [null, {}];`, 250, 390, [['event-store'], [state]]);
fn('event-store', 'Séquence et commit SQLite', `
service.tick();
const outbound = service.storeEvent(msg.payload);
service.checkSync();
return [outbound ?? null, {}];`, 550, 390, [['ack'], [state]]);
fn('ack', 'ACK applicatif', 'return msg;', 820, 390, [[mqtt]]);

note('note-resume', '4 · Reprise et délais', 'Corrélation et vérification du résumé. Contrôle du dernier numéro et du dernier HMAC. Une minuterie rend les délais indépendants du trafic MQTT.', 180, 455);
fn('summary', 'Vérifier le résumé et le dernier code', 'service.receiveSummary(msg.payload);\nreturn {};', 275, 500, [[state]]);
add('timer', 'inject', 215, 550, {
  name: 'Minuterie serveur · 1 s', props: [], repeat: '1', crontab: '', once: true, onceDelay: 0.2, topic: '',
}, [['timer-handler']]);
fn('timer-handler', 'Évaluer les échéances', 'service.tick();\nreturn {};', 505, 550, [[state]]);

note('note-command', '5 · Diagnostic et corrélation', 'La commande est créée uniquement lorsque la liaison est exploitable. Le résultat est corrélé à une demande en attente.', 190, 620);
add('led-http', 'http in', 230, 670, { name: 'Bouton Tester le voyant', url: '/api/alarmseal/test-led', method: 'post', upload: false }, [['led-command']]);
fn('led-command', 'Créer la demande LED', `
const result = service.requestCommand();
msg.statusCode = result.statusCode;
msg.payload = result.body;
msg.headers = { 'Cache-Control': 'no-store' };
return [result.outbound ?? null, msg, {}];`, 515, 670, [[mqtt], ['api-response'], [state]]);
fn('command-result', 'Corréler le résultat ESP32', 'service.receiveResult(msg.payload);\nreturn {};', 265, 725, [[state]]);

note('note-dashboard', '6 · État public et erreurs', 'L’interface reçoit un instantané sans aucune clé ni aucun code HMAC. Une erreur de stockage interrompt le chemin vers MQTT.', 205, 790);
fn(state, 'Publier l’état du dashboard', 'return { payload: service.snapshot() };', 550, 835, [['supervision-ui']]);
add('supervision-ui', 'ui-template', 830, 835, {
  name: 'Supervision du moteur', group: 'full-panel', page: '', ui: '', order: 1, width: '12', height: '0',
  head: '', format: readFileSync(join(folder, 'supervision.vue'), 'utf8'), storeOutMessages: false,
  passthru: false, resendOnRefresh: true, templateScope: 'local', className: '',
}, [[]]);
add('state-http', 'http in', 215, 890, { name: 'Lire l’état public', url: '/api/alarmseal/state', method: 'get', upload: false }, [['state-api']]);
fn('state-api', 'Instantané sans secrets', `
msg.headers = { 'Cache-Control': 'no-store' };
msg.payload = service.snapshot();
return msg;`, 510, 890, [['api-response']]);
add('api-response', 'http response', 819, 890, { name: 'Réponse JSON', statusCode: '', headers: {} });
add('catch', 'catch', 225, 950, { name: 'Erreurs du traitement', scope: null, uncaught: false }, [['log-error']]);
fn('log-error', 'Journal technique sans données MQTT', `
node.warn('Traitement interrompu dans ' + (msg.error?.source?.name || 'un nœud AlarmSeal'));
if (!msg.req || !msg.res) return null;
msg.statusCode = 503;
msg.payload = { error: 'service_indisponible' };
return msg;`, 540, 950, [['api-response']]);

nodes.push(
  { id: 'alarmseal-ui', type: 'ui-base', name: 'AlarmSeal', path: '/dashboard', includeClientData: false,
    showPathInSidebar: false, navigationStyle: 'none', titleBarStyle: 'hidden', headerContent: 'none' },
  { id: 'supervision-page', type: 'ui-page', name: 'Supervision', ui: 'alarmseal-ui', path: '/supervision', icon: 'monitor-dashboard',
    layout: 'grid', theme: 'alarmseal-theme', breakpoints: [{ name: 'Tous écrans', px: '0', cols: '12' }],
    order: 1, className: '', visible: true, disabled: false },
  { id: 'full-panel', type: 'ui-group', name: 'Supervision', page: 'supervision-page', width: '12', height: '1',
    order: 1, showTitle: false, className: '', visible: true, disabled: false, groupType: 'default' },
  { id: 'alarmseal-theme', type: 'ui-theme', name: 'AlarmSeal', colors: { surface: '#ffffff', primary: '#5068ff',
    bgPage: '#f4f5f7', groupBg: '#f4f5f7', groupOutline: '#f4f5f7' },
    sizes: { density: 'default', pagePadding: '0px', groupGap: '0px', groupBorderRadius: '0px', widgetGap: '0px' } },
);
writeFileSync(join(folder, 'flows.json'), JSON.stringify(nodes, null, 2) + '\n');
