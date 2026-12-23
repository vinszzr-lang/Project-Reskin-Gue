const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PROJECTS_DIR = path.join(ROOT_DIR, 'projects');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const MAX_LOG_LINES = 400;

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PROJECTS_DIR, { recursive: true });

// Helpers
function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function getConfig() {
  return readJson(CONFIG_FILE, {
    admin: null,
    sessionSecret: crypto.randomBytes(32).toString('hex')
  });
}

function saveConfig(cfg) {
  writeJson(CONFIG_FILE, cfg);
}

function getProjects() {
  return readJson(PROJECTS_FILE, []);
}

function saveProjects(list) {
  writeJson(PROJECTS_FILE, list);
}

function getLocalIPs() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        results.push({ name, address: net.address });
      }
    }
  }
  return results;
}

// Ensure persistent session secret
let config = getConfig();
if (!fs.existsSync(CONFIG_FILE)) {
  saveConfig(config);
}

const sessionMiddleware = session({
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 24 * 7 // 7 days
  }
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(sessionMiddleware);

// Share session with Socket.IO
io.engine.use(sessionMiddleware);

// Runtime state for processes
// Map<projectId, { proc, status, pid, startedAt, logs: string[], manualStop: boolean }>
const runtimes = new Map();

function ensureRuntime(id) {
  if (!runtimes.has(id)) {
    runtimes.set(id, {
      proc: null,
      status: 'offline',
      pid: null,
      startedAt: null,
      logs: [],
      manualStop: false
    });
  }
  return runtimes.get(id);
}

function appendLog(id, text, stream = 'stdout') {
  const rt = ensureRuntime(id);
  const lines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const entry = { ts: Date.now(), stream, text: lines };
  rt.logs.push(entry);
  if (rt.logs.length > MAX_LOG_LINES) {
    rt.logs.splice(0, rt.logs.length - MAX_LOG_LINES);
  }
  io.to(`project:${id}`).emit('log', { projectId: id, ...entry });
}

function emitStatus(id) {
  const rt = ensureRuntime(id);
  const payload = {
    projectId: id,
    status: rt.status,
    pid: rt.pid,
    startedAt: rt.startedAt
  };
  io.to(`project:${id}`).emit('status', payload);
  io.emit('status-summary', payload);
}

function getProjectDir(project) {
  return path.join(PROJECTS_DIR, project.id);
}

function runShellCommand(project, command, onDone) {
  const rt = ensureRuntime(project.id);
  const cwd = getProjectDir(project);
  fs.mkdirSync(cwd, { recursive: true });

  const child = spawn(command, {
    cwd,
    shell: true,
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      TERM: 'dumb'
    }
  });

  rt.proc = child;
  rt.pid = child.pid;
  rt.startedAt = Date.now();
  emitStatus(project.id);

  child.stdout.on('data', (chunk) => appendLog(project.id, chunk.toString('utf8'), 'stdout'));
  child.stderr.on('data', (chunk) => appendLog(project.id, chunk.toString('utf8'), 'stderr'));

  child.on('error', (err) => {
    appendLog(project.id, `[PANEL ERROR] ${err.message}\n`, 'system');
  });

  child.on('close', (code, signal) => {
    rt.proc = null;
    rt.pid = null;
    rt.startedAt = null;
    if (onDone) {
      onDone(code, signal);
    }
  });
}

function startProject(projectId) {
  const projects = getProjects();
  const project = projects.find((p) => p.id === projectId);
  if (!project) return { ok: false, error: 'Project tidak ditemukan' };

  const rt = ensureRuntime(projectId);
  if (rt.proc) return { ok: false, error: 'Project sudah berjalan' };

  rt.manualStop = false;
  const cwd = getProjectDir(project);
  fs.mkdirSync(cwd, { recursive: true });

  const pkgPath = path.join(cwd, 'package.json');
  const nodeModulesPath = path.join(cwd, 'node_modules');
  const startCmd = (project.startCommand || 'npm start').trim();
  const shouldAutoInstall = project.autoInstall !== false && fs.existsSync(pkgPath) && !fs.existsSync(nodeModulesPath);

  const launchMain = () => {
    if (rt.manualStop) {
      rt.status = 'offline';
      emitStatus(projectId);
      return;
    }
    rt.status = 'running';
    appendLog(projectId, `[PANEL] Menjalankan: ${startCmd}\n`, 'system');
    emitStatus(projectId);

    runShellCommand(project, startCmd, (code, signal) => {
      rt.status = 'offline';
      appendLog(
        projectId,
        `\n[PANEL] Proses berhenti (code: ${code ?? 'null'}, signal: ${signal ?? 'null'})\n`,
        'system'
      );
      emitStatus(projectId);
    });
  };

  if (shouldAutoInstall) {
    rt.status = 'installing';
    appendLog(projectId, `[PANEL] package.json ditemukan & node_modules belum ada.\n[PANEL] Otomatis menjalankan: npm install ...\n`, 'system');
    emitStatus(projectId);

    runShellCommand(project, 'npm install --no-audit --no-fund', (code) => {
      if (rt.manualStop) {
        rt.status = 'offline';
        appendLog(projectId, `[PANEL] Instalasi dibatalkan.\n`, 'system');
        emitStatus(projectId);
        return;
      }
      if (code === 0) {
        appendLog(projectId, `[PANEL] npm install selesai!\n`, 'system');
        launchMain();
      } else {
        rt.status = 'offline';
        appendLog(projectId, `[PANEL] npm install gagal (code: ${code}).\n`, 'system');
        emitStatus(projectId);
      }
    });
  } else {
    launchMain();
  }

  return { ok: true };
}

function stopProject(projectId, callback) {
  const rt = ensureRuntime(projectId);
  rt.manualStop = true;
  if (!rt.proc) {
    rt.status = 'offline';
    rt.pid = null;
    rt.startedAt = null;
    emitStatus(projectId);
    if (callback) callback();
    return { ok: true, alreadyStopped: true };
  }

  rt.status = 'stopping';
  emitStatus(projectId);
  appendLog(projectId, `[PANEL] Menghentikan proses (PID: ${rt.pid})...\n`, 'system');

  const proc = rt.proc;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    if (callback) callback();
  };

  proc.once('close', done);

  try {
    proc.kill('SIGTERM');
  } catch {
    done();
    return { ok: true };
  }

  setTimeout(() => {
    if (!finished && rt.proc) {
      appendLog(projectId, `[PANEL] Force kill (SIGKILL)...\n`, 'system');
      try {
        rt.proc.kill('SIGKILL');
      } catch {}
      done();
    }
  }, 4000);

  return { ok: true };
}

// Auth middleware
function isSetupDone() {
  const cfg = getConfig();
  return !!(cfg.admin && cfg.admin.username && cfg.admin.passwordHash);
}

function requireAuth(req, res, next) {
  if (!isSetupDone()) {
    return res.status(403).json({ error: 'Setup admin belum selesai', setupRequired: true });
  }
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Page routes
app.get('/', (req, res) => {
  if (!isSetupDone()) return res.redirect('/setup.html');
  if (!req.session || !req.session.user) return res.redirect('/login.html');
  res.sendFile(path.join(ROOT_DIR, 'public', 'index.html'));
});

app.get('/setup.html', (req, res) => {
  if (isSetupDone()) return res.redirect('/login.html');
  res.sendFile(path.join(ROOT_DIR, 'public', 'setup.html'));
});

app.get('/login.html', (req, res) => {
  if (!isSetupDone()) return res.redirect('/setup.html');
  if (req.session && req.session.user) return res.redirect('/');
  res.sendFile(path.join(ROOT_DIR, 'public', 'login.html'));
});

app.use(express.static(path.join(ROOT_DIR, 'public')));

// Auth API
app.get('/api/status', (req, res) => {
  res.json({
    setupDone: isSetupDone(),
    authenticated: !!(req.session && req.session.user),
    user: req.session?.user || null,
    nodeVersion: process.version,
    ips: getLocalIPs(),
    port: PORT
  });
});

app.post('/api/setup', async (req, res) => {
  if (isSetupDone()) {
    return res.status(400).json({ error: 'Admin sudah dibuat sebelumnya.' });
  }
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (username.length < 3) {
    return res.status(400).json({ error: 'Username minimal 3 karakter.' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: 'Password minimal 4 karakter.' });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const cfg = getConfig();
  cfg.admin = { username, passwordHash, createdAt: new Date().toISOString() };
  saveConfig(cfg);
  req.session.user = { username };
  res.json({ ok: true, user: { username } });
});

app.post('/api/login', async (req, res) => {
  if (!isSetupDone()) {
    return res.status(403).json({ error: 'Setup admin belum selesai.' });
  }
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const cfg = getConfig();
  if (username !== cfg.admin.username) {
    return res.status(401).json({ error: 'Username atau password salah.' });
  }
  const match = await bcrypt.compare(password, cfg.admin.passwordHash);
  if (!match) {
    return res.status(401).json({ error: 'Username atau password salah.' });
  }
  req.session.user = { username };
  res.json({ ok: true, user: { username } });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

// Projects API
app.get('/api/projects', requireAuth, (req, res) => {
  const projects = getProjects().map((p) => {
    const rt = ensureRuntime(p.id);
    const dir = getProjectDir(p);
    return {
      ...p,
      path: dir,
      status: rt.status,
      pid: rt.pid,
      startedAt: rt.startedAt
    };
  });
  res.json({ projects });
});

app.post('/api/projects', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const runtime = String(req.body.runtime || 'nodejs').trim();
  const startCommand = String(req.body.startCommand || 'npm start').trim() || 'npm start';
  const autoInstall = req.body.autoInstall !== false;

  if (!name) return res.status(400).json({ error: 'Nama project wajib diisi.' });
  if (runtime !== 'nodejs') return res.status(400).json({ error: 'Saat ini hanya mendukung runtime Node.js.' });

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
  const id = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
  const project = {
    id,
    name,
    runtime: 'nodejs',
    nodeVersion: 'v20',
    startCommand,
    autoInstall,
    createdAt: new Date().toISOString()
  };

  const dir = getProjectDir(project);
  fs.mkdirSync(dir, { recursive: true });

  // Create starter package.json & index.js so it works out of the box
  const starterPkg = {
    name: slug,
    version: '1.0.0',
    main: 'index.js',
    scripts: {
      start: 'node index.js'
    }
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(starterPkg, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    `console.log("Hello dari ${name}! Runtime Node.js:", process.version);\nsetInterval(() => console.log("[HEARTBEAT]", new Date().toLocaleTimeString()), 10000);\n`,
    'utf8'
  );

  const projects = getProjects();
  projects.push(project);
  saveProjects(projects);

  ensureRuntime(id);
  res.json({ ok: true, project: { ...project, path: dir, status: 'offline', pid: null, startedAt: null } });
});

app.put('/api/projects/:id', requireAuth, (req, res) => {
  const projects = getProjects();
  const idx = projects.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Project tidak ditemukan.' });

  if (typeof req.body.name === 'string' && req.body.name.trim()) {
    projects[idx].name = req.body.name.trim();
  }
  if (typeof req.body.startCommand === 'string' && req.body.startCommand.trim()) {
    projects[idx].startCommand = req.body.startCommand.trim();
  }
  if (typeof req.body.autoInstall === 'boolean') {
    projects[idx].autoInstall = req.body.autoInstall;
  }

  saveProjects(projects);
  res.json({ ok: true, project: projects[idx] });
});

app.delete('/api/projects/:id', requireAuth, (req, res) => {
  const projects = getProjects();
  const project = projects.find((p) => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Project tidak ditemukan.' });

  stopProject(project.id, () => {
    const updated = getProjects().filter((p) => p.id !== project.id);
    saveProjects(updated);
    runtimes.delete(project.id);
    try {
      fs.rmSync(getProjectDir(project), { recursive: true, force: true });
    } catch {}
    res.json({ ok: true });
  });
});

// Power controls
app.post('/api/projects/:id/start', requireAuth, (req, res) => {
  const result = startProject(req.params.id);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});

app.post('/api/projects/:id/stop', requireAuth, (req, res) => {
  const result = stopProject(req.params.id);
  res.json(result);
});

app.post('/api/projects/:id/restart', requireAuth, (req, res) => {
  stopProject(req.params.id, () => {
    setTimeout(() => {
      startProject(req.params.id);
    }, 300);
  });
  res.json({ ok: true });
});

app.get('/api/projects/:id/logs', requireAuth, (req, res) => {
  const rt = ensureRuntime(req.params.id);
  res.json({ logs: rt.logs });
});

app.post('/api/projects/:id/logs/clear', requireAuth, (req, res) => {
  const rt = ensureRuntime(req.params.id);
  rt.logs = [];
  io.to(`project:${req.params.id}`).emit('logs-cleared', { projectId: req.params.id });
  res.json({ ok: true });
});

// File upload (single file or ZIP auto-extract)
const upload = multer({
  dest: path.join(os.tmpdir(), 'termux-panel-uploads'),
  limits: { fileSize: 100 * 1024 * 1024 } // 100MB
});

function resolveProjectPath(project, relativePath = '') {
  const root = path.resolve(getProjectDir(project));
  const target = path.resolve(root, String(relativePath || '').replace(/\\/g, '/'));
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('Path berada di luar folder project.');
  }
  // Cegah akses keluar project melalui symbolic link.
  if (fs.existsSync(target)) {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(target);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new Error('Path berada di luar folder project.');
    }
  }
  return target;
}

function getProjectAndDirectory(req, res) {
  const project = getProjects().find((p) => p.id === req.params.id);
  if (!project) {
    res.status(404).json({ error: 'Project tidak ditemukan.' });
    return null;
  }
  try {
    const relativeDir = String(req.query.dir || req.body?.dir || '').replace(/\\/g, '/');
    const dir = resolveProjectPath(project, relativeDir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      res.status(404).json({ error: 'Folder tidak ditemukan.' });
      return null;
    }
    return { project, dir, relativeDir: path.relative(getProjectDir(project), dir).split(path.sep).join('/') };
  } catch (err) {
    res.status(400).json({ error: err.message });
    return null;
  }
}

app.get('/api/projects/:id/files', requireAuth, (req, res) => {
  const context = getProjectAndDirectory(req, res);
  if (!context) return;
  const { dir, relativeDir } = context;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
    const full = path.join(dir, e.name);
    let size = 0;
    try { if (e.isFile()) size = fs.statSync(full).size; } catch {}
    return { name: e.name, isDir: e.isDirectory(), size };
  });
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  res.json({ files: entries, path: dir, dir: relativeDir, parent: relativeDir ? path.posix.dirname(relativeDir) === '.' ? '' : path.posix.dirname(relativeDir) : null });
});

app.post('/api/projects/:id/files/delete', requireAuth, (req, res) => {
  const context = getProjectAndDirectory(req, res);
  if (!context) return;
  const names = Array.isArray(req.body.names) ? req.body.names : [];
  if (!names.length) return res.status(400).json({ error: 'Pilih minimal satu file atau folder.' });
  const deleted = [];
  try {
    for (const rawName of names) {
      const name = String(rawName);
      if (!name || name === '.' || name === '..' || path.basename(name) !== name) throw new Error('Nama file/folder tidak valid.');
      const target = path.join(context.dir, name);
      if (!target.startsWith(context.dir + path.sep) || !fs.existsSync(target)) continue;
      // rmSync menghapus file, folder beserta seluruh isi, atau symlink tanpa mengikuti target symlink.
      fs.rmSync(target, { recursive: true, force: false });
      deleted.push(name);
    }
    appendLog(context.project.id, `[PANEL] Menghapus ${deleted.length} item (file/folder) di ${context.relativeDir || '/'}\n`, 'system');
    res.json({ ok: true, deleted });
  } catch (err) { res.status(400).json({ error: err.message, deleted }); }
});

app.post('/api/projects/:id/files/move', requireAuth, (req, res) => {
  const context = getProjectAndDirectory(req, res);
  if (!context) return;
  const names = Array.isArray(req.body.names) ? req.body.names : [];
  const destination = String(req.body.destination || '..');
  if (!names.length) return res.status(400).json({ error: 'Pilih minimal satu file atau folder.' });
  let destDir;
  try {
    destDir = resolveProjectPath(context.project, path.posix.join(context.relativeDir || '.', destination));
    if (!fs.existsSync(destDir) || !fs.statSync(destDir).isDirectory()) return res.status(400).json({ error: 'Folder tujuan tidak ditemukan.' });
    if (destDir === context.dir) return res.status(400).json({ error: 'Folder tujuan sama dengan folder asal.' });
    const moved = [];
    for (const rawName of names) {
      const name = String(rawName);
      if (!name || name === '.' || name === '..' || path.basename(name) !== name) throw new Error('Nama file/folder tidak valid.');
      const source = path.join(context.dir, name);
      if (!source.startsWith(context.dir + path.sep) || !fs.existsSync(source)) continue;
      const target = path.join(destDir, name);
      if (fs.existsSync(target)) throw new Error(`"${name}" sudah ada di folder tujuan.`);
      try {
        // Rename memindahkan file maupun folder secara utuh dan mempertahankan seluruh isinya.
        fs.renameSync(source, target);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        // Fallback lintas filesystem: salin struktur folder/file, lalu hapus sumber.
        fs.cpSync(source, target, { recursive: true, dereference: false, errorOnExist: true, force: false });
        fs.rmSync(source, { recursive: true, force: false });
      }
      moved.push(name);
    }
    appendLog(context.project.id, `[PANEL] Memindahkan ${moved.length} item (file/folder) ke ${path.relative(getProjectDir(context.project), destDir) || '/'}\n`, 'system');
    res.json({ ok: true, moved });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/projects/:id/upload', requireAuth, upload.single('file'), (req, res) => {
  const project = getProjects().find((p) => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Project tidak ditemukan.' });
  if (!req.file) return res.status(400).json({ error: 'Tidak ada file yang diupload.' });

  const dir = getProjectDir(project);
  fs.mkdirSync(dir, { recursive: true });

  const originalName = req.file.originalname || 'upload.bin';
  const lower = originalName.toLowerCase();

  try {
    if (lower.endsWith('.zip')) {
      const zip = new AdmZip(req.file.path);
      zip.extractAllTo(dir, true);
      fs.unlinkSync(req.file.path);
      appendLog(project.id, `[PANEL] File ZIP "${originalName}" berhasil diekstrak ke folder project.\n`, 'system');
      return res.json({ ok: true, extracted: true, name: originalName });
    } else {
      const dest = path.join(dir, path.basename(originalName));
      fs.copyFileSync(req.file.path, dest);
      fs.unlinkSync(req.file.path);
      appendLog(project.id, `[PANEL] File "${originalName}" berhasil diupload.\n`, 'system');
      return res.json({ ok: true, extracted: false, name: originalName });
    }
  } catch (err) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(500).json({ error: `Gagal memproses file: ${err.message}` });
  }
});

// Socket.IO
io.on('connection', (socket) => {
  const sess = socket.request.session;
  if (!sess || !sess.user) {
    socket.disconnect(true);
    return;
  }

  socket.on('join-project', (projectId) => {
    for (const room of socket.rooms) {
      if (room.startsWith('project:')) socket.leave(room);
    }
    socket.join(`project:${projectId}`);
    const rt = ensureRuntime(projectId);
    socket.emit('status', {
      projectId,
      status: rt.status,
      pid: rt.pid,
      startedAt: rt.startedAt
    });
    socket.emit('log-history', { projectId, logs: rt.logs });
  });

  socket.on('stdin', ({ projectId, input }) => {
    const rt = ensureRuntime(projectId);
    if (rt.proc && rt.proc.stdin && !rt.proc.stdin.destroyed) {
      const line = String(input ?? '') + '\n';
      rt.proc.stdin.write(line);
      appendLog(projectId, `> ${line}`, 'stdin');
    } else {
      socket.emit('log', {
        projectId,
        ts: Date.now(),
        stream: 'system',
        text: '[PANEL] Proses belum berjalan.\n'
      });
    }
  });
});

// Graceful shutdown
function cleanup() {
  for (const [id, rt] of runtimes.entries()) {
    if (rt.proc) {
      try { rt.proc.kill('SIGTERM'); } catch {}
    }
  }
  process.exit(0);
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalIPs();
  console.log('===============================================');
  console.log('  Termux Panel Aktif!');
  console.log(`  Node.js      : ${process.version}`);
  console.log(`  Local        : http://localhost:${PORT}`);
  if (ips.length) {
    ips.forEach((ip) => {
      console.log(`  WiFi / LAN   : http://${ip.address}:${PORT} (${ip.name})`);
    });
  } else {
    console.log('  WiFi / LAN   : Tidak terdeteksi');
  }
  console.log('===============================================');
});
