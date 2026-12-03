const STORAGE_KEY = 'antigravity_remote_api_key';
const STORAGE_SERVER = 'antigravity_remote_server_url';
const STORAGE_PROJECT = 'antigravity_remote_project';
const STORAGE_THEME = 'antigravity_remote_theme';
const STORAGE_SNIPPETS = 'antigravity_remote_snippets';
const DEFAULT_SNIPPETS = ['Fix lint & build errors', 'Summarize recent changes', 'Write unit tests'];

let shouldStartOtpPairing = false;
(function bootstrapQueryParams() {
  const params = new URLSearchParams(window.location.search);
  const srv = params.get('server');
  const key = params.get('key');
  const pair = params.get('pair');
  let changed = false;
  if (srv) { localStorage.setItem(STORAGE_SERVER, srv.replace(/\/+$/, '')); changed = true; }
  if (key) { localStorage.setItem(STORAGE_KEY, key); changed = true; }
  if (pair === '1') { shouldStartOtpPairing = true; changed = true; }
  if (changed) window.history.replaceState({}, document.title, window.location.pathname);
})();

const $ = (id) => document.getElementById(id);
const serverUrlInput = $('serverUrlInput');
const apiKeyInput = $('apiKeyInput');
const apiKeyDrawer = $('apiKeyDrawer');
const settingsToggleBtn = $('settingsToggleBtn');
const themeToggleBtn = $('themeToggleBtn');
const toggleKeyBtn = $('toggleKeyBtn');
const statusBadge = $('statusBadge');
const statusText = $('statusText');
const wsStatusBadge = $('wsStatusBadge');
const wsStatusText = $('wsStatusText');
const systemHealthPill = $('systemHealthPill');
const folderBarBtn = $('folderBarBtn');
const folderBarPath = $('folderBarPath');
const closeWindowBtn = $('closeWindowBtn');
const chatBox = $('chatBox');
const refreshChatBtn = $('refreshChatBtn');
const autoChatBtn = $('autoChatBtn');
const modelSelect = $('modelSelect');
const snippetsBar = $('snippetsBar');
const attachFileBtn = $('attachFileBtn');
const chatFileInput = $('chatFileInput');
const attachPreviewBar = $('attachPreviewBar');
const micBtn = $('micBtn');
const promptInput = $('promptInput');
const sendBtn = $('sendBtn');
const screenCard = $('screenCard');
const screenFrame = $('screenFrame');
const zoomScreenBtn = $('zoomScreenBtn');
const fullscreenScreenBtn = $('fullscreenScreenBtn');
const refreshScreenBtn = $('refreshScreenBtn');
const autoScreenToggle = $('autoScreenToggle');
const scrollUpBtn = $('scrollUpBtn');
const scrollDownBtn = $('scrollDownBtn');
const termProjectLabel = $('termProjectLabel');
const termAutoScroll = $('termAutoScroll');
const copyTermBtn = $('copyTermBtn');
const clearTermBtn = $('clearTermBtn');
const termCmdInput = $('termCmdInput');
const runCmdBtn = $('runCmdBtn');
const termOutput = $('termOutput');
const gitBranchLabel = $('gitBranchLabel');
const refreshGitBtn = $('refreshGitBtn');
const gitFileList = $('gitFileList');
const gitDiffBox = $('gitDiffBox');
const gitCommitMsg = $('gitCommitMsg');
const gitCommitBtn = $('gitCommitBtn');
const toastEl = $('toast');

let toastTimer = null;
let currentScreenshotUrl = null;
let chatInterval = null;
let screenInterval = null;
let autoRefreshPaused = false;
let activeProjectPath = '.';
let activeProjectsDirPath = '';
let activeWindowTitle = '';

// Theme
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  themeToggleBtn.textContent = theme === 'dark' ? '☀️' : '🌙';
  localStorage.setItem(STORAGE_THEME, theme);
}
applyTheme(localStorage.getItem(STORAGE_THEME) || 'dark');
themeToggleBtn.addEventListener('click', () => {
  applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
});

function formatFriendlyError(status, bodyText = '') {
  const raw = String(bodyText || '').trim();
  const lower = raw.toLowerCase();
  const isHtml = lower.includes('<!doctype') || lower.includes('<html') || lower.includes('<head');

  if (status === 530 || lower.includes('cloudflare') || lower.includes('trycloudflare') || lower.includes('error 1033') || lower.includes('argo tunnel')) {
    return 'Tunnel offline — PC disconnected or restarting. Waiting to reconnect...';
  }
  if (status === 502 || status === 503 || status === 504) {
    return 'Server is starting or temporarily unreachable. Retrying...';
  }
  if (status === 401 || status === 403) {
    return 'Invalid API Key — please rescan the QR code.';
  }
  if (status === 0 || lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('load failed') || lower.includes('network request failed')) {
    return 'Connection lost — check your internet or PC status.';
  }
  if (isHtml) {
    return status
      ? `Server returned an unexpected response (HTTP ${status}).`
      : 'Connection lost — check your internet or PC status.';
  }
  return raw ? raw.slice(0, 140) : `Request failed (${status || 'network error'})`;
}

function showToast(msg, isError = false) {
  const text = isError ? formatFriendlyError(null, msg) : String(msg || '');
  $('toastMsg').textContent = text;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3500);
}

$('toastCloseBtn').onclick = () => {
  clearTimeout(toastTimer);
  toastEl.classList.remove('show');
};

function openDialog({ title, message = '', withInput = false, placeholder = '', confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const modal = $('dialogModal');
    const input = $('dialogInput');
    const confirmBtn = $('dialogConfirmBtn');
    $('dialogTitle').textContent = title;
    $('dialogMessage').textContent = message;
    input.value = '';
    input.placeholder = placeholder;
    input.classList.toggle('hidden', !withInput);
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = danger ? 'btn-danger btn-sm' : 'btn-primary btn-sm';
    modal.classList.remove('hidden');
    if (withInput) input.focus();
    const cleanup = (val) => {
      modal.classList.add('hidden');
      confirmBtn.onclick = null;
      $('dialogCancelBtn').onclick = null;
      resolve(val);
    };
    confirmBtn.onclick = () => cleanup(withInput ? input.value : true);
    $('dialogCancelBtn').onclick = () => cleanup(null);
  });
}

function getServerUrl() {
  return (serverUrlInput.value || localStorage.getItem(STORAGE_SERVER) || window.location.origin).trim().replace(/\/+$/, '');
}
function apiUrl(p) { return `${getServerUrl()}${p}`; }
function getApiKey() { return apiKeyInput.value.trim(); }
function getSelectedProject() {
  return activeProjectPath || '.';
}
function withWindowQuery(basePath) {
  if (!activeWindowTitle) return basePath;
  return `${basePath}${basePath.includes('?') ? '&' : '?'}windowTitle=${encodeURIComponent(activeWindowTitle)}`;
}
function setButtonLoading(btn, isLoading, loadingLabel, idleLabel) {
  btn.disabled = isLoading;
  btn.innerHTML = isLoading ? `<span class="spinner"></span><span>${loadingLabel}</span>` : `<span>${idleLabel}</span>`;
}
function setStatus(state, text) {
  statusBadge.className = `pill ${state}`;
  statusText.textContent = text;
}

async function parseJsonResponse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(formatFriendlyError(res.status, text));
  }
}

async function apiFetch(path, options = {}) {
  const apiKey = getApiKey();
  if (!apiKey) {
    apiKeyDrawer.classList.remove('hidden');
    apiKeyInput.focus();
    throw new Error('Please enter your API Key first.');
  }
  let res;
  try {
    res = await fetch(apiUrl(path), {
      ...options,
      headers: {
        ...(options.headers || {}),
        'Authorization': `Bearer ${apiKey}`,
        'x-api-key': apiKey,
      },
    });
  } catch (err) {
    throw new Error(formatFriendlyError(0, err?.message || ''));
  }
  const data = await parseJsonResponse(res);
  if (!res.ok || data.ok === false) {
    if (res.status === 401 && data.revoked) {
      handleSessionRevoked(data.error || 'Session revoked by host PC.');
    }
    throw new Error(formatFriendlyError(res.status, data.error || ''));
  }
  return data;
}

promptInput.addEventListener('input', () => {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(180, promptInput.scrollHeight)}px`;
  updateSendButtonState();
});

function enhanceCodeBlocks(container) {
  container.querySelectorAll('pre').forEach((pre) => {
    if (pre.querySelector('.code-copy-btn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy-btn';
    btn.textContent = 'Copy';
    btn.addEventListener('click', async () => {
      const text = (pre.querySelector('code')?.innerText || pre.innerText) || '';
      try { await navigator.clipboard.writeText(text); } catch {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
      }
      btn.textContent = 'Copied ✓'; btn.classList.add('copied');
      setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 1500);
    });
    pre.appendChild(btn);
  });
}

function getSnippets() {
  try { const p = JSON.parse(localStorage.getItem(STORAGE_SNIPPETS) || 'null'); if (Array.isArray(p)) return p; } catch { }
  return [...DEFAULT_SNIPPETS];
}
function renderSnippets() {
  const snippets = getSnippets();
  snippetsBar.innerHTML = '';
  snippets.forEach((text, i) => {
    const chip = document.createElement('div');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = text;
    label.onclick = () => { promptInput.value = promptInput.value ? `${promptInput.value}\n${text}` : text; promptInput.dispatchEvent(new Event('input')); promptInput.focus(); };
    const del = document.createElement('span');
    del.textContent = '×'; del.style.opacity = '0.6';
    del.onclick = (e) => { e.stopPropagation(); const n = getSnippets(); n.splice(i, 1); localStorage.setItem(STORAGE_SNIPPETS, JSON.stringify(n)); renderSnippets(); };
    chip.append(label, del);
    snippetsBar.appendChild(chip);
  });
  const add = document.createElement('button');
  add.type = 'button'; add.className = 'chip'; add.textContent = '+ Snippet';
  add.onclick = async () => {
    const val = await openDialog({ title: 'New Prompt Snippet', withInput: true, placeholder: 'e.g. Explain this error...', confirmLabel: 'Save' });
    if (val && val.trim()) { const n = getSnippets(); n.push(val.trim()); localStorage.setItem(STORAGE_SNIPPETS, JSON.stringify(n)); renderSnippets(); }
  };
  snippetsBar.appendChild(add);
}
renderSnippets();

async function checkHealth() {
  const apiKey = getApiKey();
  if (!apiKey) { setStatus('error', 'Key Needed'); apiKeyDrawer.classList.remove('hidden'); return; }
  setStatus('', 'Checking...');
  try {
    const res = await fetch(apiUrl('/api/health'), { headers: { 'x-api-key': apiKey } });
    const data = await parseJsonResponse(res);
    if (!res.ok) { setStatus('error', res.status === 401 ? 'Invalid Key' : 'Error'); return; }
    const ok = (data.cdp && data.cdp.reachable) || Boolean(data.cdpReachable);
    setStatus(ok ? 'connected' : 'warn', ok ? 'Connected' : 'CDP Off');
  } catch { setStatus('error', 'Offline'); }
}

function extractCleanWindowName(raw) {
  const s = String(raw || '').replace(/^\[\d+\]\s*/, '').trim();
  if (!s) return '';
  const parts = s.split(/\s+[-—|]\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1 && /antigravity/i.test(parts[parts.length - 1])) parts.pop();
  return parts.length >= 2 ? parts[parts.length - 1] : (parts[0] || s);
}
async function fetchWindowsList() {
  try { return (await apiFetch('/api/windows')).windows || []; } catch { return []; }
}
async function loadUnifiedProjects(prefer = '') {
  try {
    const [wins, pData] = await Promise.all([fetchWindowsList(), apiFetch('/api/projects')]);
    activeProjectsDirPath = pData.projectsDir || '';
    const wsProjs = (pData.projects || []).map((it) => {
      const path = typeof it === 'string' ? it : (it.path || it.name);
      const label = typeof it === 'string' ? it : (it.label || it.name);
      return { path, label, cleanName: label.replace(/\s*\(Current\)$/i, '').trim() || path, isOpen: false };
    });
    const openWins = [], seen = new Set();
    for (const w of wins) {
      const cleanName = extractCleanWindowName(w.title);
      if (!cleanName || seen.has(cleanName.toLowerCase())) continue;
      seen.add(cleanName.toLowerCase());
      const m = wsProjs.find((p) => p.cleanName.toLowerCase() === cleanName.toLowerCase());
      openWins.push({ cleanName, projectPath: m ? m.path : '.', isOpen: true });
    }
    const others = wsProjs.filter((p) => !seen.has(p.cleanName.toLowerCase()));
    const all = [...openWins, ...others];
    const saved = localStorage.getItem(STORAGE_PROJECT);
    const chosen = (prefer && all.find((o) => o.cleanName.toLowerCase() === prefer.toLowerCase()))
      || (saved && all.find((o) => o.projectPath === saved || o.cleanName === saved))
      || openWins[0]
      || (pData.defaultProject && all.find((o) => o.projectPath === pData.defaultProject))
      || all[0];

    activeProjectPath = chosen ? chosen.projectPath : '.';
    activeWindowTitle = chosen && chosen.isOpen ? chosen.cleanName : '';
    const displayName = chosen ? chosen.cleanName : (activeProjectsDirPath.split(/[\\/]/).filter(Boolean).pop() || 'Select Folder');
    folderBarPath.textContent = displayName;
    closeWindowBtn.classList.toggle('hidden', !(openWins.length > 1 && Boolean(activeWindowTitle)));
    updateProjectLabels(displayName);
    sendWsSubscribe();
  } catch {
    folderBarPath.textContent = 'Select Folder';
  }
}

function updateProjectLabels(displayName = '') {
  const label = displayName || folderBarPath.textContent || getSelectedProject() || 'No project';
  termProjectLabel.textContent = label;
  localStorage.setItem(STORAGE_PROJECT, activeProjectPath || '.');
}

async function waitForWindow(folderName, timeoutMs = 8000) {
  const needle = (folderName || '').toLowerCase();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const wins = await fetchWindowsList();
    if (wins.some((w) => extractCleanWindowName(w.title).toLowerCase() === needle || (w.title || '').toLowerCase().includes(needle))) return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

async function syncActiveProjectUI(folderName) {
  updateProjectLabels();
  sendWsSubscribe();
  termOutput.textContent = `$ Ready in ${folderName || '.'}.`;
  await Promise.all([refreshChat(true), loadModels(), loadGitStatus()]);
}

async function loadModels() {
  modelSelect.innerHTML = '<option value="">Loading models...</option>';
  try {
    const data = await apiFetch(withWindowQuery('/api/models'));
    const list = data.models || [];
    modelSelect.innerHTML = '';
    if (!list.length) { modelSelect.innerHTML = '<option value="">Auto / Default</option>'; return; }
    list.forEach((m) => { const o = document.createElement('option'); o.value = m; o.textContent = m; modelSelect.appendChild(o); });
    if (data.currentModel) modelSelect.value = data.currentModel;
  } catch { modelSelect.innerHTML = '<option value="">Auto / Default</option>'; }
}
modelSelect.addEventListener('change', async () => {
  if (!modelSelect.value) return;
  try {
    await apiFetch('/api/models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelName: modelSelect.value, windowTitle: activeWindowTitle || undefined }) });
    showToast(`Model: ${modelSelect.value}`);
  } catch (err) { showToast(err.message, true); }
});

let pendingAttachments = [];
function renderAttachPreview() {
  attachPreviewBar.innerHTML = '';
  attachPreviewBar.classList.toggle('hidden', pendingAttachments.length === 0);
  pendingAttachments.forEach((att, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'attach-thumb-wrap';
    if (att.isImage && att.previewUrl) {
      const img = document.createElement('img');
      img.className = 'attach-thumb-img';
      img.src = att.previewUrl;
      img.alt = att.name;
      wrap.appendChild(img);
    } else {
      const icon = document.createElement('span');
      icon.textContent = '📎';
      icon.style.fontSize = '0.9rem';
      wrap.appendChild(icon);
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'attach-thumb-name';
    nameEl.textContent = att.name;
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'attach-remove-btn';
    rmBtn.title = 'Remove attachment';
    rmBtn.textContent = '×';
    rmBtn.onclick = () => {
      if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      pendingAttachments.splice(idx, 1);
      renderAttachPreview();
    };
    wrap.append(nameEl, rmBtn);
    attachPreviewBar.appendChild(wrap);
  });
}

attachFileBtn.addEventListener('click', () => chatFileInput.click());
chatFileInput.addEventListener('change', () => {
  const files = Array.from(chatFileInput.files || []);
  if (!files.length) return;
  for (const file of files) {
    const isImage = (file.type || '').startsWith('image/');
    const previewUrl = isImage ? URL.createObjectURL(file) : '';
    pendingAttachments.push({ file, name: file.name, mimeType: file.type || 'application/octet-stream', isImage, previewUrl });
  }
  renderAttachPreview();
  chatFileInput.value = '';
  updateSendButtonState();
});

// 5. Continuous Voice Recognition with Auto-Restart
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let micLang = 'en-US';
let recognition = null;
let isListening = false;
let voiceBaseText = '';
let finalTranscript = '';

if (!SpeechRecognition) {
  micBtn.disabled = true;
} else {

  function startVoiceSession() {
    recognition = new SpeechRecognition();
    recognition.lang = micLang;
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const chunk = e.results[i][0]?.transcript || '';
        if (e.results[i].isFinal) {
          finalTranscript += (finalTranscript ? ' ' : '') + chunk.trim();
        } else {
          interim += chunk;
        }
      }
      const combined = [voiceBaseText, finalTranscript, interim.trim()].filter(Boolean).join(' ');
      promptInput.value = combined;
      promptInput.dispatchEvent(new Event('input'));
    };

    recognition.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        isListening = false;
        micBtn.classList.remove('mic-recording');
        showToast(`Mic permission error: ${e.error}`, true);
      }
    };

    recognition.onend = () => {
      if (isListening) {
        voiceBaseText = promptInput.value.trimEnd();
        finalTranscript = '';
        setTimeout(() => {
          if (isListening) {
            try { startVoiceSession(); } catch { isListening = false; micBtn.classList.remove('mic-recording'); }
          }
        }, 250);
      } else {
        micBtn.classList.remove('mic-recording');
      }
    };

    recognition.start();
  }

  micBtn.addEventListener('click', () => {
    if (isListening) {
      isListening = false;
      micBtn.classList.remove('mic-recording');
      try { recognition?.stop(); } catch { }
      return;
    }
    voiceBaseText = promptInput.value.trimEnd();
    finalTranscript = '';
    isListening = true;
    micBtn.classList.add('mic-recording');
    try {
      startVoiceSession();
    } catch (err) {
      isListening = false;
      micBtn.classList.remove('mic-recording');
      showToast(err.message || 'Voice failed to start', true);
    }
  });
}

const COPY_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

const SEND_ARROW_SVG = sendBtn.innerHTML;
const STOP_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
const EDIT_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>';
const BOLT_ICON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';

let hasInitialChatLoad = false;
let lastRenderedSignature = '';
let isAgentExecuting = false;
let isSendingPrompt = false;
let hasPendingAccept = false;
let lastGitFilesCount = 0;
let queuedMessages = [];

function updateSendButtonState() {
  if (isSendingPrompt) {
    sendBtn.disabled = true;
    sendBtn.classList.remove('stop-mode');
    sendBtn.innerHTML = '<span class="spinner"></span>';
    return;
  }
  const hasInput = Boolean(promptInput.value.trim()) || pendingAttachments.length > 0;
  if (isAgentExecuting && !hasInput) {
    sendBtn.disabled = false;
    sendBtn.classList.add('stop-mode');
    sendBtn.innerHTML = STOP_ICON_SVG;
    sendBtn.title = 'Stop Execution';
  } else if (isAgentExecuting && hasInput) {
    sendBtn.disabled = false;
    sendBtn.classList.remove('stop-mode');
    sendBtn.innerHTML = SEND_ARROW_SVG;
    sendBtn.title = 'Queue Message';
  } else {
    sendBtn.disabled = !hasInput;
    sendBtn.classList.remove('stop-mode');
    sendBtn.innerHTML = SEND_ARROW_SVG;
    sendBtn.title = 'Send prompt';
  }
}
updateSendButtonState();

function renderQueuedMessages() {
  const box = $('queuedMessagesCard');
  box.innerHTML = '';
  box.classList.toggle('hidden', queuedMessages.length === 0);
  if (!queuedMessages.length) return;

  const head = document.createElement('div');
  head.className = 'queued-head';
  head.innerHTML = `<span class="queued-title">Queued Messages <span class="queued-count">${queuedMessages.length}</span></span><span style="color:var(--text-dim);">Sends after agent finishes</span>`;
  box.appendChild(head);

  queuedMessages.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'queued-item';
    const txt = document.createElement('div');
    txt.className = 'queued-item-text';
    txt.textContent = item.text;

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'queued-icon-btn';
    editBtn.title = 'Edit queued message';
    editBtn.innerHTML = EDIT_ICON_SVG;
    editBtn.onclick = () => {
      promptInput.value = item.text;
      promptInput.dispatchEvent(new Event('input'));
      queuedMessages = queuedMessages.filter((q) => q.id !== item.id);
      renderQueuedMessages();
      updateSendButtonState();
      promptInput.focus();
    };

    const boltBtn = document.createElement('button');
    boltBtn.type = 'button';
    boltBtn.className = 'queued-icon-btn bolt';
    boltBtn.title = 'Force execute now';
    boltBtn.innerHTML = BOLT_ICON_SVG;
    boltBtn.onclick = async () => {
      queuedMessages = queuedMessages.filter((q) => q.id !== item.id);
      renderQueuedMessages();
      await triggerAction('stop');
      setTimeout(() => dispatchPromptText(item.text), 450);
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'queued-icon-btn del';
    delBtn.title = 'Delete queued message';
    delBtn.textContent = '×';
    delBtn.style.fontSize = '1rem';
    delBtn.onclick = () => {
      queuedMessages = queuedMessages.filter((q) => q.id !== item.id);
      renderQueuedMessages();
    };

    row.append(txt, editBtn, boltBtn, delBtn);
    box.appendChild(row);
  });
}

function queuePromptMessage(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return;
  queuedMessages.push({ id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, text: trimmed });
  renderQueuedMessages();
  showToast('Added to queue');
}

function flushNextQueuedMessage() {
  if (isAgentExecuting || isSendingPrompt || queuedMessages.length === 0) return;
  const next = queuedMessages.shift();
  renderQueuedMessages();
  if (next?.text) dispatchPromptText(next.text);
}

let latestIsWorking = false;
let lastPendingStop = false;
let lastPromptSentAt = 0;
let lastNonWorkingAgentText = '';
let agentTextAtSend = '';

function updatePendingActionHighlights(pendingActions) {
  if (!pendingActions || typeof pendingActions !== 'object') return;
  hasPendingAccept = Boolean(pendingActions.accept);
  lastPendingStop = Boolean(pendingActions.stop);
  ['accept', 'reject', 'run', 'stop'].forEach((act) => {
    const btn = document.querySelector(`[data-action="${act}"]`);
    if (btn) btn.classList.toggle('has-pending', Boolean(pendingActions[act]));
  });
  const wasExecuting = isAgentExecuting;
  if (lastPendingStop) {
    isAgentExecuting = true;
  } else if (!latestIsWorking && ((lastNonWorkingAgentText && lastNonWorkingAgentText !== agentTextAtSend) || Date.now() - lastPromptSentAt > 10000)) {
    isAgentExecuting = false;
  }
  updateSendButtonState();
  if (wasExecuting && !isAgentExecuting) {
    flushNextQueuedMessage();
  }
}

// Chat
function renderChatMessages(msgs, isAuto = false) {
  const list = msgs || [];
  const lastMsg = list[list.length - 1];
  const isWorkingLatest = Boolean(lastMsg && lastMsg.role !== 'user' && /^Agent working\b/i.test(lastMsg.text || ''));
  const newestNonWorking = [...list].reverse().find((m) => m.role !== 'user' && !/^Agent working\b/i.test(m.text || ''))?.text || '';
  latestIsWorking = isWorkingLatest;
  if (newestNonWorking) lastNonWorkingAgentText = newestNonWorking;

  if (isWorkingLatest) {
    isAgentExecuting = true;
    updateSendButtonState();
  } else if (isAgentExecuting && !lastPendingStop && ((newestNonWorking && newestNonWorking !== agentTextAtSend) || (lastMsg && lastMsg.role !== 'user' && Date.now() - lastPromptSentAt > 10000))) {
    isAgentExecuting = false;
    updateSendButtonState();
    flushNextQueuedMessage();
  }
  const sig = list.map((m) => `${m?.role || ''}:${m?.text || ''}`).join('\n---\n');
  if (hasInitialChatLoad && sig === lastRenderedSignature) return;
  const wasNearBottom = !hasInitialChatLoad || (chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 90);
  hasInitialChatLoad = true;
  lastRenderedSignature = sig;

  if (!list.length) { chatBox.innerHTML = '<div class="empty-state">No chat messages detected yet.</div>'; return; }
  const frag = document.createDocumentFragment();
  list.forEach((item) => {
    const role = item?.role === 'user' ? 'user' : 'agent';
    const div = document.createElement('div'); div.className = `chat-msg ${role}`;
    const head = document.createElement('div'); head.className = 'chat-msg-head';
    const rEl = document.createElement('div'); rEl.className = 'chat-role'; rEl.textContent = role === 'user' ? 'You' : 'Antigravity';
    head.appendChild(rEl);
    if (role === 'agent') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'chat-copy-btn';
      copyBtn.title = 'Copy reply';
      copyBtn.innerHTML = COPY_ICON_SVG;
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(item?.text || '');
          copyBtn.innerHTML = CHECK_ICON_SVG;
          showToast('Copied reply');
          setTimeout(() => { copyBtn.innerHTML = COPY_ICON_SVG; }, 1400);
        } catch { }
      };
      head.appendChild(copyBtn);
    }
    const bEl = document.createElement('div');
    if (item?.html) { bEl.className = 'chat-bubble'; bEl.innerHTML = item.html; enhanceCodeBlocks(bEl); }
    else { bEl.style.whiteSpace = 'pre-wrap'; bEl.textContent = item?.text || String(item); }
    div.append(head, bEl); frag.appendChild(div);
  });
  chatBox.innerHTML = '';
  chatBox.appendChild(frag);
  if (wasNearBottom) chatBox.scrollTop = chatBox.scrollHeight;
}

async function refreshChat(silent = false) {
  if (silent && autoRefreshPaused) return;
  if (!silent) { refreshChatBtn.disabled = true; refreshChatBtn.style.opacity = '0.55'; }
  try {
    const data = await apiFetch(withWindowQuery('/api/chat-messages'));
    if (!data.skipped) {
      renderChatMessages(data.messages || [], silent);
      updatePendingActionHighlights(data.pendingActions);
    }
  } catch (err) { if (!silent) showToast(err.message, true); }
  finally { if (!silent) { refreshChatBtn.disabled = false; refreshChatBtn.style.opacity = ''; } }
}

async function dispatchPromptText(promptText) {
  isSendingPrompt = true;
  agentTextAtSend = lastNonWorkingAgentText;
  updateSendButtonState();
  try {
    await apiFetch('/api/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: promptText, windowTitle: activeWindowTitle || undefined }) });
    isAgentExecuting = true;
    lastPromptSentAt = Date.now();
    showToast('Sent to Antigravity');
    setTimeout(() => refreshChat(true), 900);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    isSendingPrompt = false;
    updateSendButtonState();
  }
}

async function sendPrompt() {
  const prompt = promptInput.value;
  if (isAgentExecuting && !prompt.trim() && pendingAttachments.length === 0) {
    await triggerAction('stop');
    isAgentExecuting = false;
    updateSendButtonState();
    return;
  }
  if (isAgentExecuting && prompt.trim() && pendingAttachments.length === 0) {
    if (isListening) { isListening = false; micBtn.classList.remove('mic-recording'); try { recognition?.stop(); } catch { } }
    promptInput.value = ''; promptInput.style.height = 'auto';
    queuePromptMessage(prompt);
    updateSendButtonState();
    return;
  }
  if (!prompt.trim() && pendingAttachments.length === 0) { showToast('Enter a prompt or attach a file first.', true); promptInput.focus(); return; }
  if (isListening) { isListening = false; micBtn.classList.remove('mic-recording'); try { recognition?.stop(); } catch { } }
  isSendingPrompt = true;
  updateSendButtonState();
  try {
    if (pendingAttachments.length > 0) {
      for (const att of pendingAttachments) {
        const dataBase64 = await new Promise((res, rej) => {
          const r = new FileReader(); r.onload = () => res(String(r.result || '')); r.onerror = () => rej(new Error(`Failed to read ${att.name}`)); r.readAsDataURL(att.file);
        });
        await apiFetch('/api/chat-upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: att.name, mimeType: att.mimeType, dataBase64, windowTitle: activeWindowTitle || undefined }) });
        if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      }
      pendingAttachments = [];
      renderAttachPreview();
    }
    if (prompt.trim()) {
      agentTextAtSend = lastNonWorkingAgentText;
      await apiFetch('/api/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, windowTitle: activeWindowTitle || undefined }) });
      promptInput.value = ''; promptInput.style.height = 'auto';
      isAgentExecuting = true;
      lastPromptSentAt = Date.now();
    }
    showToast('Sent to Antigravity');
    setTimeout(() => refreshChat(true), 900);
  } catch (err) { showToast(err.message, true); } finally { isSendingPrompt = false; updateSendButtonState(); }
}

async function triggerAction(action) {
  try {
    const data = await apiFetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, windowTitle: activeWindowTitle || undefined }) });
    showToast(data.clickedLabel ? `Clicked: ${data.clickedLabel}` : `Action "${action}" sent`);
    setTimeout(() => refreshChat(true), 600);
  } catch (err) { showToast(err.message, true); }
}

// Screen
let isZoomed = false;
zoomScreenBtn.onclick = () => { isZoomed = !isZoomed; screenFrame.classList.toggle('zoomed', isZoomed); zoomScreenBtn.textContent = isZoomed ? '2x' : '1x'; };
fullscreenScreenBtn.onclick = async () => { try { document.fullscreenElement ? await document.exitFullscreen() : await screenCard.requestFullscreen?.(); } catch { } };

async function refreshScreenshot(silent = false) {
  if (silent && autoRefreshPaused) return;
  if (!getApiKey()) return;
  if (!silent) setButtonLoading(refreshScreenBtn, true, '...', 'Refresh');
  try {
    const res = await fetch(apiUrl(withWindowQuery('/api/screenshot')), { headers: { 'x-api-key': getApiKey() } });
    if (!res.ok) throw new Error((await parseJsonResponse(res)).error || `HTTP ${res.status}`);
    const blob = await res.blob();
    if (currentScreenshotUrl) URL.revokeObjectURL(currentScreenshotUrl);
    currentScreenshotUrl = URL.createObjectURL(blob);
    screenFrame.classList.add('has-image');
    screenFrame.innerHTML = `<img id="screenImg" src="${currentScreenshotUrl}" alt="IDE Screen" />`;
  } catch (err) { if (!silent) showToast(err.message, true); }
  finally { if (!silent) setButtonLoading(refreshScreenBtn, false, '...', 'Refresh'); }
}

screenFrame.addEventListener('click', async (e) => {
  const img = $('screenImg'); if (!img) return;
  const r = img.getBoundingClientRect(); if (!r.width || !r.height) return;
  const xRatio = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const yRatio = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  const fr = screenFrame.getBoundingClientRect();
  const dot = document.createElement('span'); dot.className = 'tap-indicator';
  dot.style.left = `${e.clientX - fr.left + screenFrame.scrollLeft}px`;
  dot.style.top = `${e.clientY - fr.top + screenFrame.scrollTop}px`;
  screenFrame.appendChild(dot); setTimeout(() => dot.remove(), 550);
  try {
    await apiFetch('/api/click', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ xRatio, yRatio, windowTitle: activeWindowTitle || undefined }) });
    setTimeout(() => refreshScreenshot(true), 600);
  } catch (err) { showToast(err.message, true); }
});

async function scrollScreen(direction) {
  try {
    await apiFetch('/api/scroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ direction, amount: 500, windowTitle: activeWindowTitle || undefined }) });
    setTimeout(() => refreshScreenshot(true), 350);
  } catch (err) { showToast(err.message, true); }
}

// Terminal + History
const termHistory = [];
let termHistoryIdx = 0;
$('termPrevBtn').onclick = () => {
  if (termHistoryIdx > 0) { termHistoryIdx--; termCmdInput.value = termHistory[termHistoryIdx]; }
};
$('termNextBtn').onclick = () => {
  if (termHistoryIdx < termHistory.length - 1) { termHistoryIdx++; termCmdInput.value = termHistory[termHistoryIdx]; }
  else { termHistoryIdx = termHistory.length; termCmdInput.value = ''; }
};
copyTermBtn.onclick = async () => {
  try { await navigator.clipboard.writeText(termOutput.textContent); showToast('Copied output'); } catch { showToast('Copy failed', true); }
};
clearTermBtn.onclick = () => { termOutput.textContent = '$ Ready.'; };

async function runTerminalCommand(cmdOverride = null) {
  const project = getSelectedProject();
  const command = (cmdOverride ?? termCmdInput.value).trim();
  if (!command) { showToast('Enter a command.', true); return; }
  if (!termHistory.includes(command)) termHistory.push(command);
  termHistoryIdx = termHistory.length;
  termCmdInput.value = '';
  runCmdBtn.disabled = true;
  runCmdBtn.innerHTML = '<span class="spinner"></span>';
  termOutput.textContent = `$ ${command}\nRunning in ${project}...`;
  try {
    const res = await fetch(apiUrl('/api/terminal'), { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getApiKey()}`, 'x-api-key': getApiKey() }, body: JSON.stringify({ project, command }) });
    const data = await parseJsonResponse(res);
    const parts = [`$ ${command} (exit ${data.exitCode ?? '?'})`];
    if (data.stdout) parts.push(data.stdout.trimEnd());
    if (data.stderr) parts.push(`[stderr]\n${data.stderr.trimEnd()}`);
    if (!data.stdout && !data.stderr && data.error) parts.push(`[error] ${data.error}`);
    termOutput.textContent = parts.join('\n\n');
    if (termAutoScroll.checked) termOutput.scrollTop = termOutput.scrollHeight;
  } catch (err) { termOutput.textContent = `$ ${command}\n[error] ${err.message}`; }
  finally { runCmdBtn.disabled = false; runCmdBtn.innerHTML = SEND_ARROW_SVG; }
}

// Git Terminal
$('clearGitTermBtn').onclick = () => { $('gitTermOutput').textContent = '$ Ready for git commands.'; };
async function runGitTerminalCommand(cmdOverride = null) {
  const project = getSelectedProject();
  const command = (cmdOverride ?? $('gitCmdInput').value).trim();
  if (!command) { showToast('Enter a git command.', true); return; }
  $('gitCmdInput').value = '';
  $('gitTermOutput').textContent = `$ ${command}\nRunning...`;
  try {
    const data = await apiFetch('/api/terminal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project, command }),
    });
    const parts = [`$ ${command} (exit ${data.exitCode ?? 0})`];
    if (data.stdout) parts.push(data.stdout.trimEnd());
    if (data.stderr) parts.push(`[stderr]\n${data.stderr.trimEnd()}`);
    $('gitTermOutput').textContent = parts.join('\n\n');
    loadGitStatus();
  } catch (err) { $('gitTermOutput').textContent = `$ ${command}\n[error] ${err.message}`; }
}
document.querySelectorAll('[data-git-cmd]').forEach((b) => { b.onclick = () => runGitTerminalCommand(b.dataset.gitCmd); });
document.querySelectorAll('[data-git-prefill]').forEach((b) => {
  b.onclick = () => {
    const inp = $('gitCmdInput');
    inp.value = b.dataset.gitPrefill || '';
    inp.focus();
    const qIdx = inp.value.lastIndexOf('"');
    if (qIdx > 0) inp.setSelectionRange(qIdx, qIdx);
  };
});
$('runGitCmdBtn').onclick = () => runGitTerminalCommand();
$('gitCmdInput').onkeydown = (e) => { if (e.key === 'Enter') runGitTerminalCommand(); };

const FOLDER_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--accent);flex-shrink:0"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';

// Git
function renderDiff(diffText) {
  gitDiffBox.innerHTML = '';
  gitDiffBox.classList.remove('hidden');
  (diffText || '').split(/\r?\n/).forEach((line) => {
    const d = document.createElement('div'); d.className = 'diff-line';
    if (line.startsWith('+') && !line.startsWith('+++')) d.classList.add('add');
    else if (line.startsWith('-') && !line.startsWith('---')) d.classList.add('del');
    else if (line.startsWith('@@')) d.classList.add('hunk');
    d.textContent = line || ' ';
    gitDiffBox.appendChild(d);
  });
}

async function loadGitDiff(filePath = '') {
  try {
    const p = new URLSearchParams({ project: getSelectedProject() || '.' });
    if (filePath) p.set('file', filePath);
    renderDiff((await apiFetch(`/api/git/diff?${p}`)).diff);
  } catch (err) { showToast(err.message, true); }
}

async function loadGitStatus() {
  try {
    const data = await apiFetch(`/api/git/status?project=${encodeURIComponent(getSelectedProject() || '.')}`);
    lastGitFilesCount = data.isGitRepo ? (data.files?.length || 0) : 0;
    if (!data.isGitRepo) { gitBranchLabel.textContent = 'Not a git repo'; gitFileList.innerHTML = '<div class="empty-state">Not a git repository.</div>'; gitDiffBox.classList.add('hidden'); return; }
    gitBranchLabel.textContent = data.branch || 'HEAD';
    gitFileList.innerHTML = '';
    if (!data.files?.length) { gitFileList.innerHTML = '<div class="empty-state">Working tree clean.</div>'; gitDiffBox.classList.add('hidden'); return; }
    data.files.forEach((f) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'file-item';
      const cls = f.status.startsWith('D') ? 'D' : (f.status.startsWith('A') || f.status.startsWith('?') ? 'A' : 'M');
      b.innerHTML = `<span class="file-left"><span class="git-badge ${cls}">${f.status}</span><span class="mono">${f.path}</span></span>`;
      b.onclick = () => loadGitDiff(f.path);
      gitFileList.appendChild(b);
    });
  } catch (err) { showToast(err.message, true); }
}

async function doGitCommit(push) {
  const message = gitCommitMsg.value.trim();
  if (!message) { showToast('Enter a commit message.', true); gitCommitMsg.focus(); return; }
  if (push) {
    const ok = await openDialog({ title: 'Commit & Push', message: `Push changes with message "${message}" to remote?`, confirmLabel: 'Commit & Push' });
    if (!ok) return;
  }
  const btn = gitCommitBtn;
  const idle = '↑ Commit';
  setButtonLoading(btn, true, push ? 'Pushing...' : 'Committing...', idle);
  try {
    const data = await apiFetch('/api/git/commit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: getSelectedProject() || '.', message, push }) });
    gitCommitMsg.value = '';
    showToast(push ? 'Committed & pushed!' : 'Committed!');
    if (data.output) renderDiff(data.output);
    loadGitStatus();
  } catch (err) { showToast(err.message, true); } finally { setButtonLoading(btn, false, push ? 'Pushing...' : 'Committing...', idle); }
}

// Browse Modal (uses /api/fs/list with git badges)
let curBrowseDir = '', curBrowseParent = null, curBrowseHome = '';
async function loadBrowseDir(dir = '') {
  try {
    const data = await apiFetch(`/api/fs/list${dir ? `?path=${encodeURIComponent(dir)}` : ''}`);
    curBrowseDir = data.currentDir || ''; curBrowseParent = data.parentDir ?? null; curBrowseHome = data.homeDir || '';
    $('browseCurrentPath').textContent = curBrowseDir || 'Drives';
    $('browseUpBtn').disabled = curBrowseParent === null;
    const drivesEl = $('browseDrives'); drivesEl.innerHTML = '';
    (data.drives || []).forEach((d) => { const p = document.createElement('button'); p.type = 'button'; p.className = 'chip'; p.textContent = d; p.onclick = () => loadBrowseDir(d); drivesEl.appendChild(p); });
    const listEl = $('browseFolderList'); listEl.innerHTML = '';
    const dirs = (data.entries || []).filter((e) => e.type === 'dir' || e.type === 'drive');
    if (!dirs.length) { listEl.innerHTML = '<div class="empty-state">No subfolders.</div>'; return; }
    dirs.forEach((f) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'file-item';
      const gitBadge = f.isGitRepo ? '<span class="git-badge A" style="margin-left:6px;">git</span>' : '';
      b.innerHTML = `<span class="file-left">${FOLDER_SVG}<span>${f.name}</span>${gitBadge}</span>`;
      b.onclick = () => loadBrowseDir(f.path); listEl.appendChild(b);
    });
  } catch (err) { showToast(err.message, true); }
}

// Tab Navigation
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${target}`));
    if (target === 'git') loadGitStatus();
    if (target === 'screen' && !currentScreenshotUrl) refreshScreenshot(true);
    if (target === 'system') loadSystemHealth();
  });
});

// Bindings
serverUrlInput.value = localStorage.getItem(STORAGE_SERVER) || window.location.origin;
if (localStorage.getItem(STORAGE_KEY)) apiKeyInput.value = localStorage.getItem(STORAGE_KEY);
serverUrlInput.addEventListener('input', () => localStorage.setItem(STORAGE_SERVER, serverUrlInput.value.trim().replace(/\/+$/, '') || window.location.origin));
serverUrlInput.addEventListener('change', () => { checkHealth(); loadUnifiedProjects(); loadModels(); if (wsSocket) wsSocket.close(); connectWebSocket(); });
apiKeyInput.addEventListener('input', () => localStorage.setItem(STORAGE_KEY, apiKeyInput.value));
apiKeyInput.addEventListener('change', () => { checkHealth(); loadUnifiedProjects(); loadModels(); if (wsSocket) wsSocket.close(); connectWebSocket(); });
settingsToggleBtn.onclick = () => apiKeyDrawer.classList.toggle('hidden');
toggleKeyBtn.onclick = () => { const h = apiKeyInput.type === 'password'; apiKeyInput.type = h ? 'text' : 'password'; toggleKeyBtn.textContent = h ? 'Hide' : 'Show'; };
statusBadge.onclick = () => { checkHealth(); loadUnifiedProjects(); loadModels(); if (!wsSocket) connectWebSocket(); };
folderBarBtn.onclick = () => { $('browseModal').classList.remove('hidden'); loadBrowseDir(activeProjectsDirPath || curBrowseDir); };
closeWindowBtn.onclick = async () => {
  if (!activeWindowTitle) return;
  const ok = await openDialog({ title: 'Close Window', message: `Close Antigravity window "${activeWindowTitle}"?`, confirmLabel: 'Close Window', danger: true });
  if (!ok) return;
  try {
    await apiFetch('/api/windows/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ windowTitle: activeWindowTitle }) });
    showToast(`Closed ${activeWindowTitle}`);
    await loadUnifiedProjects();
    await syncActiveProjectUI(folderBarPath.textContent || '.');
  } catch (err) { showToast(err.message, true); }
};

refreshChatBtn.onclick = () => refreshChat(false);
autoChatBtn.onclick = () => {
  autoChatEnabled = !autoChatEnabled;
  autoChatBtn.classList.toggle('active', autoChatEnabled);
  clearInterval(chatInterval);
  if (autoChatEnabled) { refreshChat(true); chatInterval = setInterval(() => refreshChat(true), 3000); }
};
document.querySelectorAll('[data-action]').forEach((b) => { b.onclick = () => triggerAction(b.dataset.action); });
sendBtn.onclick = sendPrompt;
refreshScreenBtn.onclick = () => refreshScreenshot(false);
autoScreenToggle.onchange = () => { clearInterval(screenInterval); if (autoScreenToggle.checked) { refreshScreenshot(true); screenInterval = setInterval(() => refreshScreenshot(true), 4000); } };
scrollUpBtn.onclick = () => scrollScreen('up');
scrollDownBtn.onclick = () => scrollScreen('down');
document.querySelectorAll('[data-cmd]').forEach((b) => { b.onclick = () => runTerminalCommand(b.dataset.cmd); });
runCmdBtn.onclick = () => runTerminalCommand();
termCmdInput.onkeydown = (e) => { if (e.key === 'Enter') runTerminalCommand(); };
refreshGitBtn.onclick = loadGitStatus;
$('gitFullDiffBtn').onclick = () => loadGitDiff('');
gitCommitBtn.onclick = () => doGitCommit(Boolean($('gitPushCheck').checked));

$('closeBrowseBtn').onclick = () => $('browseModal').classList.add('hidden');
$('browseHomeBtn').onclick = () => loadBrowseDir(curBrowseHome);
$('browseUpBtn').onclick = () => { if (curBrowseParent) loadBrowseDir(curBrowseParent); };
let pendingSwitchTargetDir = '';
async function executeFolderSwitch(targetDir, resolution = null) {
  if (!targetDir) return;
  const folderName = targetDir.split(/[\\/]/).filter(Boolean).pop() || targetDir;
  setButtonLoading($('openThisFolderBtn'), true, 'Opening...', 'Open This Folder');
  try {
    if (resolution === 'save_accept') {
      await apiFetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'accept', windowTitle: activeWindowTitle || undefined }) }).catch(() => { });
      await apiFetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', windowTitle: activeWindowTitle || undefined }) }).catch(() => { });
      await new Promise((r) => setTimeout(r, 350));
    } else if (resolution === 'dont_save') {
      await apiFetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reject', windowTitle: activeWindowTitle || undefined }) }).catch(() => { });
      await new Promise((r) => setTimeout(r, 250));
    }
    await apiFetch('/api/projects/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: targetDir }) });
    $('browseModal').classList.add('hidden');
    $('folderSwitchModal').classList.add('hidden');
    localStorage.setItem(STORAGE_PROJECT, '.');
    await waitForWindow(folderName, 8000);
    await loadUnifiedProjects(folderName);
    showToast(`Switched to ${folderName}`);
    await syncActiveProjectUI(folderName);
  } catch (err) { showToast(err.message, true); } finally { setButtonLoading($('openThisFolderBtn'), false, 'Opening...', 'Open This Folder'); }
}

$('openThisFolderBtn').onclick = async () => {
  if (!curBrowseDir) return;
  const isDifferent = activeProjectsDirPath && curBrowseDir.toLowerCase() !== activeProjectsDirPath.toLowerCase();
  if (isDifferent && (hasPendingAccept || lastGitFilesCount > 0)) {
    pendingSwitchTargetDir = curBrowseDir;
    const countLabel = lastGitFilesCount > 0 ? `${lastGitFilesCount} modified file(s)` : 'unaccepted changes';
    $('folderSwitchMessage').textContent = `The current project has ${countLabel}. Save or reject changes before switching to:\n${curBrowseDir}`;
    $('folderSwitchModal').classList.remove('hidden');
    return;
  }
  await executeFolderSwitch(curBrowseDir, null);
};
$('folderSwitchCancelBtn').onclick = () => { pendingSwitchTargetDir = ''; $('folderSwitchModal').classList.add('hidden'); };
$('folderSwitchSaveBtn').onclick = async () => { const d = pendingSwitchTargetDir; pendingSwitchTargetDir = ''; await executeFolderSwitch(d, 'save_accept'); };
$('folderSwitchDontSaveBtn').onclick = async () => { const d = pendingSwitchTargetDir; pendingSwitchTargetDir = ''; await executeFolderSwitch(d, 'dont_save'); };

// System Health & Power Controls
async function loadSystemHealth() {
  if (!getApiKey()) return;
  try {
    const d = await apiFetch('/api/system');
    systemHealthPill.textContent = `CPU ${d.cpuPercent}% · RAM ${d.ramPercent}%`;
    systemHealthPill.classList.remove('hidden');
    if ($('sysCpuLabel')) $('sysCpuLabel').textContent = `${d.cpuPercent}%`;
    if ($('sysRamLabel')) $('sysRamLabel').textContent = `${d.ramPercent}% (${d.ramUsedGb}/${d.ramTotalGb} GB)`;
    if ($('sysUptimeLabel')) {
      const hrs = Math.floor((d.uptimeSec || 0) / 3600);
      const mins = Math.floor(((d.uptimeSec || 0) % 3600) / 60);
      $('sysUptimeLabel').textContent = `${hrs}h ${mins}m`;
    }
  } catch { }
}

async function triggerSystemPower(action) {
  try {
    const d = await apiFetch('/api/system/power', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    $('sysPowerOutput').classList.remove('hidden');
    $('sysPowerOutputText').textContent = d.message || `Executed ${action}.`;
    showToast(d.message || `Executed ${action}`);
  } catch (err) {
    $('sysPowerOutput').classList.remove('hidden');
    $('sysPowerOutputText').textContent = `[error] ${err.message}`;
    showToast(err.message, true);
  }
}

$('refreshSysBtn').onclick = loadSystemHealth;
$('sysRestartBtn').onclick = () => triggerSystemPower('restart');
$('sysStopBtn').onclick = async () => {
  const ok = await openDialog({
    title: 'Stop Server?',
    message: 'This will stop the Antigravity Remote server until started again on your PC.',
    confirmLabel: 'Stop Server',
    danger: true,
  });
  if (ok) triggerSystemPower('stop');
};
$('sysShutdownBtn').onclick = async () => {
  const step1 = await openDialog({
    title: 'Shutdown Host PC?',
    message: 'This will power off your computer immediately. Unsaved work may be lost.',
    confirmLabel: 'Continue',
    danger: true,
  });
  if (!step1) return;
  const step2 = await openDialog({
    title: 'Final Confirmation',
    message: 'Are you sure you want to shut down your PC right now?',
    confirmLabel: 'Yes, Shutdown Now',
    danger: true,
  });
  if (step2) triggerSystemPower('shutdown');
};

loadSystemHealth();
setInterval(loadSystemHealth, 5000);

// WebSocket Live Sync
let wsSocket = null, wsRetryMs = 1000, wsReconnectTimer = null;
function setWsStatus(state) {
  wsStatusBadge.className = state === 'live' ? 'pill connected' : state === 'reconnecting' ? 'pill warn' : 'pill';
  wsStatusText.textContent = state === 'live' ? 'Live' : state === 'reconnecting' ? 'Reconnecting' : 'Polling';
}
function sendWsSubscribe() {
  if (wsSocket?.readyState === WebSocket.OPEN) {
    wsSocket.send(JSON.stringify({ type: 'subscribe', windowTitle: activeWindowTitle || '' }));
  }
}
function connectWebSocket() {
  const apiKey = getApiKey();
  if (!apiKey) { setWsStatus('polling'); return; }
  if (wsSocket && (wsSocket.readyState === WebSocket.OPEN || wsSocket.readyState === WebSocket.CONNECTING)) return;
  try {
    const base = new URL(getServerUrl());
    const wsUrl = `${base.protocol === 'https:' ? 'wss:' : 'ws:'}//${base.host}/ws?key=${encodeURIComponent(apiKey)}`;
    wsSocket = new WebSocket(wsUrl);
    wsSocket.onopen = () => { wsRetryMs = 1000; setWsStatus('live'); sendWsSubscribe(); };
    wsSocket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'chat_update' && Array.isArray(msg.messages)) {
          if ((msg.windowTitle ?? '') !== (activeWindowTitle || '')) return;
          renderChatMessages(msg.messages, true);
          updatePendingActionHighlights(msg.pendingActions);
        }
      } catch { }
    };
    wsSocket.onclose = (ev) => {
      wsSocket = null;
      if (ev.code === 4001) {
        setWsStatus('polling');
        if (/revoked/i.test(ev.reason || '')) {
          handleSessionRevoked('Session revoked by host PC. Please pair again.');
        }
        return;
      }
      setWsStatus('reconnecting');
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(() => { wsRetryMs = Math.min(15000, wsRetryMs * 2); connectWebSocket(); }, wsRetryMs);
    };
    wsSocket.onerror = () => setWsStatus('polling');
  } catch { setWsStatus('polling'); }
}

// 2-Step OTP Pairing Flow
let activeChallengeId = '';
let otpCooldownTimer = null;

function detectBrowserDeviceName() {
  const ua = navigator.userAgent || '';
  const browser = /Edg/i.test(ua) ? 'Edge' : /Chrome/i.test(ua) ? 'Chrome' : /Firefox/i.test(ua) ? 'Firefox' : /Safari/i.test(ua) ? 'Safari' : 'Browser';
  const osName = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : 'Web';
  return `${browser} (${osName})`;
}

function showOtpError(msg = '') {
  const el = $('otpErrorText');
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}

function startOtpCooldown(sec = 15) {
  clearInterval(otpCooldownTimer);
  const btn = $('otpResendBtn');
  let left = sec;
  btn.disabled = true;
  btn.textContent = `Resend (${left}s)`;
  otpCooldownTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(otpCooldownTimer);
      btn.disabled = false;
      btn.textContent = 'Resend Code';
    } else {
      btn.textContent = `Resend (${left}s)`;
    }
  }, 1000);
}

async function requestOtpChallenge() {
  showOtpError('');
  const deviceName = ($('otpDeviceInput').value || detectBrowserDeviceName()).trim();
  $('otpDeviceInput').value = deviceName;
  try {
    const res = await fetch(apiUrl('/api/pair/request'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName, clientType: 'web' }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok || !data.ok) {
      if (data.cooldownSec) startOtpCooldown(data.cooldownSec);
      showOtpError(data.error || 'Failed to request pairing code.');
      return;
    }
    activeChallengeId = data.challengeId;
    $('otpStatusMsg').textContent = `Code sent to your PC terminal (expires in ${data.expiresInSec || 120}s).`;
    startOtpCooldown(15);
    $('otpCodeInput').focus();
  } catch (err) {
    showOtpError(err.message || 'Unable to reach PC server.');
  }
}

async function submitOtpVerification() {
  const code = ($('otpCodeInput').value || '').replace(/\D+/g, '').trim();
  if (code.length !== 6) {
    showOtpError('Enter the 6-digit numeric code.');
    $('otpCodeInput').focus();
    return;
  }
  if (!activeChallengeId) {
    await requestOtpChallenge();
    return;
  }
  showOtpError('');
  setButtonLoading($('otpVerifyBtn'), true, 'Verifying...', 'Verify & Pair');
  try {
    const res = await fetch(apiUrl('/api/pair/verify'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: activeChallengeId, code }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok || !data.ok || !data.token) {
      showOtpError(data.error || 'Incorrect pairing code.');
      return;
    }
    localStorage.setItem(STORAGE_KEY, data.token);
    apiKeyInput.value = data.token;
    $('otpPairModal').classList.add('hidden');
    $('otpCodeInput').value = '';
    activeChallengeId = '';
    clearInterval(otpCooldownTimer);
    showToast(`Paired as ${data.deviceName || 'Web Device'}`);
    checkHealth();
    loadUnifiedProjects();
    loadModels();
    connectWebSocket();
  } catch (err) {
    showOtpError(err.message || 'Verification failed.');
  } finally {
    setButtonLoading($('otpVerifyBtn'), false, 'Verifying...', 'Verify & Pair');
  }
}

function openOtpPairingModal(reasonText = '') {
  if (reasonText) $('otpStatusMsg').textContent = reasonText;
  if (!$('otpDeviceInput').value) $('otpDeviceInput').value = detectBrowserDeviceName();
  $('otpCodeInput').value = '';
  $('otpPairModal').classList.remove('hidden');
  requestOtpChallenge();
}

function handleSessionRevoked(msg) {
  localStorage.removeItem(STORAGE_KEY);
  apiKeyInput.value = '';
  if (wsSocket) { try { wsSocket.close(); } catch { } wsSocket = null; }
  setStatus('error', 'Revoked');
  if ($('otpPairModal').classList.contains('hidden')) {
    openOtpPairingModal(msg || 'Your session was revoked from the host PC. Enter a new code to pair.');
  }
}

$('otpResendBtn').onclick = () => requestOtpChallenge();
$('otpVerifyBtn').onclick = () => submitOtpVerification();
$('otpCodeInput').onkeydown = (e) => { if (e.key === 'Enter') submitOtpVerification(); };
$('otpCodeInput').oninput = () => {
  $('otpCodeInput').value = $('otpCodeInput').value.replace(/\D+/g, '').slice(0, 6);
};
$('otpUseKeyBtn').onclick = () => {
  $('otpPairModal').classList.add('hidden');
  apiKeyDrawer.classList.remove('hidden');
  apiKeyInput.focus();
};

if (shouldStartOtpPairing || !getApiKey()) {
  openOtpPairingModal();
} else {
  checkHealth();
  loadUnifiedProjects();
  loadModels();
  connectWebSocket();
}
