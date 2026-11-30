'use strict';

const { join, resolve } = require('node:path');
const { mkdirSync } = require('node:fs');
const { timingSafeEqual } = require('node:crypto');
const { compareSync } = require('bcryptjs');
const { root, required, number, supervisorConfig } = require('./lib/config');
const { Store } = require('./lib/store');
const { Supervisor } = require('./lib/supervisor');

const config = supervisorConfig();
const supervisor = new Supervisor({ ...config, store: new Store(config.database) });
const userDir = resolve(root, process.env.NODE_RED_USER_DIR ?? '.runtime/nodered');
mkdirSync(userDir, { recursive: true });

const adminHash = process.env.NODE_RED_ADMIN_HASH;
const dashboardUser = process.env.DASHBOARD_USER;
const dashboardHash = process.env.DASHBOARD_PASSWORD_HASH;
const host = process.env.HTTP_HOST ?? '127.0.0.1';
if (!!dashboardUser !== !!dashboardHash ||
  (!['localhost', '127.0.0.1', '::1'].includes(host) && !dashboardHash && process.env.ALARMSEAL_CONTAINER !== '1')) {
  throw new Error('Renseigner DASHBOARD_USER et DASHBOARD_PASSWORD_HASH pour une écoute hors loopback.');
}

function authorized(headers) {
  if (!dashboardHash) return true;
  const auth = headers.authorization ?? '';
  if (!auth.startsWith('Basic ') || auth.length > 512) return false;
  const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 1) return false;
  const user = Buffer.from(decoded.slice(0, colon));
  const expected = Buffer.from(dashboardUser);
  return user.length === expected.length && timingSafeEqual(user, expected) &&
    compareSync(decoded.slice(colon + 1), dashboardHash);
}

function authorizeHttp(req, res, next) {
  if (authorized(req.headers)) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="AlarmSeal"');
  res.status(401).end();
}

function originAllowed(headers) {
  if (!headers.origin) return true;
  const origin = process.env.DASHBOARD_ORIGIN;
  return origin ? headers.origin === origin :
    [`http://${headers.host}`, `https://${headers.host}`].includes(headers.origin);
}

module.exports = {
  uiHost: host,
  uiPort: number('HTTP_PORT', 1880, 65535),
  userDir,
  flowFile: join(__dirname, 'flows.json'),
  nodesDir: join(__dirname, 'nodes'),
  credentialSecret: required('ALARMSEAL_CREDENTIAL_SECRET'),
  httpAdminRoot: adminHash ? '/admin' : false,
  disableEditor: !adminHash,
  adminAuth: adminHash ? { type: 'credentials', users: [{ username: 'admin', password: adminHash, permissions: '*' }] } : undefined,
  httpNodeMiddleware(req, res, next) {
    if (req.method === 'POST' && !originAllowed(req.headers)) return res.status(403).end();
    authorizeHttp(req, res, next);
  },
  dashboard: {
    middleware: authorizeHttp,
    ioMiddleware(socket, next) {
      if (authorized(socket.handshake.headers) && originAllowed(socket.handshake.headers)) return next();
      next(new Error('Accès refusé'));
    },
  },
  functionGlobalContext: { alarmseal: supervisor },
  exportGlobalContextKeys: false,
};
