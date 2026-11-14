// DOM Elements
const navItems = document.querySelectorAll('.nav-item');
const tabContents = document.querySelectorAll('.tab-content');
const viewTitle = document.getElementById('view-title');
const viewSubtitle = document.getElementById('view-subtitle');

const globalStatus = document.getElementById('global-status');
const globalDot = document.getElementById('global-dot');
const statNick = document.getElementById('stat-nick');
const statTime = document.getElementById('stat-time');
const statMode = document.getElementById('stat-mode');
const statModeDesc = document.getElementById('stat-mode-desc');
const statWs = document.getElementById('stat-ws');
const statWsDesc = document.getElementById('stat-ws-desc');

const gameStream = document.getElementById('game-stream');
const canvasWrap = document.getElementById('canvas-wrap');
const clickStatus = document.getElementById('click-status');

const btnToggleBot = document.getElementById('btn-toggle-bot');
const btnTakeControl = document.getElementById('btn-take-control');
const btnReload = document.getElementById('btn-reload');

// Settings Elements
const cfgStorage = document.getElementById('cfg-storage');
const btnPasteStorage = document.getElementById('btn-paste-storage');
const btnSaveAccount = document.getElementById('btn-save-account');

const optModeLocal = document.getElementById('opt-mode-local');
const optModeProxy = document.getElementById('opt-mode-proxy');
const proxyFields = document.getElementById('proxy-fields');
const cfgProxyServer = document.getElementById('cfg-proxy-server');
const cfgProxyUser = document.getElementById('cfg-proxy-user');
const cfgProxyPass = document.getElementById('cfg-proxy-pass');
const btnSaveProxy = document.getElementById('btn-save-proxy');

const cfgMinimizeTray = document.getElementById('cfg-minimize-tray');
const cfgWatchdog = document.getElementById('cfg-watchdog');
const btnSaveSettings = document.getElementById('btn-save-settings');

let isBotRunning = true;
let currentConfig = {};

// ==========================================
// TAB NAVIGATION
// ==========================================
const TAB_TITLES = {
  dashboard: { title: 'Painel de Controle Ao Vivo', sub: 'Monitoramento e interação em tempo real' },
  account: { title: 'Autenticação da Conta', sub: 'Gerencie seu token de acesso e LocalStorage' },
  proxy: { title: 'Rede & Proxy Residencial', sub: 'Escolha entre conexão direta ou proxy' },
  settings: { title: 'Ajustes do Aplicativo', sub: 'Configurações de bandeja e auto-recuperação' }
};

navItems.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tabName = btn.getAttribute('data-tab');

    navItems.forEach((n) => n.classList.remove('active'));
    tabContents.forEach((t) => t.classList.remove('active'));

    btn.classList.add('active');
    document.getElementById(`tab-${tabName}`).classList.add('active');

    if (TAB_TITLES[tabName]) {
      viewTitle.innerText = TAB_TITLES[tabName].title;
      viewSubtitle.innerText = TAB_TITLES[tabName].sub;
    }
  });
});

// ==========================================
// LOAD & POPULATE CONFIG
// ==========================================
async function initApp() {
  currentConfig = await window.api.loadConfig();

  // Populate Account tab
  cfgStorage.value = currentConfig.localStorageJson || '';

  // Populate Proxy tab
  if (currentConfig.mode === 'proxy') {
    optModeProxy.classList.add('selected');
    optModeLocal.classList.remove('selected');
    optModeProxy.querySelector('input').checked = true;
    proxyFields.style.display = 'block';
    statMode.innerText = 'Proxy Residencial';
    statModeDesc.innerText = 'Tráfego mascarado';
  } else {
    optModeLocal.classList.add('selected');
    optModeProxy.classList.remove('selected');
    optModeLocal.querySelector('input').checked = true;
    proxyFields.style.display = 'none';
    statMode.innerText = 'Local (Residencial)';
    statModeDesc.innerText = 'Sem risco de bloqueio';
  }

  cfgProxyServer.value = currentConfig.proxyServer || '';
  cfgProxyUser.value = currentConfig.proxyUser || '';
  cfgProxyPass.value = currentConfig.proxyPass || '';

  // Populate Settings
  cfgMinimizeTray.checked = currentConfig.minimizeToTray !== false;
  cfgWatchdog.checked = currentConfig.autoRestartWatchdog !== false;
}

// Mode Radio toggle
optModeLocal.addEventListener('click', () => {
  optModeLocal.classList.add('selected');
  optModeProxy.classList.remove('selected');
  optModeLocal.querySelector('input').checked = true;
  proxyFields.style.display = 'none';
});

optModeProxy.addEventListener('click', () => {
  optModeProxy.classList.add('selected');
  optModeLocal.classList.remove('selected');
  optModeProxy.querySelector('input').checked = true;
  proxyFields.style.display = 'block';
});

// Paste button
btnPasteStorage.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    cfgStorage.value = text;
    showToast('JSON colado com sucesso!');
  } catch (err) {
    alert('Erro ao colar: ' + err.message);
  }
});

// Save Account
btnSaveAccount.addEventListener('click', async () => {
  await window.api.saveConfig({ localStorageJson: cfgStorage.value });
  showToast('Sessão salva! Reiniciando bot...');
  await window.api.startBot();
});

// Save Proxy
btnSaveProxy.addEventListener('click', async () => {
  const mode = document.querySelector('input[name="conn-mode"]:checked').value;
  await window.api.saveConfig({
    mode,
    proxyServer: cfgProxyServer.value.trim(),
    proxyUser: cfgProxyUser.value.trim(),
    proxyPass: cfgProxyPass.value.trim()
  });
  showToast('Configurações de rede salvas! Reiniciando bot...');
  await window.api.startBot();
});

// Save Settings
btnSaveSettings.addEventListener('click', async () => {
  await window.api.saveConfig({
    minimizeToTray: cfgMinimizeTray.checked,
    autoRestartWatchdog: cfgWatchdog.checked
  });
  showToast('Ajustes salvos com sucesso!');
});

// ==========================================
// INTERACTIVE CLICK ON CANVAS
// ==========================================
canvasWrap.addEventListener('pointerdown', async (e) => {
  const rect = gameStream.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const clickX = e.clientX - rect.left;
  const clickY = e.clientY - rect.top;

  // Virtual game viewport is 1200x800
  const scaleX = 1200 / rect.width;
  const scaleY = 800 / rect.height;
  const x = Math.round(clickX * scaleX);
  const y = Math.round(clickY * scaleY);

  // Visual Ripple
  const ripple = document.createElement('div');
  ripple.className = 'click-ripple';
  ripple.style.left = clickX + 'px';
  ripple.style.top = clickY + 'px';
  canvasWrap.appendChild(ripple);
  setTimeout(() => ripple.remove(), 400);

  clickStatus.innerText = `Clicando em (${x}, ${y})...`;

  const res = await window.api.sendClick(x, y);
  if (res && res.success) {
    clickStatus.innerText = `Clique executado em (${x}, ${y})!`;
  }
});

// ==========================================
// QUICK ACTIONS
// ==========================================
btnTakeControl.addEventListener('click', async () => {
  clickStatus.innerText = 'Acionando retomada de sessão...';
  await window.api.takeControl();
});

btnReload.addEventListener('click', async () => {
  clickStatus.innerText = 'Recarregando o jogo...';
  await window.api.reloadGame();
});

btnToggleBot.addEventListener('click', async () => {
  if (isBotRunning) {
    await window.api.stopBot();
    isBotRunning = false;
    btnToggleBot.innerText = '▶ Iniciar Bot';
    btnToggleBot.classList.remove('btn-primary');
    btnToggleBot.classList.add('btn-action');
    globalDot.style.background = '#f59e0b';
    globalStatus.innerText = 'Pausado';
  } else {
    await window.api.startBot();
    isBotRunning = true;
    btnToggleBot.innerText = '⏸ Pausar Bot';
    btnToggleBot.classList.add('btn-primary');
    btnToggleBot.classList.remove('btn-action');
    globalDot.style.background = '#10b981';
  }
});

// ==========================================
// STREAM & TELEMETRY LISTENERS
// ==========================================
window.api.onScreenFrame((dataUrl) => {
  if (dataUrl) {
    gameStream.src = dataUrl;
  }
});

window.api.onStatusChange((text) => {
  globalStatus.innerText = text;
  if (text.includes('Bloqueado')) {
    globalDot.style.background = '#ef4444';
  } else if (text.includes('Farmando') || text.includes('carregado')) {
    globalDot.style.background = '#10b981';
  } else {
    globalDot.style.background = '#3b82f6';
  }
});

window.api.onTelemetryUpdate((data) => {
  if (data.nick) statNick.innerText = data.nick;

  // Format Elapsed Time
  const h = String(Math.floor(data.elapsedSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((data.elapsedSec % 3600) / 60)).padStart(2, '0');
  const s = String(data.elapsedSec % 60).padStart(2, '0');
  statTime.innerText = `${h}:${m}:${s}`;

  if (data.isBlocked) {
    statWs.innerText = 'Bloqueado';
    statWs.className = 'stat-value text-red';
    statWsDesc.innerText = 'Provedor banido';
  } else if (data.isOnline) {
    statWs.innerText = 'Conectado';
    statWs.className = 'stat-value text-green';
    statWsDesc.innerText = 'WebSocket Ativo';
  } else {
    statWs.innerText = 'Conectando...';
    statWs.className = 'stat-value text-purple';
    statWsDesc.innerText = 'Handshake pendente';
  }
});

function showToast(msg) {
  clickStatus.innerText = msg;
}

// Start app
initApp();
