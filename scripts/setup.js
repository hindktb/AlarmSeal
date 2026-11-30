'use strict';

const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { pbkdf2Sync, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { parseEnv } = require('node:util');
const { root, required } = require('../node-red/lib/config');

function provisionTls(directory, { wokwi = false } = {}) {
  const names = ['ca.pem', 'server.pem', 'server.key'];
  if (names.every(name => existsSync(join(directory, name)))) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const config = join(directory, 'openssl.cnf');
  writeFileSync(config, `
[req]
distinguished_name = dn
[dn]
[ca_ext]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[server_ext]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost,DNS:mosquitto,IP:127.0.0.1${wokwi ? ',DNS:host.wokwi.internal' : ''}
`, { mode: 0o600 });
  const openssl = (...args) => execFileSync(process.env.OPENSSL_BIN ?? 'openssl', args, {
    cwd: directory, stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    openssl('req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
      '-subj', '/CN=AlarmSeal Local CA', '-extensions', 'ca_ext', '-keyout', 'ca.key', '-out', 'ca.pem');
    openssl('req', '-config', config, '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
      '-keyout', 'server.key', '-out', 'server.csr');
    openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial',
      `0x${randomBytes(12).toString('hex')}`, '-days', '365', '-extfile', config, '-extensions', 'server_ext', '-out', 'server.pem');
    chmodSync(join(directory, 'server.key'), 0o600);
  } catch (error) {
    for (const name of names) rmSync(join(directory, name), { force: true });
    throw new Error(`Génération TLS impossible. Vérifier OpenSSL (OPENSSL_BIN) et le dossier local. ${error.message}`);
  } finally {
    for (const name of ['ca.key', 'server.csr', 'openssl.cnf']) rmSync(join(directory, name), { force: true });
  }
}

function provisionPasswords(file, devicePassword, serverPassword) {
  if (devicePassword === serverPassword || [devicePassword, serverPassword].some(p => p.length < 20 || /[\r\n\0]/.test(p))) {
    throw new Error('Configurer deux mots de passe MQTT distincts de 20 caractères ou plus.');
  }
  const entries = [['alarmseal-device', devicePassword], ['alarmseal-server', serverPassword]];
  const iterations = 220000;
  const lines = entries.map(([user, password]) => {
    const salt = randomBytes(12);
    const hash = pbkdf2Sync(password, salt, iterations, 64, 'sha512');
    return `${user}:$7$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
  });
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
}

function setup(name) {
  const vscode = name === 'wokwi-local';
  const wokwi = name === 'wokwi' || vscode;
  const emqx = name === 'emqx';
  const publicDemo = name === 'public-demo';
  const profile = join(root, '.runtime', name);
  const envPath = join(name ? profile : root, '.env');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  if (!existsSync(envPath)) {
    const generate = (source, name) => source.replace(`${name}=\n`, `${name}=${randomBytes(32).toString('hex')}\n`);
    const template = publicDemo ? '.env.public-demo.example' : emqx ? '.env.emqx.example' : '.env.example';
    let example = readFileSync(join(root, template), 'utf8').replace(/\r\n/g, '\n');
    if (wokwi) {
      example = example.replace('ALARMSEAL_MODE=demo', 'ALARMSEAL_MODE=real')
        .replace('MQTT_CA_FILE=.runtime/tls/ca.pem', `MQTT_CA_FILE=.runtime/${name}/tls/ca.pem`) +
        `ALARMSEAL_DB=.runtime/${name}/alarmseal.sqlite\n`;
    }
    const secrets = ['ALARMSEAL_CREDENTIAL_SECRET'];
    if (!publicDemo) secrets.push('ALARMSEAL_HMAC_KEY_HEX');
    if (!emqx && !publicDemo) secrets.push('MQTT_DEVICE_PASSWORD', 'MQTT_SERVER_PASSWORD');
    const env = secrets.reduce(generate, example);
    writeFileSync(envPath, env, { flag: 'wx', mode: 0o600 });
  }
  if (publicDemo) {
    console.log('Profil HiveMQ prêt dans .runtime/public-demo/.env. Renseigner ALARMSEAL_PUBLIC_DEMO_HMAC_TEXT.');
    return;
  }
  if (emqx) {
    console.log('Profil EMQX prêt dans .runtime/emqx/.env. Renseigner le broker et son mot de passe, puis placer la CA dans .runtime/emqx/ca.pem.');
    return;
  }
  const directory = join(profile, 'tls');
  provisionTls(directory, { wokwi });
  if (vscode) {
    const include = join(root, name, 'include');
    const header = join(include, 'secrets.h');
    mkdirSync(include, { recursive: true });
    if (!existsSync(header)) {
      const env = parseEnv(readFileSync(envPath, 'utf8'));
      const ca = readFileSync(join(directory, 'ca.pem'), 'utf8').trim();
      writeFileSync(header, [
        '#pragma once',
        '#define WIFI_SSID "Wokwi-GUEST"',
        '#define WIFI_PASSWORD ""',
        '#define MQTT_HOST "host.wokwi.internal"',
        '#define MQTT_PORT 8883',
        '#define MQTT_USER "alarmseal-device"',
        `#define MQTT_PASS "${env.MQTT_DEVICE_PASSWORD}"`,
        `#define HMAC_SECRET "${env.ALARMSEAL_HMAC_KEY_HEX}"`,
        'static const char* MQTT_ROOT_CA = R"ALARMSEAL_CA(',
        ca,
        ')ALARMSEAL_CA";',
        '',
      ].join('\n'), { flag: 'wx', mode: 0o600 });
    }
    console.log('Profil Wokwi pour VS Code prêt. Identifiants générés dans wokwi-local/include/secrets.h.');
  } else if (wokwi) {
    console.log('Profil Wokwi prêt dans .runtime/wokwi. Certificat public de la CA dans .runtime/wokwi/tls/ca.pem.');
  } else {
    process.loadEnvFile(envPath);
    provisionPasswords(join(directory, 'passwords'), required('MQTT_DEVICE_PASSWORD'), required('MQTT_SERVER_PASSWORD'));
    console.log('Configuration créée dans .env et .runtime/tls.');
  }
}

if (require.main === module) {
  const name = process.argv[2] ?? '';
  try {
    if (!['', 'wokwi', 'wokwi-local', 'emqx', 'public-demo'].includes(name)) throw new Error('Profil de configuration inconnu.');
    setup(name);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { provisionTls, provisionPasswords };
