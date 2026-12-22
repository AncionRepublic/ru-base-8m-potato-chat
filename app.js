// Chat with ru-base-8m-potato-f16.gguf, fully in the browser.
// Runtime: wllama (llama.cpp compiled to WebAssembly), loaded from jsDelivr.
import { Wllama } from 'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.1.0/esm/index.js';

const WASM_PATHS = {
  // wllama picks the single-thread build automatically when
  // SharedArrayBuffer is unavailable (GitHub Pages sends no COOP/COEP).
  default: 'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.1.0/esm/wasm/wllama.wasm',
};

const MODEL_URL = './ru-base-8m-potato-f16.gguf';
const MAX_NEW_TOKENS = 256;
const MSG_OVERHEAD = 8; // role markers added by the chat template
const SETTINGS_KEY = 'potato-chat-settings';
const DEFAULT_SETTINGS = { n_ctx: 2048, temperature: 0.7, top_k: 40 };

const els = {
  status: document.getElementById('status'),
  newSession: document.getElementById('new-session'),
  ctxWrap: document.querySelector('.ctx'),
  ctxFill: document.getElementById('ctx-fill'),
  ctxLabel: document.getElementById('ctx-label'),
  chat: document.getElementById('chat'),
  form: document.getElementById('form'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
  boot: document.getElementById('boot'),
  barFill: document.getElementById('bar-fill'),
  bootNote: document.getElementById('boot-note'),
  setTemp: document.getElementById('set-temp'),
  setTopK: document.getElementById('set-topk'),
  setCtx: document.getElementById('set-ctx'),
};

const settings = loadSettings();
const messages = []; // { role, content, tokens }
let wllama = null;
let ready = false;
let busy = false;
let abortController = null;
let ctxSize = 0; // context window actually allocated by the runtime
let session = 0; // bumped by "new session" so late replies are dropped

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...DEFAULT_SETTINGS, ...saved };
  } catch (err) {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

function setStatus(text, state) {
  els.status.textContent = text;
  els.status.dataset.state = state;
}

function scrollToBottom() {
  els.chat.scrollTop = els.chat.scrollHeight;
}

function emptyState() {
  const div = document.createElement('div');
  div.className = 'empty';
  div.id = 'empty';
  div.innerHTML =
    '<p>Крошечная модель на <strong>8M параметров</strong> — целиком в вашем браузере.</p>' +
    '<p class="hint">Напишите сообщение. Отвечает коротко и по-русски.</p>';
  els.chat.appendChild(div);
}

function addBubble(role, text) {
  document.getElementById('empty')?.remove();
  const bubble = document.createElement('div');
  bubble.className = `msg ${role}`;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = role === 'user' ? 'вы' : 'модель';
  const body = document.createElement('span');
  body.className = 'body';
  body.textContent = text;
  bubble.append(who, body);
  els.chat.appendChild(bubble);
  scrollToBottom();
  return bubble;
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = Math.min(els.input.scrollHeight, 160) + 'px';
}

function historyTokens() {
  return messages.reduce((sum, m) => sum + m.tokens + MSG_OVERHEAD, 0);
}

function updateContextBar() {
  const used = historyTokens();
  const total = ctxSize || 0;
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  els.ctxFill.style.width = `${pct}%`;
  els.ctxWrap.dataset.level = pct > 85 ? 'high' : pct > 60 ? 'mid' : 'low';
  els.ctxLabel.textContent = total
    ? `контекст: ${used} / ${total} токенов · свободно ${Math.max(0, total - used)}`
    : 'контекст: — / —';
}

async function countTokens(text) {
  if (!text) return 0;
  const ids = await wllama.tokenize(text);
  return ids.length;
}

function setControlsEnabled(enabled) {
  els.input.disabled = !enabled;
  els.send.disabled = !enabled && !busy;
  els.newSession.disabled = !enabled;
}

async function loadModel() {
  ready = false;
  setControlsEnabled(false);
  setStatus('загрузка…', 'loading');
  els.boot.classList.remove('hidden');
  els.bootNote.textContent = 'первый запуск скачает ~16 МБ';
  els.barFill.style.width = '0%';

  try {
    if (wllama) await wllama.exit();
    wllama = new Wllama(WASM_PATHS);
    await wllama.loadModelFromUrl(MODEL_URL, {
      n_ctx: settings.n_ctx,
      progressCallback: ({ loaded, total }) => {
        const pct = total ? Math.round((loaded / total) * 100) : 0;
        els.barFill.style.width = `${pct}%`;
        els.bootNote.textContent = total
          ? `${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} МБ`
          : '';
      },
    });

    const info = wllama.getLoadedContextInfo();
    ctxSize = info.n_ctx;
    ready = true;
    setStatus('готова', 'ready');
    setControlsEnabled(true);
    els.boot.classList.add('hidden');
    updateContextBar();
    els.input.focus();
  } catch (err) {
    console.error(err);
    setStatus('ошибка загрузки', 'error');
    els.bootNote.textContent = `Не удалось загрузить модель: ${err?.message ?? err}`;
  }
}

// Keep the newest messages that fit into the prompt budget.
async function fitHistory() {
  const reserve = Math.min(MAX_NEW_TOKENS, Math.max(64, Math.floor(ctxSize * 0.35)));
  const budget = Math.max(32, ctxSize - reserve - 16);
  const kept = [];
  let sum = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const cost = m.tokens + MSG_OVERHEAD;
    if (sum + cost <= budget) {
      kept.unshift(m);
      sum += cost;
      continue;
    }
    // The newest message alone is too big: trim it to the remaining budget.
    if (!kept.length && budget > MSG_OVERHEAD) {
      const ids = await wllama.tokenize(m.content);
      const room = budget - MSG_OVERHEAD;
      const trimmed = ids.length > room
        ? await wllama.detokenize(ids.slice(ids.length - room))
        : m.content;
      kept.unshift({ ...m, content: trimmed, tokens: Math.min(ids.length, room) });
    }
    break;
  }

  return { messages: kept.map(({ role, content }) => ({ role, content })), used: sum };
}

async function sendMessage() {
  const text = els.input.value.trim();
  if (!text || busy || !ready) return;

  els.input.value = '';
  autosize();

  const tokens = await countTokens(text);
  messages.push({ role: 'user', content: text, tokens });
  addBubble('user', text);
  updateContextBar();

  busy = true;
  const mySession = session;
  els.send.textContent = 'Стоп';
  els.send.disabled = false;
  abortController = new AbortController();

  const bubble = addBubble('assistant', '');
  bubble.classList.add('generating');
  const body = bubble.querySelector('.body');
  let reply = '';

  try {
    const { messages: prompt, used } = await fitHistory();
    const maxTokens = Math.max(16, Math.min(MAX_NEW_TOKENS, ctxSize - used - 8));

    const stream = await wllama.createChatCompletion({
      messages: prompt,
      max_tokens: maxTokens,
      temperature: settings.temperature,
      top_k: settings.top_k,
      top_p: 0.9,
      stream: true,
      abortSignal: abortController.signal,
    });

    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) {
        reply += delta;
        body.textContent = reply;
        scrollToBottom();
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      body.textContent = reply + ' …';
    } else {
      console.error(err);
      body.textContent = reply || `[ошибка: ${err?.message ?? err}]`;
    }
  } finally {
    bubble.classList.remove('generating');
    if (reply && session === mySession) {
      messages.push({ role: 'assistant', content: reply, tokens: await countTokens(reply) });
    }
    busy = false;
    abortController = null;
    els.send.textContent = 'Отправить';
    els.send.disabled = false;
    updateContextBar();
    els.input.focus();
  }
}

function newSession() {
  if (busy) abortController?.abort();
  session++;
  messages.length = 0;
  els.chat.innerHTML = '';
  emptyState();
  updateContextBar();
  els.input.focus();
}

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (busy) abortController?.abort();
  else sendMessage();
});

els.newSession.addEventListener('click', newSession);

els.input.addEventListener('input', autosize);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.form.requestSubmit();
  }
});

// Settings: temp/top_k apply to the next message, ctx reloads the model.
els.setTemp.value = settings.temperature;
els.setTopK.value = settings.top_k;
els.setCtx.value = settings.n_ctx;

els.setTemp.addEventListener('change', () => {
  const v = parseFloat(els.setTemp.value);
  if (Number.isFinite(v)) settings.temperature = Math.min(2, Math.max(0, v));
  els.setTemp.value = settings.temperature;
  saveSettings();
});

els.setTopK.addEventListener('change', () => {
  const v = parseInt(els.setTopK.value, 10);
  if (Number.isFinite(v)) settings.top_k = Math.min(100, Math.max(1, v));
  els.setTopK.value = settings.top_k;
  saveSettings();
});

els.setCtx.addEventListener('change', () => {
  if (busy) {
    els.setCtx.value = settings.n_ctx;
    return;
  }
  const v = parseInt(els.setCtx.value, 10);
  if (Number.isFinite(v)) settings.n_ctx = Math.min(8192, Math.max(128, v));
  els.setCtx.value = settings.n_ctx;
  saveSettings();
  if (ready) loadModel();
});

updateContextBar();
loadModel();
