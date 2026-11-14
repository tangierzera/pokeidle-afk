const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');

// Path to user settings in AppData
const CONFIG_FILE = path.join(app.getPath('userData'), 'pokeidle_config.json');

// Preload bundled session
let defaultSession = '';
try {
  const bundledPath = path.join(__dirname, 'default_session.json');
  if (fs.existsSync(bundledPath)) {
    defaultSession = fs.readFileSync(bundledPath, 'utf8').trim();
  }
} catch (e) {}

// Default initial config (preloaded with Adriel's account)
let config = {
  mode: 'local', // 'local' (usa IP do PC sem bloqueio) ou 'proxy' (usa proxy configurado)
  targetUrl: 'https://pokeidle.io/app',
  localStorageJson: defaultSession,
  proxyServer: '',
  proxyUser: '',
  proxyPass: '',
  minimizeToTray: true,
  autoRestartWatchdog: true
};

// Try to preload from local .env if available
try {
  const possiblePaths = [
    path.join(__dirname, '..', '.env'),
    path.join(process.cwd(), '.env'),
    path.join(path.dirname(process.execPath), '.env')
  ];
  for (const envPath of possiblePaths) {
    if (fs.existsSync(envPath)) {
      const envContent = fs.readFileSync(envPath, 'utf8');
      const match = envContent.match(/LOCAL_STORAGE_JSON=(['"])(.*?)\1/s) || envContent.match(/LOCAL_STORAGE_JSON=(.*)/);
      if (match && match[2]) {
        config.localStorageJson = match[2].trim();
        break;
      }
    }
  }
} catch (e) {
  /* ignore */
}

// Load saved config if exists
function loadSavedConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      config = { ...config, ...saved };
      if (!config.localStorageJson && defaultSession) {
        config.localStorageJson = defaultSession;
      }
    } else {
      saveCurrentConfig(config);
    }
  } catch (err) {
    console.error('Failed to load config:', err);
  }
}

function saveCurrentConfig(newCfg) {
  try {
    config = { ...config, ...newCfg };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
    return true;
  } catch (err) {
    console.error('Failed to save config:', err);
    return false;
  }
}

let mainWindow = null;
let botWindow = null;
let tray = null;
let isQuitting = false;
let screenCaptureInterval = null;
let telemetryInterval = null;
let sessionStartTime = Date.now();
let initialGold = null;
let initialXp = null;

// ==========================================
// PROXY AUTHENTICATION HANDLER
// ==========================================
app.on('login', (event, webContents, request, authInfo, callback) => {
  if (authInfo.isProxy && config.proxyUser && config.proxyPass) {
    event.preventDefault();
    callback(config.proxyUser, config.proxyPass);
  }
});

// ==========================================
// CREATE MAIN WINDOW (UI)
// ==========================================
function createMainWindow() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : null;

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 980,
    minHeight: 650,
    title: 'PokeIdle AFK Pro',
    icon,
    frame: true,
    backgroundColor: '#0d0d11',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (e) => {
    if (!isQuitting && config.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();

      if (Notification.isSupported()) {
        new Notification({
          title: 'PokeIdle AFK Pro',
          body: 'O bot continua farmando em segundo plano! Clique no ícone perto do relógio para reabrir.',
          icon
        }).show();
      }
    }
  });
}

// ==========================================
// SYSTEM TRAY SETUP
// ==========================================
function setupTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  if (!fs.existsSync(iconPath)) return;

  const trayIcon = nativeImage.createFromPath(iconPath);
  tray = new Tray(trayIcon);
  tray.setToolTip('PokeIdle AFK Pro - Farmando em segundo plano');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Abrir Painel',
      click: () => {
        mainWindow.show();
        mainWindow.focus();
      }
    },
    {
      label: '⚡ Retomar Sessão (Jogar Aqui)',
      click: () => triggerTakeControl()
    },
    { type: 'separator' },
    {
      label: 'Sair do PokeIdle Pro',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    mainWindow.show();
    mainWindow.focus();
  });
}

// ==========================================
// BOT RUNNER (HEADLESS CHROME IN ELECTRON)
// ==========================================
async function launchBot() {
  if (botWindow) {
    try {
      botWindow.destroy();
    } catch (e) {
      /* ignore */
    }
    botWindow = null;
  }

  clearInterval(screenCaptureInterval);
  clearInterval(telemetryInterval);
  sessionStartTime = Date.now();
  initialGold = null;
  initialXp = null;

  sendRendererStatus('Iniciando navegador isolado...');

  const botSession = require('electron').session.fromPartition('persist:pokeidle_runner');

  // Configure proxy if mode is 'proxy' and a proxy is specified
  if (config.mode === 'proxy' && config.proxyServer) {
    sendRendererStatus(`Configurando proxy: ${config.proxyServer}`);
    await botSession.setProxy({ proxyRules: config.proxyServer });
  } else {
    // Direct local residential connection (no proxy needed)
    sendRendererStatus('Usando conexão direta local (IP residencial livre de bloqueios)');
    await botSession.setProxy({ proxyRules: 'direct://' });
  }

  // Modern desktop user agent to bypass any anti-bot heuristics
  botSession.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
  );

  botWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false, // Run completely hidden in the background
    webPreferences: {
      session: botSession,
      backgroundThrottling: false, // NEVER throttle game loops/timers!
      nodeIntegration: false,
      contextIsolation: false
    }
  });

  // Inject session into LocalStorage before any scripts execute
  if (config.localStorageJson) {
    try {
      const parsedStorage = JSON.parse(config.localStorageJson);
      const injectScript = `
        try {
          const data = ${JSON.stringify(parsedStorage)};
          for (const [k, v] of Object.entries(data)) {
            localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
          }
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
          Object.defineProperty(document, 'hidden', { get: () => false });
          window.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true);
        } catch (e) {}
      `;
      await botWindow.webContents.executeJavaScriptInIsolatedWorld(999, [{ code: injectScript }]);
    } catch (err) {
      console.error('Failed to parse localStorageJson:', err);
    }
  }

  sendRendererStatus(`Navegando para ${config.targetUrl}...`);
  botWindow.loadURL(config.targetUrl);

  botWindow.webContents.on('did-finish-load', () => {
    sendRendererStatus('Jogo carregado! Sincronizando dados...');
    startMonitoringLoops();
  });

  botWindow.webContents.on('did-fail-load', (_, errorCode, errorDescription) => {
    sendRendererStatus(`Falha de conexão: ${errorDescription} (${errorCode})`);
  });
}

// ==========================================
// MONITORING & TELEMETRY LOOPS
// ==========================================
function startMonitoringLoops() {
  clearInterval(screenCaptureInterval);
  clearInterval(telemetryInterval);

  // Capture screen frame every 1000ms for live interactive view
  screenCaptureInterval = setInterval(async () => {
    if (!botWindow || botWindow.isDestroyed() || !mainWindow || mainWindow.isDestroyed()) return;

    try {
      const image = await botWindow.webContents.capturePage();
      const dataUrl = image.toDataURL({ quality: 50 });
      mainWindow.webContents.send('screen-frame', dataUrl);
    } catch (e) {
      /* ignore */
    }
  }, 1000);

  // Extract game telemetry and auto-dismiss popups every 3000ms
  telemetryInterval = setInterval(async () => {
    if (!botWindow || botWindow.isDestroyed() || !mainWindow || mainWindow.isDestroyed()) return;

    try {
      const telemetry = await botWindow.webContents.executeJavaScript(`
        (() => {
          // Auto-dismiss blockers
          const btnTomada = document.getElementById('sessao-tomada-jogar');
          if (btnTomada && btnTomada.offsetParent !== null) btnTomada.click();

          const btnAviso = document.getElementById('aviso-jogo-ok');
          if (btnAviso && btnAviso.offsetParent !== null) btnAviso.click();

          const btnTut = document.getElementById('tutorial-pular');
          if (btnTut && btnTut.offsetParent !== null) btnTut.click();

          // Extract game state
          const bodyText = document.body ? document.body.innerText : '';
          const nick = window.estado?.eu?.nick || (document.getElementById('pf-conta') ? 'Adrielcry' : '');
          const isBlocked = bodyText.includes('PROVEDOR BLOQUEADO');
          const isOnline = !!window.estado?.ws && window.estado.ws.readyState === 1;

          // Team Pokemon
          const team = [];
          const cards = document.querySelectorAll('#rgx-campo, .time-slot, [data-slot]');
          
          return {
            title: document.title,
            nick,
            isBlocked,
            isOnline,
            bodySnippet: bodyText.slice(0, 300),
            rawStorageNick: localStorage.getItem('nick') || ''
          };
        })()
      `);

      // Calculate session time
      const elapsedSec = Math.floor((Date.now() - sessionStartTime) / 1000);

      const packet = {
        elapsedSec,
        isOnline: telemetry.isOnline,
        isBlocked: telemetry.isBlocked,
        nick: telemetry.nick || telemetry.rawStorageNick || 'Adrielcry',
        title: telemetry.title,
        snippet: telemetry.bodySnippet
      };

      mainWindow.webContents.send('telemetry-update', packet);
      sendRendererStatus(
        telemetry.isBlocked ? '⚠️ Provedor Bloqueado (Necessário Proxy Residencial)' :
        telemetry.isOnline ? '🟢 Farmando AFK ao vivo' : '🟡 Conectando ao servidor...'
      );
    } catch (e) {
      /* ignore */
    }
  }, 3000);
}

function sendRendererStatus(text) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-change', text);
  }
}

async function triggerTakeControl() {
  if (botWindow && !botWindow.isDestroyed()) {
    try {
      await botWindow.webContents.executeJavaScript(`
        const btn = document.getElementById('sessao-tomada-jogar');
        if (btn) btn.click();
        const av = document.getElementById('aviso-jogo-ok');
        if (av) av.click();
      `);
      sendRendererStatus('⚡ Retomada de sessão solicitada!');
    } catch (e) {
      /* ignore */
    }
  }
}

// ==========================================
// IPC HANDLERS
// ==========================================
ipcMain.handle('load-config', () => {
  loadSavedConfig();
  return config;
});

ipcMain.handle('save-config', (_, newCfg) => {
  return saveCurrentConfig(newCfg);
});

ipcMain.handle('start-bot', async (_, newCfg) => {
  if (newCfg) saveCurrentConfig(newCfg);
  await launchBot();
  return { success: true };
});

ipcMain.handle('stop-bot', () => {
  clearInterval(screenCaptureInterval);
  clearInterval(telemetryInterval);
  if (botWindow) {
    try {
      botWindow.destroy();
    } catch (e) {
      /* ignore */
    }
    botWindow = null;
  }
  sendRendererStatus('Bot pausado pelo usuário.');
  return { success: true };
});

ipcMain.handle('take-control', () => {
  triggerTakeControl();
  return { success: true };
});

ipcMain.handle('reload-game', () => {
  if (botWindow && !botWindow.isDestroyed()) {
    botWindow.reload();
  }
  return { success: true };
});

ipcMain.handle('send-click', (_, { x, y }) => {
  if (botWindow && !botWindow.isDestroyed()) {
    botWindow.webContents.sendInputEvent({
      type: 'mouseDown',
      x,
      y,
      button: 'left',
      clickCount: 1
    });
    botWindow.webContents.sendInputEvent({
      type: 'mouseUp',
      x,
      y,
      button: 'left',
      clickCount: 1
    });
    return { success: true, x, y };
  }
  return { success: false };
});

ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-close', () => {
  if (mainWindow) mainWindow.close();
});

// ==========================================
// APP LIFECYCLE
// ==========================================
app.whenReady().then(() => {
  loadSavedConfig();
  createMainWindow();
  setupTray();

  // Auto-start bot on launch
  launchBot();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !config.minimizeToTray) {
    app.quit();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
});
