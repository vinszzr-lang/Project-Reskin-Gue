const socket = io();
let projects = [];
let activeId = null;
let currentFileDir = '';
let currentFileEntries = [];

const projectListEl = document.getElementById('projectList');
const emptyStateEl = document.getElementById('emptyState');
const projectViewEl = document.getElementById('projectView');
const projNameEl = document.getElementById('projName');
const projStatusEl = document.getElementById('projStatus');
const pidLabelEl = document.getElementById('pidLabel');
const terminalEl = document.getElementById('terminalOutput');

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function appendLogEl(entry) {
  const span = document.createElement('span');
  if (entry.stream === 'stderr') span.className = 'log-stderr';
  else if (entry.stream === 'system') span.className = 'log-system';
  else if (entry.stream === 'stdin') span.className = 'log-stdin';
  span.textContent = entry.text;
  terminalEl.appendChild(span);
  terminalEl.scrollTop = terminalEl.scrollHeight;
}

function renderStatus(status, pid) {
  projStatusEl.textContent = status;
  projStatusEl.className = `status-pill ${status}`;
  pidLabelEl.textContent = `PID: ${pid || '-'}`;

  document.getElementById('btnStart').disabled = status !== 'offline';
  document.getElementById('btnStop').disabled = status === 'offline';
}

function renderProjectList() {
  if (!projects.length) {
    projectListEl.innerHTML = '<div style="font-size:12px;color:var(--muted);padding:6px;">Belum ada project.</div>';
    return;
  }
  projectListEl.innerHTML = projects.map((p) => `
    <div class="project-item ${p.id === activeId ? 'active' : ''}" data-id="${p.id}">
      <div class="project-item-top">
        <div class="project-item-name">${escapeHtml(p.name)}</div>
        <span class="dot ${p.status || 'offline'}"></span>
      </div>
      <div class="project-item-meta">Node.js • ${escapeHtml(p.startCommand)}</div>
    </div>
  `).join('');

  projectListEl.querySelectorAll('.project-item').forEach((el) => {
    el.addEventListener('click', () => selectProject(el.dataset.id));
  });
}

async function selectProject(id) {
  activeId = id;
  const proj = projects.find((p) => p.id === id);
  if (!proj) return;

  emptyStateEl.style.display = 'none';
  projectViewEl.style.display = 'block';
  projNameEl.textContent = proj.name;
  document.getElementById('editStartCommand').value = proj.startCommand;
  document.getElementById('editAutoInstall').checked = proj.autoInstall !== false;
  document.getElementById('projPathText').textContent = proj.path || '';
  renderStatus(proj.status || 'offline', proj.pid);
  renderProjectList();

  terminalEl.innerHTML = '';
  currentFileDir = '';
  socket.emit('join-project', id);
  loadFiles(id, '');
}

async function loadStatus() {
  const res = await fetch('/api/status');
  const data = await res.json();
  if (!data.setupDone) return (window.location.href = '/setup.html');
  if (!data.authenticated) return (window.location.href = '/login.html');
  document.getElementById('userLabel').textContent = data.user.username;
  document.getElementById('nodeVerBadge').textContent = `Node ${data.nodeVersion}`;
}

async function loadProjects() {
  const res = await fetch('/api/projects');
  if (res.status === 401) return (window.location.href = '/login.html');
  const data = await res.json();
  projects = data.projects || [];
  renderProjectList();
  if (activeId && !projects.some((p) => p.id === activeId)) {
    activeId = null;
    emptyStateEl.style.display = 'block';
    projectViewEl.style.display = 'none';
  } else if (!activeId && projects.length) {
    selectProject(projects[0].id);
  }
}

async function loadFiles(id, dir = currentFileDir) {
  const query = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  const res = await fetch(`/api/projects/${id}/files${query}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    alert(data.error || 'Gagal memuat file.');
    return;
  }
  const data = await res.json();
  currentFileDir = data.dir || '';
  currentFileEntries = data.files || [];
  const ul = document.getElementById('fileList');
  document.getElementById('filePathLabel').textContent = `/${currentFileDir}`;
  document.getElementById('parentDirBtn').disabled = !currentFileDir;
  if (!currentFileEntries.length) {
    ul.innerHTML = '<li style="color:var(--muted);">Folder kosong.</li>';
  } else {
    ul.innerHTML = currentFileEntries.map((f) => `
      <li class="file-entry ${f.isDir ? 'is-folder' : ''}">
        <label class="file-entry-select"><input type="checkbox" class="file-select" value="${escapeHtml(f.name)}" aria-label="Pilih ${f.isDir ? 'folder' : 'file'} ${escapeHtml(f.name)}" /></label>
        <button type="button" class="file-open" data-name="${escapeHtml(f.name)}" data-dir="${f.isDir ? '1' : '0'}">
          <span>${f.isDir ? '📁' : '📄'} ${escapeHtml(f.name)}</span>
        </button>
        <span class="file-size">${f.isDir ? 'folder' : (f.size / 1024).toFixed(1) + ' KB'}</span>
      </li>
    `).join('');
    ul.querySelectorAll('.file-open').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.dir !== '1') return;
        const next = currentFileDir ? `${currentFileDir}/${btn.dataset.name}` : btn.dataset.name;
        loadFiles(activeId, next);
      });
    });
    ul.querySelectorAll('.file-select').forEach((box) => box.addEventListener('change', updateFileSelection));
  }
  updateFileSelection();
}

function selectedFileNames() {
  return [...document.querySelectorAll('#fileList .file-select:checked')].map((el) => el.value);
}

function updateFileSelection() {
  const count = selectedFileNames().length;
  document.getElementById('fileSelectionInfo').textContent = count ? `${count} item (file/folder) dipilih.` : 'Belum ada item dipilih.';
  document.getElementById('moveFilesBtn').disabled = count === 0 || !currentFileDir;
  document.getElementById('deleteFilesBtn').disabled = count === 0;
}


document.getElementById('parentDirBtn').addEventListener('click', () => {
  if (!activeId || !currentFileDir) return;
  const parts = currentFileDir.split('/').filter(Boolean);
  parts.pop();
  loadFiles(activeId, parts.join('/'));
});

document.getElementById('selectAllFilesBtn').addEventListener('click', () => {
  document.querySelectorAll('#fileList .file-select').forEach((el) => { el.checked = true; });
  updateFileSelection();
});

document.getElementById('clearSelectionBtn').addEventListener('click', () => {
  document.querySelectorAll('#fileList .file-select').forEach((el) => { el.checked = false; });
  updateFileSelection();
});

document.getElementById('deleteFilesBtn').addEventListener('click', async () => {
  const names = selectedFileNames();
  if (!activeId || !names.length) return;
  if (!confirm(`Hapus ${names.length} item terpilih? Folder yang dipilih akan dihapus beserta seluruh isinya. Tindakan ini tidak bisa dibatalkan.`)) return;
  const res = await fetch(`/api/projects/${activeId}/files/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: currentFileDir, names })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Gagal menghapus file.');
  document.getElementById('uploadMsg').textContent = `${data.deleted.length} item berhasil dihapus.`;
  loadFiles(activeId, currentFileDir);
});

document.getElementById('moveFilesBtn').addEventListener('click', async () => {
  const names = selectedFileNames();
  if (!activeId || !names.length || !currentFileDir) return;
  if (!confirm(`Pindahkan ${names.length} item terpilih ke folder induk (../)? Folder yang dipilih akan dipindahkan beserta seluruh isinya.`)) return;
  const res = await fetch(`/api/projects/${activeId}/files/move`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: currentFileDir, names, destination: '..' })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Gagal memindahkan file.');
  document.getElementById('uploadMsg').textContent = `${data.moved.length} item berhasil dipindahkan ke ../.`;
  loadFiles(activeId, currentFileDir);
});

// Socket listeners
socket.on('log-history', ({ projectId, logs }) => {
  if (projectId !== activeId) return;
  terminalEl.innerHTML = '';
  (logs || []).forEach(appendLogEl);
});

socket.on('log', (entry) => {
  if (entry.projectId !== activeId) return;
  appendLogEl(entry);
});

socket.on('logs-cleared', ({ projectId }) => {
  if (projectId !== activeId) return;
  terminalEl.innerHTML = '';
});

socket.on('status', ({ projectId, status, pid }) => {
  if (projectId !== activeId) return;
  renderStatus(status, pid);
});

socket.on('status-summary', ({ projectId, status, pid }) => {
  const p = projects.find((x) => x.id === projectId);
  if (p) {
    p.status = status;
    p.pid = pid;
    renderProjectList();
  }
});

// UI Events
document.getElementById('logoutBtn').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = '/login.html';
});

document.getElementById('btnStart').addEventListener('click', async () => {
  if (!activeId) return;
  await fetch(`/api/projects/${activeId}/start`, { method: 'POST' });
});

document.getElementById('btnStop').addEventListener('click', async () => {
  if (!activeId) return;
  await fetch(`/api/projects/${activeId}/stop`, { method: 'POST' });
});

document.getElementById('btnRestart').addEventListener('click', async () => {
  if (!activeId) return;
  await fetch(`/api/projects/${activeId}/restart`, { method: 'POST' });
});

document.getElementById('clearLogBtn').addEventListener('click', async () => {
  if (!activeId) return;
  await fetch(`/api/projects/${activeId}/logs/clear`, { method: 'POST' });
});

document.getElementById('stdinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!activeId) return;
  const input = document.getElementById('stdinInput');
  socket.emit('stdin', { projectId: activeId, input: input.value });
  input.value = '';
});

// Tabs
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach((c) => (c.style.display = 'none'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).style.display = 'block';
    if (btn.dataset.tab === 'files' && activeId) loadFiles(activeId);
  });
});

// Startup save
document.getElementById('startupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeId) return;
  const startCommand = document.getElementById('editStartCommand').value.trim();
  const autoInstall = document.getElementById('editAutoInstall').checked;
  const res = await fetch(`/api/projects/${activeId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startCommand, autoInstall })
  });
  const data = await res.json();
  if (res.ok) {
    const p = projects.find((x) => x.id === activeId);
    if (p) {
      p.startCommand = data.project.startCommand;
      p.autoInstall = data.project.autoInstall;
      renderProjectList();
    }
    alert('Startup settings disimpan!');
  }
});

// Delete project
document.getElementById('deleteProjectBtn').addEventListener('click', async () => {
  if (!activeId) return;
  if (!confirm('Yakin hapus project ini beserta semua filenya?')) return;
  await fetch(`/api/projects/${activeId}`, { method: 'DELETE' });
  activeId = null;
  await loadProjects();
});

// Upload file / ZIP
document.getElementById('uploadForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeId) return;
  const fileInput = document.getElementById('fileInput');
  if (!fileInput.files.length) return;
  const formData = new FormData();
  formData.append('file', fileInput.files[0]);
  const msg = document.getElementById('uploadMsg');
  msg.style.color = 'var(--muted)';
  msg.textContent = 'Mengupload...';
  const res = await fetch(`/api/projects/${activeId}/upload`, {
    method: 'POST',
    body: formData
  });
  const data = await res.json();
  if (res.ok) {
    msg.style.color = 'var(--success)';
    msg.textContent = data.extracted ? `ZIP "${data.name}" berhasil diekstrak!` : `File "${data.name}" berhasil diupload!`;
    fileInput.value = '';
    loadFiles(activeId);
  } else {
    msg.style.color = 'var(--danger)';
    msg.textContent = data.error || 'Upload gagal.';
  }
});

// Create modal
const modal = document.getElementById('createModal');
document.getElementById('newProjectBtn').addEventListener('click', () => {
  document.getElementById('createErr').style.display = 'none';
  modal.classList.add('open');
});
document.getElementById('cancelCreateBtn').addEventListener('click', () => modal.classList.remove('open'));
document.getElementById('createForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('newProjName').value.trim();
  const runtime = document.getElementById('newProjRuntime').value;
  const startCommand = document.getElementById('newProjStart').value.trim() || 'npm start';
  const res = await fetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, runtime, startCommand })
  });
  const data = await res.json();
  if (!res.ok) {
    const err = document.getElementById('createErr');
    err.textContent = data.error || 'Gagal membuat project.';
    err.style.display = 'block';
    return;
  }
  modal.classList.remove('open');
  document.getElementById('newProjName').value = '';
  projects.push(data.project);
  selectProject(data.project.id);
});

(async () => {
  await loadStatus();
  await loadProjects();
})();
