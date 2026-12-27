'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CHAOXING_ORIGIN_RE, createBankEngine } = require('./shared-bank');

const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10000;
const EXCHANGE_PATH = '/v1/bank/exchange';

function safeTokenEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadOrCreateBridgeConfig(root, options = {}) {
  const configFile = path.join(root, 'bridge-config.json');
  let config = null;
  if (fs.existsSync(configFile)) {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw) &&
        typeof raw.token === 'string' && raw.token.length >= 32 &&
        (raw.port === undefined || (Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535))) {
      config = { port: raw.port || 0, token: raw.token };
    }
  }
  if (!config) {
    config = {
      port: Number.isInteger(options.port) ? options.port : 0,
      token: options.token || crypto.randomBytes(32).toString('hex')
    };
  } else {
    if (Number.isInteger(options.port)) config.port = options.port;
    if (typeof options.token === 'string' && options.token.length >= 32) config.token = options.token;
  }
  return { configFile, config };
}

function saveBridgeConfig(configFile, config) {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const temp = configFile + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify({ port: config.port, token: config.token }, null, 2) + '\n', { mode: 0o600 });
    if (process.platform === 'win32') {
      // Windows 不执行 POSIX mode；只给当前用户显式文件访问权。
      const identity = execFileSync('whoami.exe', [], { encoding:'utf8', windowsHide:true }).trim();
      execFileSync('icacls.exe', [temp, '/inheritance:r', '/grant:r', identity + ':(F)'], { stdio:'ignore', windowsHide:true });
    }
    fs.renameSync(temp, configFile);
  } catch (err) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    throw err;
  }
}

function sendJson(res, statusCode, body) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(text);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let settled = false;

    const fail = (status, code) => {
      if (settled) return;
      settled = true;
      reject({ status, code });
    };

    const timer = setTimeout(() => {
      fail(408, 'request_timeout');
      req.destroy();
    }, REQUEST_TIMEOUT_MS);

    req.on('data', chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        clearTimeout(timer);
        fail(413, 'payload_too_large');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject({ status: 400, code: 'invalid_json' });
      }
    });
    req.on('error', () => {
      clearTimeout(timer);
      fail(400, 'read_error');
    });
  });
}

async function startBankBridge(root, engine, options = {}) {
  const bankEngine = engine || createBankEngine(root);
  const { configFile, config } = loadOrCreateBridgeConfig(root, options);
  const maxBodyBytes = Number.isInteger(options.maxBodyBytes) ? options.maxBodyBytes : MAX_BODY_BYTES;
  let actualPort = 0;
  let serial = Promise.resolve();

  const server = http.createServer((req, res) => {
    const expectedHost = '127.0.0.1:' + actualPort;
    if (req.headers.host !== expectedHost) {
      sendJson(res, 403, { error: 'invalid_host' });
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined && !CHAOXING_ORIGIN_RE.test(origin)) {
      sendJson(res, 403, { error: 'invalid_origin' });
      return;
    }

    const url = req.url || '';
    if (url !== EXCHANGE_PATH) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || !safeTokenEqual(auth.slice(7), config.token)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)) {
      sendJson(res, 415, { error: 'unsupported_media_type' });
      return;
    }

    readJsonBody(req, maxBodyBytes).then(payload => {
      // 所有修改串行进入同一个 engine 实例。
      serial = serial.then(() => {
        const result = bankEngine.exchangeV1(payload);
        if (result.error) {
          sendJson(res, 400, { error: result.error });
        } else {
          sendJson(res, 200, result);
        }
      }).catch(() => {
        if (!res.writableEnded) sendJson(res, 500, { error: 'storage_error' });
      });
    }).catch(err => {
      if (!res.writableEnded) {
        sendJson(res, err && err.status ? err.status : 400, { error: err && err.code ? err.code : 'bad_request' });
      }
    });
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;

  await new Promise((resolve, reject) => {
    server.once('error', err => {
      if (err && err.code === 'EADDRINUSE') {
        reject(new Error('本地同步端口已被占用，同步桥未启动'));
      } else {
        reject(err);
      }
    });
    server.listen(config.port, '127.0.0.1', () => {
      actualPort = server.address().port;
      resolve();
    });
  });

  config.port = actualPort;
  try { saveBridgeConfig(configFile, config); }
  catch (err) { await new Promise(resolve => server.close(resolve)); throw err; }

  return {
    port: actualPort,
    token: config.token,
    configFile,
    engine: bankEngine,
    close: () => new Promise(resolve => server.close(() => resolve()))
  };
}

module.exports = {
  EXCHANGE_PATH,
  MAX_BODY_BYTES,
  startBankBridge
};
