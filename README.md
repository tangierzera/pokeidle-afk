# 🎮 PokeIdle AFK Runner (Render Free Tier)

Aplicação Node.js containerizada em Docker para manter uma sessão ativa do jogo [pokeidle.io](https://pokeidle.io) rodando **24/7** de forma autônoma no plano gratuito (**Free Tier**) do [Render](https://render.com), permitindo farm e progresso contínuos com seu computador pessoal desligado.

---

## 🚀 1. Funcionalidades & Otimizações para o Free Tier

O plano gratuito do Render possui restrições severas: **512 MB de RAM**, **0.1 CPU compartilhada** e **hibernação automática após 15 minutos sem tráfego HTTP**. Este projeto foi projetado especificamente para superar essas barreiras:

- **Anti-OOM (Out Of Memory) Agressivo:**
  - Chromium configurado em modo `--single-process`, unificando os processos do navegador para economizar de 80MB a 120MB de RAM.
  - V8 Heap limitado explicitamente (`--js-flags=--max-old-space-size=256`).
  - Desativação completa de GPU, aceleração 2D, renderizadores pesados e áudio (`--mute-audio`).
- **Bloqueio Inteligente de Assets Pesados:**
  - Fontes e mídias pesadas (áudio/vídeo) são bloqueadas na camada de rede.
  - Requisições de imagens recebem uma resposta sintética com um PNG transparente de 1x1 pixel via `Buffer`, garantindo que eventos de pré-carregamento (`img.onload`) não travem o motor do jogo, eliminando o consumo de texturas e VRAM.
- **Prevenção de Throttling & "Aba em Segundo Plano":**
  - Sobrescrita de `document.visibilityState` (sempre `'visible'`) e `document.hidden` (sempre `false`), impedindo que o motor do jogo reduza o FPS ou congele timers de progressão afk.
- **Prevenção de Hibernação (Anti-Spin-Down):**
  - Servidor Express leve na porta `$PORT` (padrão 3000) respondendo a endpoints de health check para pings a cada 5 minutos via UptimeRobot.
- **Watchdog & Auto-Recuperação:**
  - Monitoramento contínuo da memória RSS a cada 60s. Caso o uso atinja o teto de segurança (`MEMORY_THRESHOLD_MB=380`), a aba é recarregada preventivamente para limpar memory leaks antes do Render acionar o OOM killer.
  - Recuperação automática em caso de desconexão ou falha do processo Chromium.
- **Inspeção Visual Remota:**
  - Endpoint `/screenshot` com suporte a chave secreta para visualizar a tela do jogo em tempo real sem precisar abrir o Render.

---

## 📁 2. Estrutura de Arquivos

```text
pokeidle-afk/
├── Dockerfile           # Imagem Debian-slim com Chromium, dumb-init e isolamento de usuário
├── package.json         # Dependências mínimas (Express, Puppeteer, Dotenv)
├── index.js             # Lógica do navegador, interceptação, injeção de sessão e servidor HTTP
├── .env.example         # Template com variáveis de ambiente documentadas
├── .dockerignore        # Otimização de contexto de build Docker
├── .gitignore           # Proteção contra vazamento de credenciais e dependências
└── README.md            # Guia completo de configuração e deploy
```

---

## 🔑 3. Como Funciona a Autenticação no PokeIdle

O PokeIdle roda na rota `https://pokeidle.io/app`. Existem duas formas do bot autenticar a sua conta no Render:

### Opção 1: Clonar a Sessão via `LOCAL_STORAGE_JSON` (Altamente Recomendado ⭐)
O PokeIdle utiliza **Cloudflare Turnstile** na tela de login para barrar robôs. Ao logar pelo seu computador, você já passou pelo Cloudflare, e o jogo salva o seu token de acesso no `localStorage` sob a chave `"sessao"`.

Ao passar o `LOCAL_STORAGE_JSON` para o Render:
- O bot injeta o seu token antes da página carregar.
- O jogo entra direto na sua conta, **sem exibir tela de login e sem passar por CAPTCHAs**.

**Como extrair:**
1. Abra `https://pokeidle.io/app` no seu navegador já logado no jogo.
2. Pressione `F12` -> abra a aba **Console**.
3. Cole o comando:
   ```javascript
   copy(JSON.stringify(window.localStorage));
   ```
4. O retorno será `< undefined` (normal!). O conteúdo já foi copiado. Abra um Bloco de Notas e aperte `Ctrl + V` para conferir o JSON copiado.
5. Cole esse valor na variável `LOCAL_STORAGE_JSON` no Render.

### Opção 2: Login Automático com Usuário e Senha
Caso prefira que o bot preencha a tela de login:
1. Defina as variáveis no Render:
   - `GAME_USERNAME`: seu nick ou e-mail cadastrado
   - `GAME_PASSWORD`: sua senha
2. O bot detectará o formulário de login (`#form-entrar`), preencherá os campos e clicará em "Logar".
> **Atenção:** Se o Cloudflare Turnstile solicitar verificação interativa de CAPTCHA ao acessar do IP do datacenter, use a **Opção 1**.

---

## 🛡️ Automações Adicionais Inclusas no Bot
- **Auto-Dismiss de Popups:** Caso apareça o aviso de *"Sessão tomada em outro lugar"*, o bot clica automaticamente em *"Jogar aqui"* para retomar o farm.
- **Avisos de Atualização:** Clica automaticamente em *"Bora pedalar!"* para fechar notas de patch.
- **Skip Tutorial:** Pula automaticamente eventuais tutoriais com *"Pular guia"*.

---

## ☁️ 4. Guia de Deploy no Render (Free Tier)

1. **Suba o projeto no GitHub:**
   - Crie um repositório no seu GitHub (público ou privado) e faça push dos arquivos deste projeto.

2. **Crie um novo serviço no Render:**
   - Acesse o painel do [Render Dashboard](https://dashboard.render.com).
   - Clique em **New +** -> **Web Service**.
   - Conecte sua conta do GitHub e selecione o repositório criado.
   - Defina as seguintes opções:
     - **Name:** `pokeidle-afk` (ou qualquer nome de sua preferência)
     - **Region:** Selecione a mais próxima (ex: Ohio, Oregon ou Frankfurt)
     - **Language / Runtime:** **Docker**
     - **Instance Type:** **Free** (512 MB RAM / 0.1 CPU)

3. **Configure as Variáveis de Ambiente:**
   No menu **Environment** do serviço no Render, adicione:

   | Chave | Descrição | Exemplo |
   | :--- | :--- | :--- |
   | `TARGET_URL` | URL do jogo | `https://pokeidle.io` |
   | `LOCAL_STORAGE_JSON` | O JSON do seu save extraído do DevTools | `{"saveData":"...","player":"..."}` |
   | `COOKIES_JSON` | Cookies da sessão (opcional se usar apenas LocalStorage) | `[{"name":"session","value":"..."}]` |
   | `MEMORY_THRESHOLD_MB` | Limite de RAM para auto-reload (recomendado: 380) | `380` |
   | `ENABLE_SCREENSHOT` | Habilitar endpoint `/screenshot` | `true` |
   | `SCREENSHOT_KEY` | Chave secreta para proteger o screenshot | `sua_chave_secreta_aqui` |

4. **Deploy:**
   - Clique em **Create Web Service**.
   - O Render fará o build do Dockerfile e iniciará a aplicação.
   - Assim que o log exibir `[HTTP Server] Listening on port ...` e `[Browser] Successfully loaded ...`, o seu jogo já estará rodando em segundo plano!

---

## ⏰ 5. Configuração do UptimeRobot (Anti-Sleep 24/7)

O Render Free desliga serviços após 15 minutos sem requisições HTTP. Para mantê-lo ativo 24/7:

1. Crie uma conta gratuita em [UptimeRobot](https://uptimerobot.com).
2. Clique em **Add New Monitor**:
   - **Monitor Type:** `HTTP(s)`
   - **Friendly Name:** `PokeIdle AFK Ping`
   - **URL (or IP):** `https://seu-app-no-render.onrender.com/` (a URL gerada pelo Render)
   - **Monitoring Interval:** `Every 5 minutes` (o plano gratuito do UptimeRobot permite 5 minutos, o que é perfeito para evitar a pausa de 15 minutos do Render).
3. Salve o monitor. O UptimeRobot enviará uma requisição a cada 5 minutos, mantendo o container ativo permanentemente.

---

## 📡 6. Endpoints HTTP da Aplicação

### `GET /` ou `GET /health`
Retorna o status geral do serviço, tempo de atividade, contagem de pings recebidos e consumo de memória.
```json
{
  "status": "online",
  "message": "PokeIdle AFK Runner is active",
  "targetUrl": "https://pokeidle.io",
  "uptimeSeconds": 1420,
  "totalPingsReceived": 42,
  "lastPing": "2026-11-14T04:10:00.000Z",
  "browser": {
    "active": true,
    "pageTitle": "PokeIdle"
  },
  "memory": {
    "rssMB": 185,
    "heapTotalMB": 64,
    "heapUsedMB": 48
  }
}
```

### `GET /remote?key=sua_chave`
**🎮 Painel Remoto Interativo:** Abre uma interface web responsiva (para PC ou celular) onde você vê a tela do jogo em tempo real e pode **interagir/jogar clicando diretamente na imagem**! Os cliques do mouse ou toques no celular são enviados instantaneamente para o Chromium no Render. Também inclui botão para forçar a retomada de sessão (*"Jogar Aqui"*).

### `GET /screenshot?key=sua_chave`
Gera uma captura da tela do jogo (em JPEG compactado) para que você possa verificar o estado atual do progresso pelo próprio navegador ou celular.

### `POST /reload?key=sua_chave`
Reinicia o Chromium forçadamente caso você precise recarregar a sessão ou aplicar novas atualizações.

---

## 💻 7. Teste e Execução Local

### Opção A: Execução direta com Node.js
```bash
# 1. Instalar dependências
npm install

# 2. Copiar arquivo de variáveis de ambiente
cp .env.example .env
# Edite o .env com seu LOCAL_STORAGE_JSON

# 3. Iniciar o runner
npm start
```

### Opção B: Execução via Docker
```bash
# Construir a imagem localmente
docker build -t pokeidle-afk .

# Executar com limite de memória semelhante ao Render
docker run -p 3000:3000 -m 512m --env-file .env pokeidle-afk
```
Acesse `http://localhost:3000` para verificar as métricas de execução.
