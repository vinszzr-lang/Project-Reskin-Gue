const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const zlib = require('zlib');
const db = require('../database/db');
const config = require('../config/app.config');
const { isPortInUse } = require('../config/ports.config');
const analyticsService = require('./analytics.service');

// In-memory active process map: websiteId -> { childProcess, staticServer, startedAt, restartCount }
const activeProcesses = new Map();

/**
 * Ensure website log directory exists
 */
function getWebsiteLogPaths(websiteName) {
  const logDir = path.join(config.LOGS_DIR, 'websites', websiteName);
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  return {
    accessLog: path.join(logDir, 'access.log'),
    errorLog: path.join(logDir, 'error.log')
  };
}

/**
 * Append message to website log file
 */
function appendLog(filePath, message) {
  const timestamp = new Date().toISOString();
  const formatted = `[${timestamp}] ${message}\n`;
  try {
    fs.appendFileSync(filePath, formatted);
  } catch (err) {
    console.error(`[ProcessManager] Failed to write log to ${filePath}:`, err.message);
  }
}

/**
 * Start an HTML website using an embedded HTTP static server
 */
function startHtmlSite(website) {
  return new Promise((resolve, reject) => {
    const publicPath = path.join(website.root_path, 'public');
    const targetDir = fs.existsSync(publicPath) ? publicPath : website.root_path;
    const { accessLog, errorLog } = getWebsiteLogPaths(website.name);

    appendLog(accessLog, `Starting HTML static server on 127.0.0.1:${website.port} serving ${targetDir}`);

    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css',
      '.js': 'application/javascript',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.txt': 'text/plain',
      '.webp': 'image/webp',
      '.woff2': 'font/woff2'
    };

    const server = http.createServer((req, res) => {
      const startTime = Date.now();
      const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
      const userAgent = req.headers['user-agent'] || '';
      const urlPath = req.url.split('?')[0];
      let safePath = path.normalize(path.join(targetDir, urlPath));

      const finishHit = (statusCode, bytesSent) => {
        const latency = Date.now() - startTime;
        analyticsService.recordHit({
          websiteId: website.id,
          path: urlPath,
          statusCode,
          responseTimeMs: latency,
          bytesSent,
          userAgent,
          ip: clientIp
        });
      };

      // Path traversal security check
      if (!safePath.startsWith(targetDir)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('403 Forbidden');
        appendLog(errorLog, `Blocked traversal attempt: ${req.url}`);
        finishHit(403, 13);
        return;
      }

      fs.stat(safePath, (err, stats) => {
        if (err || !stats) {
          // If directory, try index.html
          safePath = path.join(safePath, 'index.html');
          if (!fs.existsSync(safePath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('404 Not Found');
            appendLog(accessLog, `404 Not Found: ${req.url}`);
            finishHit(404, 13);
            return;
          }
        } else if (stats.isDirectory()) {
          safePath = path.join(safePath, 'index.html');
          if (!fs.existsSync(safePath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('404 Not Found - Missing index.html');
            finishHit(404, 30);
            return;
          }
        }

        const ext = path.extname(safePath).toLowerCase();
        const contentType = mimeTypes[ext] || 'application/octet-stream';
        const isCompressible = /^(text\/|application\/(javascript|json)|image\/svg\+xml)/i.test(contentType);
        const acceptEncoding = req.headers['accept-encoding'] || '';

        fs.readFile(safePath, (readErr, content) => {
          if (readErr) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('500 Internal Server Error');
            appendLog(errorLog, `Error reading file ${safePath}: ${readErr.message}`);
            finishHit(500, 25);
          } else {
            // Apply In-Memory Gzip Compression if client supports it
            if (isCompressible && content.length > 512 && acceptEncoding.includes('gzip')) {
              zlib.gzip(content, (gzipErr, gzipped) => {
                if (!gzipErr && gzipped) {
                  res.writeHead(200, {
                    'Content-Type': contentType,
                    'Content-Encoding': 'gzip',
                    'Vary': 'Accept-Encoding',
                    'Content-Length': gzipped.length
                  });
                  res.end(gzipped);
                  appendLog(accessLog, `${req.method} ${req.url} 200 (gzip ${content.length} -> ${gzipped.length} bytes)`);
                  finishHit(200, gzipped.length);
                  return;
                }
                // Fallback uncompressed
                res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length });
                res.end(content);
                appendLog(accessLog, `${req.method} ${req.url} 200`);
                finishHit(200, content.length);
              });
            } else {
              res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length });
              res.end(content);
              appendLog(accessLog, `${req.method} ${req.url} 200`);
              finishHit(200, content.length);
            }
          }
        });
      });
    });

    server.once('error', (err) => {
      appendLog(errorLog, `Static server error: ${err.message}`);
      reject(err);
    });

    server.listen(website.port, '0.0.0.0', () => {
      appendLog(accessLog, `Static server listening on 0.0.0.0:${website.port}`);
      activeProcesses.set(website.id, {
        staticServer: server,
        type: 'html',
        startedAt: new Date()
      });
      resolve({ pid: process.pid, port: website.port });
    });
  });
}

/**
 * Start a Node, Python, or PHP application child process
 */
function startChildProcess(website) {
  return new Promise((resolve, reject) => {
    const { accessLog, errorLog } = getWebsiteLogPaths(website.name);
    let command = '';
    let args = [];
    let cwd = website.root_path;

    // Parse custom environment variables if present
    let customEnv = {};
    if (website.env_vars) {
      try {
        customEnv = JSON.parse(website.env_vars);
      } catch (e) {
        // ignore parse error
      }
    }

    let runtimePathPrefix = '';
    const env = {
      ...process.env,
      PORT: String(website.port),
      HOST: '0.0.0.0',
      ...customEnv
    };

    if (website.type === 'node') {
      const version = String(website.node_version || 'system');
      // Termux uses Android/Bionic Node builds. Optional aliases node20/node22/...
      // must be installed as Android-compatible executables by the device owner.
      command = 'node';
      if (version !== 'system') {
        const alias = `node${version}`;
        let resolved;
        try { resolved = execFileSync('which', [alias], { encoding: 'utf8', env: process.env }).trim(); }
        catch (_) { throw new Error(`Node.js ${version} belum tersedia. Pasang binary Android/Termux bernama ${alias}, atau pilih System Node.js.`); }
        if (!resolved) throw new Error(`Executable ${alias} tidak ditemukan di PATH Termux.`);
        const runtimeBin = path.join(website.root_path, '.panel-runtime', 'bin');
        fs.mkdirSync(runtimeBin, { recursive: true });
        const nodeLink = path.join(runtimeBin, 'node');
        try { fs.rmSync(nodeLink, { force: true }); } catch (_) {}
        fs.symlinkSync(resolved, nodeLink);
        runtimePathPrefix = runtimeBin;
      }
      const customCommand = String(website.start_command || '').trim();
      if (customCommand) {
        command = process.env.SHELL || '/data/data/com.termux/files/usr/bin/sh';
        args = ['-lc', customCommand];
      } else {
        // Pterodactyl-style startup: package.json controls the app.
        // Prefer npm start when scripts.start exists; otherwise use package.json main.
        const packagePath = path.join(website.root_path, 'package.json');
        let pkg = {};
        if (fs.existsSync(packagePath)) {
          try { pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')); }
          catch (e) { throw new Error(`package.json tidak valid: ${e.message}`); }
        }
        const mainFile = (pkg.main && String(pkg.main).trim()) || website.entry_file || 'index.js';
        const resolvedMain = path.resolve(website.root_path, mainFile);
        if (!resolvedMain.startsWith(path.resolve(website.root_path) + path.sep) && resolvedMain !== path.resolve(website.root_path)) {
          throw new Error('Field main pada package.json harus menunjuk file di dalam folder project.');
        }
        if (!fs.existsSync(resolvedMain)) throw new Error(`Main file tidak ditemukan: ${mainFile}. Periksa package.json -> main.`);
        command = 'node';
        args = [mainFile];
      }
    } else if (website.type === 'python') {
      command = 'python';
      const entry = website.entry_file || 'app.py';
      // Check if entry contains uvicorn / fastapi syntax
      if (entry.includes(':app') || entry.includes('main:app')) {
        args = ['-m', 'uvicorn', entry, '--host', '0.0.0.0', '--port', String(website.port)];
      } else {
        args = [entry];
      }
    } else if (website.type === 'php') {
      command = 'php';
      const publicDir = fs.existsSync(path.join(website.root_path, 'public'))
        ? 'public'
        : '.';
      args = ['-S', `0.0.0.0:${website.port}`, '-t', publicDir];
    } else {
      return reject(new Error(`Unsupported application type: ${website.type}`));
    }

    if (website.type !== 'node' && website.start_command && String(website.start_command).trim()) {
      command = process.env.SHELL || '/data/data/com.termux/files/usr/bin/sh';
      args = ['-lc', String(website.start_command).trim()];
    }

    if (runtimePathPrefix) env.PATH = `${runtimePathPrefix}:${env.PATH || ''}`;

    appendLog(accessLog, `[BOT PROCESS] ${command} ${args.join(' ')} (project=${website.name})`);

    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (!child.pid) {
      const err = new Error(`Failed to spawn ${website.name}`);
      appendLog(errorLog, err.message);
      return reject(err);
    }

    // Write stdout to accessLog
    child.stdout.on('data', (data) => {
      appendLog(accessLog, data.toString().trim());
    });

    // Write stderr to errorLog
    child.stderr.on('data', (data) => {
      appendLog(errorLog, data.toString().trim());
    });

    child.on('error', async (err) => {
      appendLog(errorLog, `Process error: ${err.message}`);
      await db.run('UPDATE websites SET status = "error", pid = NULL WHERE id = ?', [website.id]);
      activeProcesses.delete(website.id);
    });

    child.on('exit', async (code, signal) => {
      appendLog(accessLog, `Process exited with code ${code}, signal ${signal}`);
      await db.run('UPDATE websites SET status = "stopped", pid = NULL WHERE id = ?', [website.id]);
      activeProcesses.delete(website.id);
    });

    activeProcesses.set(website.id, {
      childProcess: child,
      type: website.type,
      startedAt: new Date()
    });

    resolve({ pid: child.pid, port: website.port });
  });
}

/**
 * Start a website by ID
 */
async function startWebsite(websiteId) {
  const website = await db.get('SELECT * FROM websites WHERE id = ?', [websiteId]);
  if (!website) {
    throw new Error('Website not found');
  }

  if (activeProcesses.has(website.id)) {
    return { success: true, message: 'Website already running', status: 'running', port: website.port };
  }

  try {
    let result;
    if (website.type === 'html') {
      result = await startHtmlSite(website);
    } else {
      if (website.type === 'node') {
        const packagePath = path.join(website.root_path, 'package.json');
        const modulesPath = path.join(website.root_path, 'node_modules');
        if (fs.existsSync(packagePath) && !fs.existsSync(modulesPath)) {
          const { accessLog, errorLog } = getWebsiteLogPaths(website.name);
          appendLog(accessLog, '[SYSTEM] node_modules belum ada; menjalankan npm install otomatis...');
          try {
            const output = execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: website.root_path, encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
            if (output) appendLog(accessLog, output);
            appendLog(accessLog, '[SYSTEM] npm install selesai.');
          } catch (installErr) {
            appendLog(errorLog, `[SYSTEM] npm install gagal: ${installErr.message}`);
            throw new Error(`npm install gagal: ${installErr.message}`);
          }
        }
      }
      result = await startChildProcess(website);
    }

    await db.run(
      'UPDATE websites SET status = "running", pid = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [result.pid, website.id]
    );

    return {
      success: true,
      status: 'running',
      pid: result.pid,
      port: website.port
    };
  } catch (err) {
    await db.run(
      'UPDATE websites SET status = "error", pid = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [website.id]
    );
    throw err;
  }
}

/**
 * Stop a website by ID
 */
async function stopWebsite(websiteId) {
  const website = await db.get('SELECT * FROM websites WHERE id = ?', [websiteId]);
  if (!website) {
    throw new Error('Website not found');
  }

  const active = activeProcesses.get(website.id);
  const { accessLog } = getWebsiteLogPaths(website.name);

  if (active) {
    if (active.staticServer) {
      await new Promise((res) => active.staticServer.close(res));
    } else if (active.childProcess) {
      try {
        active.childProcess.kill('SIGTERM');
      } catch (e) {
        active.childProcess.kill('SIGKILL');
      }
    }
    activeProcesses.delete(website.id);
    appendLog(accessLog, `Website stopped by user`);
  }

  // Ensure orphan process on site port is cleaned up on Linux/Android
  if (website.port && (process.platform === 'linux' || process.platform === 'android')) {
    try {
      const { exec } = require('child_process');
      exec(`fuser -k ${website.port}/tcp 2>/dev/null || true`);
    } catch (_) {}
  }

  await db.run(
    'UPDATE websites SET status = "stopped", pid = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [website.id]
  );

  return { success: true, status: 'stopped' };
}

/**
 * Restart a website
 */
async function restartWebsite(websiteId) {
  try {
    await stopWebsite(websiteId);
  } catch (err) {
    // ignore if not running
  }
  // Short pause before starting again
  await new Promise((res) => setTimeout(res, 500));
  return startWebsite(websiteId);
}

/**
 * Check and refresh real-time process statuses
 */
async function refreshAllStatuses() {
  const websites = await db.all('SELECT * FROM websites');
  for (const site of websites) {
    const isInMemory = activeProcesses.has(site.id);
    let portActive = false;
    if (site.port) {
      portActive = await isPortInUse(site.port);
    }

    if (!isInMemory && site.status === 'running' && !portActive) {
      await db.run('UPDATE websites SET status = "stopped", pid = NULL WHERE id = ?', [site.id]);
    }
  }
}

/**
 * Autostart all enabled websites (called on panel boot)
 */
async function autostartWebsites() {
  const sitesToStart = await db.all('SELECT * FROM websites WHERE autostart = 1');
  console.log(`[ProcessManager] Autostarting ${sitesToStart.length} websites...`);

  for (const site of sitesToStart) {
    try {
      await startWebsite(site.id);
      console.log(`[ProcessManager] Started ${site.name} on :${site.port}`);
    } catch (err) {
      console.error(`[ProcessManager] Failed to autostart ${site.name}:`, err.message);
    }
  }
}

module.exports = {
  startWebsite,
  stopWebsite,
  restartWebsite,
  refreshAllStatuses,
  autostartWebsites,
  getWebsiteLogPaths
};
