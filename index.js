require('dotenv').config();
const net = require('net');
const express = require('express');
const puppeteer = require('puppeteer');

// ==========================================
// CONFIGURATION & ENVIRONMENT VARIABLES
// ==========================================
const PORT = parseInt(process.env.PORT, 10) || 3000;
const TARGET_URL = (process.env.TARGET_URL || 'https://pokeidle.io/app').trim();
const MEMORY_THRESHOLD_MB = parseInt(process.env.MEMORY_THRESHOLD_MB, 10) || 380;
const ENABLE_SCREENSHOT = process.env.ENABLE_SCREENSHOT !== 'false';
const SCREENSHOT_KEY = (process.env.SCREENSHOT_KEY || '').trim();
const GAME_USERNAME = (process.env.GAME_USERNAME || '').trim();
const GAME_PASSWORD = (process.env.GAME_PASSWORD || '').trim();
const PROXY_SERVER = (process.env.PROXY_SERVER || '').trim().replace(/^https?:\/\//i, '');
const PROXY_USERNAME = (process.env.PROXY_USERNAME || '').trim();
const PROXY_PASSWORD = (process.env.PROXY_PASSWORD || '').trim();
const TS_SOCKS5_PROXY = (process.env.TS_SOCKS5_PROXY || '').trim();

let activeBridgeAddress = null;

/**
 * Starts a local TCP-to-SOCKS5 bridge so Chromium can reach a Tailscale IP
 * (e.g. Every Proxy on 100.x.y.z:8080) through tailscaled's userspace SOCKS5 server.
 */
function ensureTailscaleProxyBridge(targetHostPort, socksHostPort) {
  if (activeBridgeAddress) return Promise.resolve(activeBridgeAddress);

  const [targetHost, targetPortStr] = targetHostPort.split(':');
  const targetPort = parseInt(targetPortStr, 10) || 8080;
  const [socksHost, socksPortStr] = socksHostPort.split(':');
  const socksPort = parseInt(socksPortStr, 10) || 1055;

  return new Promise((resolve, reject) => {
    const server = net.createServer((clientSocket) => {
      const upstream = net.connect({ host: socksHost, port: socksPort });
      let stage = 'greeting';
      let buffer = Buffer.alloc(0);

      const closeBoth = () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };

      clientSocket.on('error', closeBoth);
      upstream.on('error', closeBoth);

      upstream.on('connect', () => {
        // SOCKS5 greeting: version 5, 1 auth method, 0x00 (no auth)
        upstream.write(Buffer.from([0x05, 0x01, 0x00]));
      });

      upstream.on('data', (chunk) => {
        if (stage === 'piped') return;
        buffer = Buffer.concat([buffer, chunk]);

        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x05 || buffer[1] !== 0x00) {
            closeBoth();
            return;
          }
          buffer = buffer.subarray(2);
          stage = 'connect';

          const isIPv4 = net.isIPv4(targetHost);
          const portBuf = Buffer.alloc(2);
          portBuf.writeUInt16BE(targetPort, 0);

          let req;
          if (isIPv4) {
            const octets = targetHost.split('.').map(Number);
            req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, ...octets]), portBuf]);
          } else {
            const hostBuf = Buffer.from(targetHost, 'utf8');
            req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]);
          }
          upstream.write(req);
        }

        if (stage === 'connect') {
          if (buffer.length < 4) return;
          if (buffer[1] !== 0x00) {
            closeBoth();
            return;
          }
          const atyp = buffer[3];
          let replyLen = 0;
          if (atyp === 0x01) replyLen = 10;
          else if (atyp === 0x04) replyLen = 22;
          else if (atyp === 0x03) {
            if (buffer.length < 5) return;
            replyLen = 4 + 1 + buffer[4] + 2;
          } else {
            closeBoth();
            return;
          }

          if (buffer.length < replyLen) return;
          const extra = buffer.subarray(replyLen);
          buffer = Buffer.alloc(0);
          stage = 'piped';

          if (extra.length > 0) clientSocket.write(extra);
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      activeBridgeAddress = `127.0.0.1:${port}`;
      console.log(`[Tailscale] Proxy bridge listening on ${activeBridgeAddress} -> ${targetHostPort} via SOCKS5 ${socksHostPort}`);
      resolve(activeBridgeAddress);
    });
  });
}

// Parse injected session variables
let injectedLocalStorage = null;
if (process.env.LOCAL_STORAGE_JSON) {
  try {
    injectedLocalStorage = JSON.parse(process.env.LOCAL_STORAGE_JSON);
    console.log('[Auth] LOCAL_STORAGE_JSON loaded successfully (' + Object.keys(injectedLocalStorage).length + ' keys).');
  } catch (err) {
    console.error('[Auth Error] Failed to parse LOCAL_STORAGE_JSON:', err.message);
  }
}

let injectedCookies = null;
if (process.env.COOKIES_JSON) {
  try {
    const rawCookies = JSON.parse(process.env.COOKIES_JSON);
    injectedCookies = Array.isArray(rawCookies) ? rawCookies : [rawCookies];
    console.log('[Auth] COOKIES_JSON loaded successfully (' + injectedCookies.length + ' cookies).');
  } catch (err) {
    console.error('[Auth Error] Failed to parse COOKIES_JSON:', err.message);
  }
}

// 1x1 Transparent PNG buffer used to fulfill image requests without loading heavy assets
const DUMMY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

// ==========================================
// STATE MANAGEMENT
// ==========================================
let browser = null;
let page = null;
let isInitializing = false;
let pageTitle = 'Initializing...';
let lastPingTime = new Date();
let totalPings = 0;

// ==========================================
// PUPPETEER INITIALIZATION
// ==========================================
async function launchGameSession() {
  if (isInitializing) return;
  isInitializing = true;

  try {
    if (browser) {
      console.log('[Browser] Closing previous browser instance...');
      try {
        await browser.close();
      } catch (e) {
        /* ignore */
      }
      browser = null;
      page = null;
    }

    console.log('[Browser] Launching Chromium with aggressive low-memory flags...');

    // Flags tuned specifically for Render Free Tier (512 MB RAM / 0.1 CPU)
    const browserArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage', // Use /tmp instead of /dev/shm
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--single-process', // Crucial: merges browser & render processes to save ~80-120MB
      '--disable-background-timer-throttling', // Prevents idle game loop from sleeping
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      '--disable-extensions',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
      '--js-flags=--max-old-space-size=256' // Cap V8 heap to prevent OOM
    ];

    if (PROXY_SERVER) {
      let effectiveProxy = PROXY_SERVER;
      if (TS_SOCKS5_PROXY) {
        effectiveProxy = await ensureTailscaleProxyBridge(PROXY_SERVER, TS_SOCKS5_PROXY);
      }
      console.log(`[Proxy] Routing browser traffic through proxy: ${effectiveProxy} (target: ${PROXY_SERVER})`);
      browserArgs.push(`--proxy-server=${effectiveProxy}`);
    }

    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || puppeteer.executablePath();

    browser = await puppeteer.launch({
      headless: 'new',
      executablePath,
      args: browserArgs
    });

    browser.on('disconnected', () => {
      console.warn('[Browser] Chromium disconnected or crashed. Scheduling restart...');
      browser = null;
      page = null;
      setTimeout(launchGameSession, 5000);
    });

    page = await browser.newPage();

    if (PROXY_USERNAME && PROXY_PASSWORD) {
      console.log('[Proxy] Authenticating proxy user credentials...');
      await page.authenticate({
        username: PROXY_USERNAME,
        password: PROXY_PASSWORD
      });
    }

    // Set standard viewport and realistic User-Agent to avoid Cloudflare bot blocking
    await page.setViewport({ width: 1200, height: 800 });
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36');

    // Enable request interception only to block heavy audio/video media (keep sprites/images so canvas and screenshot work)
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const type = req.resourceType();
      const url = req.url();

      if (type === 'media' || /\.(mp3|wav|ogg|mp4|webm)(\?.*)?$/i.test(url)) {
        req.abort('blockedbyclient');
      } else {
        req.continue();
      }
    });

    // Emulate active tab and clean webdriver flag so game loops and WebSocket connect properly
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
      Object.defineProperty(document, 'hidden', { get: () => false });
      window.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true);
    });

    // Inject session Cookies before navigation (if provided)
    if (injectedCookies && injectedCookies.length > 0) {
      console.log('[Auth] Injecting ' + injectedCookies.length + ' cookies...');
      try {
        const targetHost = new URL(TARGET_URL).hostname;
        const normalizedCookies = injectedCookies.map((cookie) => ({
          ...cookie,
          domain: cookie.domain || targetHost,
          path: cookie.path || '/'
        }));
        await page.setCookie(...normalizedCookies);
      } catch (err) {
        console.error('[Auth Error] Failed to set cookies:', err.message);
      }
    }

    // Inject LocalStorage before page scripts execute
    if (injectedLocalStorage && Object.keys(injectedLocalStorage).length > 0) {
      console.log('[Auth] Registering localStorage pre-injection script...');
      await page.evaluateOnNewDocument((data) => {
        try {
          for (const [key, val] of Object.entries(data)) {
            const serialized = typeof val === 'string' ? val : JSON.stringify(val);
            window.localStorage.setItem(key, serialized);
          }
        } catch (e) {
          console.error('[Inject] Error in evaluateOnNewDocument:', e);
        }
      }, injectedLocalStorage);
    }

    console.log(`[Browser] Navigating to ${TARGET_URL}...`);
    await page.goto(TARGET_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });

    // Wait a few seconds for the game scripts and WebSocket to connect
    await new Promise((r) => setTimeout(r, 6000));

    // Redundant verification of LocalStorage after initial load
    if (injectedLocalStorage && Object.keys(injectedLocalStorage).length > 0) {
      await page.evaluate((data) => {
        try {
          for (const [key, val] of Object.entries(data)) {
            const serialized = typeof val === 'string' ? val : JSON.stringify(val);
            if (!window.localStorage.getItem(key)) {
              window.localStorage.setItem(key, serialized);
            }
          }
        } catch (e) {
          console.error('[Inject] Error in post-load evaluate:', e);
        }
      }, injectedLocalStorage);
    }

    // Auto-login fallback if credentials (email/username and password) are provided
    if (GAME_USERNAME && GAME_PASSWORD) {
      try {
        await page.waitForTimeout?.(2000) || new Promise((r) => setTimeout(r, 2000));
        const isLoginVisible = await page
          .$eval('#form-entrar', (el) => !el.classList.contains('hidden') && el.offsetParent !== null)
          .catch(() => false);

        if (isLoginVisible) {
          console.log('[Auto-Login] Login screen detected. Filling credentials...');
          await page.type('#login-id', GAME_USERNAME, { delay: 50 });
          await page.type('#login-senha', GAME_PASSWORD, { delay: 50 });
          await page.click('#entrar');
          console.log('[Auto-Login] Submit clicked. Waiting for game connection...');
          await new Promise((r) => setTimeout(r, 4000));
        }
      } catch (err) {
        console.warn('[Auto-Login] Note:', err.message);
      }
    }

    pageTitle = await page.title();
    console.log(`[Browser] Successfully loaded "${pageTitle}" (${page.url()})`);

    // Monitor unhandled page crashes
    page.on('error', (err) => {
      console.error('[Page Error] Target crashed:', err.message);
      setTimeout(launchGameSession, 5000);
    });
  } catch (err) {
    console.error('[Browser Error] Setup failed:', err.message);
    setTimeout(launchGameSession, 10000);
  } finally {
    isInitializing = false;
  }
}

// ==========================================
// MEMORY WATCHDOG & SELF-HEALING
// ==========================================
setInterval(async () => {
  const memUsage = process.memoryUsage();
  const rssMB = Math.round(memUsage.rss / 1024 / 1024);
  const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);

  console.log(`[Watchdog] RAM RSS: ${rssMB}MB | Heap: ${heapUsedMB}MB / Limit: ${MEMORY_THRESHOLD_MB}MB`);

  // Auto-dismiss in-game dialogs (session taken elsewhere, update announcements, etc.)
  if (page && !page.isClosed()) {
    try {
      await page.evaluate(() => {
        // "Sessão tomada / Jogar aqui"
        const btnTomada = document.getElementById('sessao-tomada-jogar');
        if (btnTomada && btnTomada.offsetParent !== null) btnTomada.click();

        // "Aviso de versão / Bora pedalar!"
        const btnAviso = document.getElementById('aviso-jogo-ok');
        if (btnAviso && btnAviso.offsetParent !== null) btnAviso.click();

        // Pular tutorial se aparecer
        const btnTut = document.getElementById('tutorial-pular');
        if (btnTut && btnTut.offsetParent !== null) btnTut.click();
      });
    } catch (e) {
      /* ignore */
    }
  }

  // If memory usage exceeds the safety threshold, refresh the page to reclaim RAM
  if (rssMB > MEMORY_THRESHOLD_MB && page && !page.isClosed()) {
    console.warn(`[Watchdog] RAM threshold exceeded (${rssMB}MB > ${MEMORY_THRESHOLD_MB}MB). Reloading page to free memory...`);
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      console.log('[Watchdog] Page reloaded successfully.');
    } catch (e) {
      console.error('[Watchdog Error] Page reload failed:', e.message);
      launchGameSession();
    }
  }
}, 60000);

// ==========================================
// HTTP SERVER (EXPRESS)
// ==========================================
const app = express();
app.use(express.json());

// Interactive Remote Control Interface
app.get('/remote', (req, res) => {
  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).send('Acesso não autorizado. Chave inválida.');
  }

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>PokeIdle AFK - Controle Remoto</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #0f0f12;
      color: #e1e1e6;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      min-height: 100vh;
    }
    header {
      width: 100%;
      max-width: 1200px;
      padding: 12px 16px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      background: #18181c;
      border-bottom: 1px solid #282830;
      gap: 10px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 1.1rem;
      color: #ffcb05;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 0.8rem;
      background: #04d36122;
      color: #04d361;
      padding: 4px 10px;
      border-radius: 999px;
      font-weight: 600;
    }
    .badge.dot::before {
      content: '';
      width: 8px;
      height: 8px;
      background: #04d361;
      border-radius: 50%;
      animation: pulse 2s infinite;
    }
    @keyframes pulse {
      0% { opacity: 1; }
      50% { opacity: 0.3; }
      100% { opacity: 1; }
    }
    .actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    button {
      background: #282830;
      color: #e1e1e6;
      border: 1px solid #383842;
      padding: 8px 14px;
      border-radius: 6px;
      font-size: 0.85rem;
      cursor: pointer;
      font-weight: 600;
      transition: background 0.15s, border-color 0.15s;
    }
    button:hover { background: #383842; border-color: #505060; }
    button.primary {
      background: #2563eb;
      border-color: #1d4ed8;
      color: #fff;
    }
    button.primary:hover { background: #1d4ed8; }
    button.success {
      background: #16a34a;
      border-color: #15803d;
      color: #fff;
    }
    button.success:hover { background: #15803d; }
    #screen-wrap {
      position: relative;
      margin: 14px auto;
      max-width: 1200px;
      width: 96%;
      background: #000;
      border-radius: 10px;
      overflow: hidden;
      box-shadow: 0 10px 35px rgba(0,0,0,0.7);
      border: 1px solid #282830;
      user-select: none;
      touch-action: manipulation;
    }
    #screen {
      display: block;
      width: 100%;
      height: auto;
      cursor: crosshair;
    }
    .click-indicator {
      position: absolute;
      width: 26px;
      height: 26px;
      border-radius: 50%;
      border: 2px solid #ffcb05;
      background: rgba(255, 203, 5, 0.4);
      transform: translate(-50%, -50%);
      pointer-events: none;
      animation: ripple 0.45s ease-out forwards;
    }
    @keyframes ripple {
      0% { transform: translate(-50%, -50%) scale(0.4); opacity: 1; }
      100% { transform: translate(-50%, -50%) scale(1.6); opacity: 0; }
    }
    #status-bar {
      width: 100%;
      max-width: 1200px;
      padding: 8px 16px 20px;
      font-size: 0.85rem;
      color: #a1a1aa;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
    }
    .instructions {
      color: #71717a;
      font-size: 0.8rem;
      margin-top: 4px;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>🎮 PokeIdle Remoto</span>
      <span class="badge dot" id="status-badge">Ao Vivo</span>
    </div>
    <div class="actions">
      <button class="success" onclick="retomarSessao()">⚡ Retomar Sessão (Jogar Aqui)</button>
      <button id="btn-speed" onclick="toggleSpeed()">⚡ Modo Rápido (0.6s)</button>
      <button id="btn-stream" onclick="toggleStream()">⏸ Pausar</button>
      <button onclick="refreshManual()">🔄 Atualizar</button>
      <button onclick="reiniciarBot()">⚠️ Reiniciar Bot</button>
    </div>
  </header>

  <div id="screen-wrap" style="min-height:400px;display:flex;align-items:center;justify-content:center;">
    <img id="screen" src="" alt="Carregando tela do PokeIdle..." style="display:none;" />
    <div id="screen-placeholder" style="color:#a1a1aa;font-size:0.95rem;padding:40px;text-align:center;">⏳ Conectando à tela do jogo...</div>
  </div>

  <div id="status-bar">
    <div>
      <span id="click-feedback">Clique ou role o scroll do mouse na tela para interagir!</span>
      <div class="instructions">Dica: Use o modo rápido ao configurar o mapa e pause o vídeo quando for só deixar farmando.</div>
    </div>
    <div style="display:flex;gap:6px;align-items:center;">
      <input id="type-input" type="text" placeholder="Digitar no jogo (ex: buscar área)..." style="background:#18181c;border:1px solid #383842;color:#fff;padding:6px 10px;border-radius:6px;font-size:0.85rem;width:220px;" />
      <button class="primary" onclick="enviarTexto()">Enviar</button>
      <span id="stream-info" style="margin-left:8px;">Atualização: 1.5s</span>
    </div>
  </div>

  <script>
    const urlParams = new URLSearchParams(window.location.search);
    const key = urlParams.get('key') || '';
    const img = document.getElementById('screen');
    const placeholder = document.getElementById('screen-placeholder');
    const statusBadge = document.getElementById('status-badge');
    const wrap = document.getElementById('screen-wrap');
    const feedback = document.getElementById('click-feedback');
    const btnStream = document.getElementById('btn-stream');
    const btnSpeed = document.getElementById('btn-speed');
    const streamInfo = document.getElementById('stream-info');
    const typeInput = document.getElementById('type-input');

    let streamActive = true;
    let isFetching = false;
    let streamIntervalMs = 1500;
    let streamTimer = null;
    let currentObjectUrl = null;
    btnSpeed.innerText = '🐢 Modo Econômico (1.5s)';

    function getScreenUrl() {
      return '/screenshot?key=' + encodeURIComponent(key) + '&_t=' + Date.now();
    }

    async function fetchNextFrame(force = false) {
      if (!streamActive && !force) return;
      if (isFetching && !force) return;
      isFetching = true;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(getScreenUrl(), { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) {
          statusBadge.innerText = res.status === 503 ? 'Reiniciando...' : 'Erro ' + res.status;
          statusBadge.style.background = '#7f1d1d';
          if (!currentObjectUrl) {
            placeholder.innerText = res.status === 503
              ? '⏳ Navegador reiniciando ou carregando o jogo, aguarde alguns segundos...'
              : '⚠️ Erro ao carregar tela (' + res.status + '). Tentando novamente...';
          }
          return;
        }
        const blob = await res.blob();
        const nextUrl = URL.createObjectURL(blob);
        img.src = nextUrl;
        img.style.display = 'block';
        placeholder.style.display = 'none';
        if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
        currentObjectUrl = nextUrl;
        statusBadge.innerText = 'Ao Vivo';
        statusBadge.style.background = '#14532d';
      } catch (err) {
        statusBadge.innerText = 'Reconectando...';
        statusBadge.style.background = '#78350f';
      } finally {
        clearTimeout(timeoutId);
        isFetching = false;
      }
    }

    function restartTimer() {
      clearInterval(streamTimer);
      streamTimer = setInterval(() => fetchNextFrame(false), streamIntervalMs);
    }

    restartTimer();
    fetchNextFrame(true);

    function toggleSpeed() {
      if (streamIntervalMs === 800) {
        streamIntervalMs = 1500;
        btnSpeed.innerText = '🐢 Modo Econômico (1.5s)';
        streamInfo.innerText = 'Atualização: 1.5s';
      } else {
        streamIntervalMs = 800;
        btnSpeed.innerText = '⚡ Modo Rápido (0.8s)';
        streamInfo.innerText = 'Atualização: 0.8s';
      }
      restartTimer();
    }

    function toggleStream() {
      streamActive = !streamActive;
      btnStream.innerText = streamActive ? '⏸ Pausar' : '▶ Retomar Stream';
      if (streamActive) fetchNextFrame(true);
    }

    function refreshManual() {
      fetchNextFrame(true);
    }

    function getCoords(e) {
      const rect = img.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const clickX = e.clientX - rect.left;
      const clickY = e.clientY - rect.top;
      return {
        clickX,
        clickY,
        x: Math.round(clickX * (1200 / rect.width)),
        y: Math.round(clickY * (800 / rect.height))
      };
    }

    // Send click coordinates to Puppeteer
    wrap.addEventListener('pointerdown', async (e) => {
      const coords = getCoords(e);
      if (!coords) return;

      const ripple = document.createElement('div');
      ripple.className = 'click-indicator';
      ripple.style.left = coords.clickX + 'px';
      ripple.style.top = coords.clickY + 'px';
      wrap.appendChild(ripple);
      setTimeout(() => ripple.remove(), 450);

      feedback.innerText = 'Clicando em (' + coords.x + ', ' + coords.y + ')...';

      try {
        const res = await fetch('/click?key=' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ x: coords.x, y: coords.y })
        });
        const data = await res.json();
        if (data.success) {
          feedback.innerText = 'Clique executado em (' + coords.x + ', ' + coords.y + ')!';
          setTimeout(() => fetchNextFrame(true), 120);
        } else {
          feedback.innerText = 'Falha: ' + (data.error || 'Erro');
        }
      } catch (err) {
        feedback.innerText = 'Erro de envio: ' + err.message;
      }
    });

    // Mouse wheel scroll support
    let scrollTimeout = null;
    wrap.addEventListener('wheel', (e) => {
      e.preventDefault();
      const coords = getCoords(e);
      if (!coords) return;
      const deltaY = e.deltaY;
      clearTimeout(scrollTimeout);
      scrollTimeout = setTimeout(async () => {
        try {
          await fetch('/scroll?key=' + encodeURIComponent(key), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ x: coords.x, y: coords.y, deltaY })
          });
          setTimeout(() => fetchNextFrame(true), 120);
        } catch (err) {}
      }, 60);
    }, { passive: false });

    async function enviarTexto() {
      const text = typeInput.value;
      if (!text) return;
      feedback.innerText = 'Digitando: ' + text;
      try {
        await fetch('/type?key=' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text })
        });
        typeInput.value = '';
        setTimeout(() => fetchNextFrame(true), 150);
      } catch (err) {
        feedback.innerText = 'Erro ao digitar: ' + err.message;
      }
    }

    typeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') enviarTexto();
    });

    async function retomarSessao() {
      feedback.innerText = 'Acionando "Jogar Aqui" no Render...';
      try {
        const res = await fetch('/take-control?key=' + encodeURIComponent(key), { method: 'POST' });
        const data = await res.json();
        feedback.innerText = data.message || 'Sessão retomada!';
        setTimeout(fetchNextFrame, 1200);
      } catch (e) {
        feedback.innerText = 'Erro: ' + e.message;
      }
    }

    async function reiniciarBot() {
      if (!confirm('Deseja reiniciar o navegador no servidor?')) return;
      feedback.innerText = 'Reiniciando o Chromium... Aguarde alguns instantes.';
      try {
        await fetch('/reload?key=' + encodeURIComponent(key), { method: 'POST' });
        setTimeout(fetchNextFrame, 7000);
      } catch (e) {
        feedback.innerText = 'Erro ao reiniciar: ' + e.message;
      }
    }
  </script>
</body>
</html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// Interactive click endpoint
app.post('/click', async (req, res) => {
  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { x, y } = req.body || {};
  if (!page || page.isClosed()) {
    return res.status(503).json({ error: 'Browser unavailable' });
  }

  if (typeof x !== 'number' || typeof y !== 'number') {
    return res.status(400).json({ error: 'Coordenadas inválidas' });
  }

  try {
    await page.mouse.click(x, y);
    res.json({ success: true, x, y });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Interactive mouse wheel scroll endpoint
app.post('/scroll', async (req, res) => {
  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { x, y, deltaY } = req.body || {};
  if (!page || page.isClosed()) {
    return res.status(503).json({ error: 'Browser unavailable' });
  }

  if (typeof x !== 'number' || typeof y !== 'number' || typeof deltaY !== 'number') {
    return res.status(400).json({ error: 'Parâmetros inválidos' });
  }

  try {
    await page.mouse.move(x, y);
    await page.mouse.wheel({ deltaY });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Keyboard typing endpoint
app.post('/type', async (req, res) => {
  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { text } = req.body || {};
  if (!page || page.isClosed()) {
    return res.status(503).json({ error: 'Browser unavailable' });
  }

  if (typeof text !== 'string' || !text.length) {
    return res.status(400).json({ error: 'Texto inválido' });
  }

  try {
    await page.keyboard.type(text, { delay: 20 });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Take over session button ('Jogar aqui')
app.post('/take-control', async (req, res) => {
  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!page || page.isClosed()) {
    return res.status(503).json({ error: 'Browser unavailable' });
  }

  try {
    await page.evaluate(() => {
      const btn = document.getElementById('sessao-tomada-jogar');
      if (btn) btn.click();
      const aviso = document.getElementById('aviso-jogo-ok');
      if (aviso) aviso.click();
    });
    res.json({ success: true, message: 'Comando de retomada executado com sucesso!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health check endpoint for UptimeRobot (pings every 5 minutes)
app.get(['/', '/health'], async (req, res) => {
  lastPingTime = new Date();
  totalPings++;

  let currentTitle = pageTitle;
  let isBrowserAlive = false;

  if (page && !page.isClosed()) {
    try {
      currentTitle = await page.title();
      isBrowserAlive = true;
    } catch (e) {
      isBrowserAlive = false;
    }
  }

  const memUsage = process.memoryUsage();

  res.status(200).json({
    status: 'online',
    message: 'PokeIdle AFK Runner is active',
    targetUrl: TARGET_URL,
    uptimeSeconds: Math.floor(process.uptime()),
    totalPingsReceived: totalPings,
    lastPing: lastPingTime.toISOString(),
    browser: {
      active: isBrowserAlive,
      pageTitle: currentTitle
    },
    memory: {
      rssMB: Math.round(memUsage.rss / 1024 / 1024),
      heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
      heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024)
    }
  });
});

let screenshotInFlight = null;
let lastScreenshotBuffer = null;
let lastScreenshotAt = 0;

// Diagnostic screenshot endpoint to verify game progression
app.get('/screenshot', async (req, res) => {
  if (!ENABLE_SCREENSHOT) {
    return res.status(403).send('Screenshot endpoint is disabled.');
  }

  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).send('Unauthorized: Invalid screenshot key.');
  }

  if (!page || page.isClosed()) {
    return res.status(503).send('Browser is currently unavailable or restarting.');
  }

  try {
    const now = Date.now();
    if (lastScreenshotBuffer && (now - lastScreenshotAt) < 400) {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': lastScreenshotBuffer.length,
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      return res.end(lastScreenshotBuffer);
    }

    if (!screenshotInFlight) {
      screenshotInFlight = (async () => {
        const rawBuffer = await page.screenshot({
          type: 'jpeg',
          quality: 35
        });
        const binaryBuffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
        lastScreenshotBuffer = binaryBuffer;
        lastScreenshotAt = Date.now();
        return binaryBuffer;
      })().finally(() => {
        screenshotInFlight = null;
      });
    }

    const binaryBuffer = await screenshotInFlight;

    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': binaryBuffer.length,
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(binaryBuffer);
  } catch (err) {
    console.error('[Screenshot Error]', err.message);
    res.status(500).send('Failed to capture screenshot: ' + err.message);
  }
});

// Manual reload endpoint
app.post('/reload', async (req, res) => {
  if (SCREENSHOT_KEY && req.query.key !== SCREENSHOT_KEY) {
    return res.status(401).send('Unauthorized: Invalid key.');
  }

  console.log('[Manual Trigger] Reload requested via API.');
  launchGameSession();
  res.json({ message: 'Browser session restart initiated.' });
});

// Start listening
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[HTTP Server] Listening on port ${PORT}.`);
  // Start game session after server starts
  launchGameSession();
});

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================
async function gracefulShutdown(signal) {
  console.log(`[System] Received ${signal}. Shutting down gracefully...`);
  server.close(async () => {
    if (browser) {
      try {
        await browser.close();
      } catch (e) {
        /* ignore */
      }
    }
    console.log('[System] Process terminated cleanly.');
    process.exit(0);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
