const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP_DIR = process.env.LEADGEN_APP_DIR || path.resolve(__dirname, '..', 'public_html');
const DATA_HOME = process.env.SELLBIRD_HOME || path.resolve(__dirname, '..', '..', '..', 'leadgen-home');
const PYTHON_BIN = process.env.LEADGEN_PYTHON_BIN || path.resolve(__dirname, '..', '..', '..', 'leadgen-venv', 'bin', 'python');
const SOCK_DIR = process.env.LEADGEN_SOCK_DIR || path.join(os.homedir(), 'tmp');
const LOG_FILE = path.join(__dirname, 'tmp', 'backend.log');

let pySock = null;
let pyReady = false;
let pyProc = null;
let starting = null;
let lastHealthErr = '';

function cleanupSocket(sockPath) {
  if (!sockPath) return;
  try { fs.unlinkSync(sockPath); } catch {}
}

function checkHealth(sockPath) {
  return new Promise((resolve) => {
    const req = http.get(
      { socketPath: sockPath, path: '/health', headers: { Host: 'localhost' }, timeout: 1000 },
      (res) => {
        res.resume();
        if (res.statusCode === 200) {
          lastHealthErr = '';
          resolve(true);
        } else {
          lastHealthErr = 'HTTP ' + res.statusCode;
          resolve(false);
        }
      }
    );
    req.on('error', (err) => {
      lastHealthErr = err.code || err.message || 'connect error';
      resolve(false);
    });
    req.on('timeout', () => {
      lastHealthErr = 'timeout';
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureBackend() {
  if (pyReady && pyProc && pySock) return pySock;
  if (starting) return starting;

  starting = (async () => {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.mkdirSync(path.join(DATA_HOME, 'data'), { recursive: true });
    fs.mkdirSync(SOCK_DIR, { recursive: true });

    const sockPath = path.join(SOCK_DIR, 'lg-' + process.pid + '.sock');
    cleanupSocket(sockPath);
    pySock = sockPath;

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
        '--uds', sockPath,
        '--proxy-headers',
        '--forwarded-allow-ips=*',
      ],
      { cwd: APP_DIR, env, stdio: ['ignore', logFd, logFd] }
    );
    try { fs.closeSync(logFd); } catch {}

    pyProc.on('exit', () => {
      pyReady = false;
      pyProc = null;
      cleanupSocket(pySock);
      pySock = null;
    });

    for (let i = 0; i < 120; i++) {
      if (!pyProc) throw new Error('Backend exited early — check tmp/backend.log');
      if (await checkHealth(sockPath)) {
        pyReady = true;
        return sockPath;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('Backend startup timeout (' + (lastHealthErr || 'no response') + ')');
  })().finally(() => {
    starting = null;
  });

  return starting;
}

const server = http.createServer(async (req, res) => {
  try {
    const sockPath = await ensureBackend();
    const headers = Object.assign({}, req.headers);
    if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'https';
    if (!headers['x-forwarded-host'] && headers.host) headers['x-forwarded-host'] = headers.host;
    delete headers['accept-encoding'];

    const proxyReq = http.request(
      { socketPath: sockPath, method: req.method, path: req.url, headers },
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
  cleanupSocket(pySock);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(process.env.PORT || 3000, () => {
  ensureBackend().catch((e) => console.error('Boot error:', e));
});
