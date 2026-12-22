const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { requireAuth } = require('../auth/auth.middleware');
const db = require('../database/db');
const config = require('../config/app.config');
const { findAvailablePort } = require('../config/ports.config');
const processService = require('../services/process.service');
const logService = require('../services/log.service');
const cloudflareService = require('../services/cloudflare.service');
const { spawn } = require('child_process');

// Helper to copy template directory contents recursively
function copyDirRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

const systemService = require('../services/system.service');


function runNpmInstall(projectDir, logPath) {
  return new Promise((resolve, reject) => {
    const npm = spawn('npm', ['install', '--no-audit', '--no-fund'], { cwd: projectDir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const write = (chunk) => { try { fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${chunk.toString()}`); } catch (_) {} };
    npm.stdout.on('data', write);
    npm.stderr.on('data', write);
    npm.on('error', reject);
    npm.on('close', (code) => code === 0 ? resolve() : reject(new Error(`npm install gagal dengan exit code ${code}`)));
  });
}

/**
 * List all websites
 */
router.get('/', requireAuth, async (req, res) => {
  try {
    await processService.refreshAllStatuses();
    const netMetrics = systemService.getSystemMetrics ? await systemService.getSystemMetrics() : null;
    const wifiIp = netMetrics && netMetrics.network ? netMetrics.network.wifiIp : null;

    const websites = await db.all(`
      SELECT w.*, COALESCE(w.domain, (SELECT domain FROM domains WHERE website_id = w.id LIMIT 1)) as custom_domain
      FROM websites w
      ORDER BY w.created_at DESC
    `);

    const enriched = websites.map((w) => ({
      ...w,
      localUrl: `http://127.0.0.1:${w.port}`,
      wifiUrl: wifiIp ? `http://${wifiIp}:${w.port}` : null,
      wifiIp
    }));

    return res.json(enriched);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Create a new website
 */
router.post('/', requireAuth, async (req, res) => {
  try {
    const { name, type = 'node', domain, entry_file, autostart, start_command, node_version } = req.body;

    if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
      return res.status(400).json({ error: 'Valid site name required (letters, numbers, dot, dash)' });
    }

    if (!['html', 'node', 'python', 'php'].includes(type || 'node')) {
      return res.status(400).json({ error: 'Runtime tidak didukung.' });
    }

    const existing = await db.get('SELECT id FROM websites WHERE name = ?', [name]);
    if (existing) {
      return res.status(400).json({ error: 'A website with this name already exists' });
    }

    // Allocate Port
    const usedPortsRows = await db.all('SELECT port FROM websites WHERE port IS NOT NULL');
    const usedPorts = usedPortsRows.map((r) => r.port);
    const port = await findAvailablePort(usedPorts);

    // Setup Document Root Directory
    const siteRoot = path.join(config.STORAGE_DIR, name);
    if (!fs.existsSync(siteRoot)) {
      fs.mkdirSync(siteRoot, { recursive: true });
    }

    // Copy Starter Template
    const templatePath = path.join(config.TEMPLATES_DIR, type);
    if (fs.existsSync(templatePath)) {
      copyDirRecursive(templatePath, siteRoot);
    }

    let defaultEntry = entry_file;
    if (!defaultEntry) {
      if (type === 'node') defaultEntry = 'server.js';
      else if (type === 'python') defaultEntry = 'app.py';
      else if (type === 'php') defaultEntry = 'public/index.php';
      else defaultEntry = 'public/index.html';
    }

    // Node.js bot projects are package.json-first. Generate a usable manifest when none is uploaded yet.
    if (type === 'node') {
      const packagePath = path.join(siteRoot, 'package.json');
      if (!fs.existsSync(packagePath)) {
        const manifest = {
          name: name.toLowerCase().replace(/[^a-z0-9._-]/g, '-'),
          version: '1.0.0',
          description: `${name} Node.js bot project`,
          main: 'index.js',
          scripts: { start: 'node .' },
          dependencies: {}
        };
        fs.writeFileSync(packagePath, JSON.stringify(manifest, null, 2) + '\n');
      }
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      defaultEntry = (pkg.main && String(pkg.main)) || 'index.js';
      if (!pkg.scripts) pkg.scripts = {};
      if (!pkg.scripts.start) pkg.scripts.start = `node ${defaultEntry}`;
      fs.writeFileSync(packagePath, JSON.stringify(pkg, null, 2) + '\n');
    }

    // Insert Website record
    const result = await db.run(
      `INSERT INTO websites (name, type, domain, root_path, entry_file, start_command, node_version, port, status, autostart)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?)`,
      [name, type, type === 'node' ? null : (domain || name), siteRoot, defaultEntry, start_command || null, node_version || 'system', port, autostart !== false ? 1 : 0]
    );

    const siteId = result.lastID;

    // Insert Domain record
    if (type !== 'node' && (domain || name)) {
      await db.run(
        'INSERT INTO domains (domain, website_id, is_primary) VALUES (?, ?, 1)',
        [domain || name, siteId]
      );
    }

    // Automatically install project dependencies (the panel's Node runtime is already running on Termux Node.js).
    if (type === 'node') {
      const logs = processService.getWebsiteLogPaths(name);
      try {
        fs.appendFileSync(logs.accessLog, `[${new Date().toISOString()}] [SYSTEM] Menjalankan npm install otomatis...\n`);
        await runNpmInstall(siteRoot, logs.accessLog);
        fs.appendFileSync(logs.accessLog, `[${new Date().toISOString()}] [SYSTEM] npm install selesai.\n`);
      } catch (installErr) {
        fs.appendFileSync(logs.errorLog, `[${new Date().toISOString()}] [SYSTEM] ${installErr.message}\n`);
        return res.status(201).json({ success: true, website: await db.get('SELECT * FROM websites WHERE id = ?', [siteId]), installError: installErr.message, startResult: null });
      }
    }

    // Auto-start immediately
    let startResult = null;
    try {
      startResult = await processService.startWebsite(siteId);
    } catch (startErr) {
      console.warn(`[Websites] Warning: Could not autostart ${name}:`, startErr.message);
    }

    const site = await db.get('SELECT * FROM websites WHERE id = ?', [siteId]);
    return res.status(201).json({ success: true, website: site, startResult });
  } catch (err) {
    console.error('[Websites] Create error:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Get website details
 */
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const site = await db.get('SELECT * FROM websites WHERE id = ?', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Website not found' });
    const domains = await db.all('SELECT * FROM domains WHERE website_id = ?', [site.id]);
    return res.json({ website: site, domains });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Update website settings, rename sitename & directory, update runtime or port
 */
router.put('/:id', requireAuth, async (req, res) => {
  try {
    const { name, type, domain, entry_file, port, autostart, env_vars, start_command, node_version } = req.body;
    const site = await db.get('SELECT * FROM websites WHERE id = ?', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Website not found' });

    let finalName = site.name;
    let finalRoot = site.root_path;
    let wasRunning = site.status === 'running';

    // 1. Handle Sitename Rename
    if (name && name.trim() && name.trim() !== site.name) {
      const cleanName = name.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(cleanName)) {
        return res.status(400).json({ error: 'Valid site name required (letters, numbers, dot, dash)' });
      }

      const checkName = await db.get('SELECT id FROM websites WHERE name = ? AND id != ?', [cleanName, site.id]);
      if (checkName) {
        return res.status(400).json({ error: `Website name "${cleanName}" is already in use` });
      }

      // Stop process before renaming directory
      if (wasRunning) {
        try {
          await processService.stopWebsite(site.id);
        } catch (_) {}
      }

      const oldRoot = site.root_path;
      const newRoot = path.join(config.STORAGE_DIR, cleanName);

      if (fs.existsSync(oldRoot) && oldRoot !== newRoot) {
        try {
          fs.renameSync(oldRoot, newRoot);
        } catch (renameErr) {
          return res.status(500).json({ error: `Failed to rename website directory: ${renameErr.message}` });
        }
      }

      // Rename log files if they exist
      try {
        const oldLogs = processService.getWebsiteLogPaths(site.name);
        const newLogs = processService.getWebsiteLogPaths(cleanName);
        if (fs.existsSync(oldLogs.accessLog)) fs.renameSync(oldLogs.accessLog, newLogs.accessLog);
        if (fs.existsSync(oldLogs.errorLog)) fs.renameSync(oldLogs.errorLog, newLogs.errorLog);
      } catch (_) {}

      finalName = cleanName;
      finalRoot = newRoot;
    }

    // 2. Handle Port Change
    let finalPort = site.port;
    if (port && parseInt(port, 10) !== site.port) {
      const numPort = parseInt(port, 10);
      if (numPort < 1024 || numPort > 65535) {
        return res.status(400).json({ error: 'Port must be between 1024 and 65535' });
      }
      const portCheck = await db.get('SELECT id FROM websites WHERE port = ? AND id != ?', [numPort, site.id]);
      if (portCheck) {
        return res.status(400).json({ error: `Port :${numPort} is already assigned to another website` });
      }
      finalPort = numPort;
    }

    // 3. Update Database Record
    const finalType = type && ['html', 'node', 'python', 'php'].includes(type) ? type : site.type;
    const finalDomain = domain !== undefined ? (domain ? domain.trim() : null) : site.domain;
    const finalEntry = entry_file !== undefined ? (entry_file ? entry_file.trim() : null) : site.entry_file;
    const finalAutostart = autostart !== undefined ? (autostart ? 1 : 0) : site.autostart;

    await db.run(
      `UPDATE websites
       SET name = ?,
           type = ?,
           domain = ?,
           root_path = ?,
           entry_file = ?,
           start_command = ?,
           node_version = ?,
           port = ?,
           autostart = ?,
           env_vars = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        finalName,
        finalType,
        finalDomain,
        finalRoot,
        finalEntry,
        start_command !== undefined ? (String(start_command).trim() || null) : site.start_command,
        node_version && ['system','20','22','24','26'].includes(String(node_version)) ? String(node_version) : (site.node_version || 'system'),
        finalPort,
        finalAutostart,
        env_vars ? JSON.stringify(env_vars) : null,
        site.id
      ]
    );

    // If site had a default domain mapped to its name, update domain record
    if (finalDomain) {
      const existingDom = await db.get('SELECT id FROM domains WHERE website_id = ?', [site.id]);
      if (existingDom) {
        await db.run('UPDATE domains SET domain = ? WHERE id = ?', [finalDomain, existingDom.id]);
      } else {
        await db.run('INSERT INTO domains (domain, website_id, ssl_enabled) VALUES (?, ?, 1)', [finalDomain, site.id]);
      }

      // Auto-sync with Cloudflare API if token is saved
      const savedApiToken = cloudflareService.getSavedApiToken();
      if (savedApiToken && finalDomain.includes('.')) {
        try {
          const rootZone = finalDomain.split('.').slice(-2).join('.');
          await cloudflareService.setupTunnelViaApi({
            apiToken: savedApiToken,
            domain: rootZone,
            routes: [
              {
                hostname: finalDomain,
                service: `http://localhost:${finalPort}`
              }
            ]
          });
        } catch (cfErr) {
          console.warn('[Websites] Cloudflare API auto-sync note:', cfErr.message);
        }
      }
    }

    // 4. Restart website process if it was running or if autostart
    if (wasRunning) {
      try {
        await processService.startWebsite(site.id);
      } catch (startErr) {
        console.warn(`[Websites] Warning restarting ${finalName}:`, startErr.message);
      }
    }

    const updated = await db.get('SELECT * FROM websites WHERE id = ?', [site.id]);
    return res.json({ success: true, website: updated, message: `Website "${finalName}" updated successfully` });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Delete a website
 */
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const site = await db.get('SELECT * FROM websites WHERE id = ?', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Website not found' });

    // Stop process if running
    try {
      await processService.stopWebsite(site.id);
    } catch (e) {
      // ignore
    }

    // Delete files in storage
    if (fs.existsSync(site.root_path)) {
      await fs.promises.rm(site.root_path, { recursive: true, force: true });
    }

    // Delete DB records
    await db.run('DELETE FROM domains WHERE website_id = ?', [site.id]);
    await db.run('DELETE FROM websites WHERE id = ?', [site.id]);

    return res.json({ success: true, message: `Website ${site.name} deleted` });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Start website
 */
router.post('/:id/start', requireAuth, async (req, res) => {
  try {
    const result = await processService.startWebsite(req.params.id);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Stop website
 */
router.post('/:id/stop', requireAuth, async (req, res) => {
  try {
    const result = await processService.stopWebsite(req.params.id);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Restart website
 */
router.post('/:id/restart', requireAuth, async (req, res) => {
  try {
    const result = await processService.restartWebsite(req.params.id);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Get website logs
 */
router.get('/:id/logs', requireAuth, async (req, res) => {
  try {
    const site = await db.get('SELECT * FROM websites WHERE id = ?', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Website not found' });

    const { accessLog, errorLog } = processService.getWebsiteLogPaths(site.name);
    const access = await logService.readLogTail(accessLog, 50);
    const error = await logService.readLogTail(errorLog, 50);

    return res.json({
      accessLogs: access.lines,
      errorLogs: error.lines,
      liveLogs: [...(access.lines || []).map(line => ({ stream: 'out', line })), ...(error.lines || []).map(line => ({ stream: 'err', line }))].sort((a,b) => a.line.localeCompare(b.line)).slice(-120)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Purge Cloudflare Edge Cache for website
 */
router.post('/:id/purge-cache', requireAuth, async (req, res) => {
  try {
    const site = await db.get('SELECT * FROM websites WHERE id = ?', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Website not found' });

    const domain = site.domain || site.custom_domain;
    if (!domain) {
      return res.status(400).json({ error: 'Website does not have a linked public domain' });
    }

    const result = await cloudflareService.purgeZoneCache(domain);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
