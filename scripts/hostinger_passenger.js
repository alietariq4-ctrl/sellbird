const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const APP_DIR = process.env.LEADGEN_APP_DIR || path.resolve(__dirname, '..', 'public_html');
const DATA_HOME = process.env.SELLBIRD_HOME || path.resolve(__dirname, '..', '..', '..', 'leadgen-home');
const PYTHON_BIN = process.env.LEADGEN_PYTHON_BIN || path.resolve(__dirname, '..', '..', '..', 'leadgen-venv', 'bin', 'python');
const LOG_FILE = path.join(__dirname, 'tmp', 'backend.log');

let pyPort = null;
let pyReady = false;
let pyProc = null;
let starting = null;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function checkHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function ensureBackend() {
  if (pyReady && pyProc && pyPort) return pyPort;
  if (starting) return starting;

  starting = (async () => {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.mkdirSync(path.join(DATA_HOME, 'data'), { recursive: true });
    pyPort = await getFreePort();
    const logFd = fs.openSync(LOG_FILE, 'a');
    const env = Object.assign({}, process.env, {
      SELLBIRD_HOME: DATA_HOME,
      LEADGEN_CLOUD: '1',
      SELLBIRD_CLOUD: '1',
      LEADGEN_CLOUD_DATA_STATE: '1',
      PUBLIC_URL: process.env.PUBLIC_URL || 'https://leadgen.inspiretechnology.org',
      LEADGEN_ALLOWED_HOSTS: process.env.LEADGEN_ALLOWED_HOSTS || 'leadgen.inspiretechnology.org,www.leadgen.inspiretechnology.org',
      PYTHONUNBUFFERED: '1',
    });
    pyProc = spawn(
      PYTHON_BIN,
      [
        '-m', 'uvicorn', 'asgi:app',
        '--host', '127.0.0.1',
        '--port', String(pyPort),
        '--proxy-headers',
        '--forwarded-allow-ips=127.0.0.1',
      ],
      { cwd: APP_DIR, env, stdio: ['ignore', logFd, logFd] }
    );
    try { fs.closeSync(logFd); } catch {}
    pyProc.on('exit', () => {
      pyReady = false;
      pyProc = null;
      pyPort = null;
    });

    for (let i = 0; i < 120; i++) {
      if (!pyProc) throw new Error('Backend exited early — check tmp/backend.log');
      if (await checkHealth(pyPort)) {
        pyReady = true;
        return pyPort;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('Backend startup timeout');
  })().finally(() => {
    starting = null;
  });

  return starting;
}

const server = http.createServer(async (req, res) => {
  try {
    const port = await ensureBackend();
    const headers = Object.assign({}, req.headers);
    if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'https';
    if (!headers['x-forwarded-host'] && headers.host) headers['x-forwarded-host'] = headers.host;
    delete headers['accept-encoding'];

    const proxyReq = http.request(
      { host: '127.0.0.1', port, method: req.method, path: req.url, headers },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Upstream error: ' + err.message);
    });
    req.pipe(proxyReq);
  } catch (err) {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('LeadGen startup error: ' + err.message);
  }
});

function shutdown() {
  if (pyProc) {
    try { pyProc.kill('SIGTERM'); } catch {}
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(process.env.PORT || 3000, '127.0.0.1', () => {
  ensureBackend().catch((e) => console.error('Boot error:', e));
});
