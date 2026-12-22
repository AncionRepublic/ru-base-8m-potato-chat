// Chat with ru-base-8m-potato-f16.gguf, fully in the browser.
// Runtime: wllama (llama.cpp compiled to WebAssembly), loaded from jsDelivr.
import { Wllama } from 'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.1.0/esm/index.js';

const WASM_PATHS = {
  // wllama picks the single-thread build automatically when
  // SharedArrayBuffer is unavailable (GitHub Pages sends no COOP/COEP).
  default: 'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.1.0/esm/wasm/wllama.wasm',
};

const MODEL_URL = './ru-base-8m-potato-f16.gguf';
const N_CTX = 2048;
const MAX_TOKENS = 256;
const HISTORY_MESSAGES = 24; // last N messages sent as context

const els = {
  status: document.getElementById('status'),
  chat: document.getElementById('chat'),
  empty: document.getElementById('empty'),
  form: document.getElementById('form'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
  boot: document.getElementById('boot'),
  barFill: document.getElementById('bar-fill'),
  bootNote: document.getElementById('boot-note'),
};

const messages = []; // { role, content }
let wllama = null;
let ready = false;
let busy = false;
let abortController = null;

function setStatus(text, state) {
  els.status.textContent = text;
  els.status.dataset.state = state;
}

function scrollToBottom() {
  els.chat.scrollTop = els.chat.scrollHeight;
}

function addBubble(role, text) {
  els.empty?.remove();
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

async function init() {
  wllama = new Wllama(WASM_PATHS);

  try {
    await wllama.loadModelFromUrl(MODEL_URL, {
      n_ctx: N_CTX,
      progressCallback: ({ loaded, total }) => {
        const pct = total ? Math.round((loaded / total) * 100) : 0;
        els.barFill.style.width = `${pct}%`;
        els.bootNote.textContent = total
          ? `${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} МБ`
          : '';
      },
    });
    ready = true;
    setStatus('готова', 'ready');
    els.input.disabled = false;
    els.send.disabled = false;
    els.boot.classList.add('hidden');
    els.input.focus();
  } catch (err) {
    console.error(err);
    setStatus('ошибка загрузки', 'error');
    els.bootNote.textContent = `Не удалось загрузить модель: ${err?.message ?? err}`;
  }
}

async function sendMessage() {
  const text = els.input.value.trim();
  if (!text || busy || !ready) return;

  els.input.value = '';
  autosize();

  messages.push({ role: 'user', content: text });
  addBubble('user', text);

  busy = true;
  els.send.textContent = 'Стоп';
  els.send.disabled = false;
  abortController = new AbortController();

  const bubble = addBubble('assistant', '');
  bubble.classList.add('generating');
  const body = bubble.querySelector('.body');
  let reply = '';

  try {
    const stream = await wllama.createChatCompletion({
      messages: messages.slice(-HISTORY_MESSAGES),
      max_tokens: MAX_TOKENS,
      temperature: 0.7,
      top_k: 40,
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
    if (reply) messages.push({ role: 'assistant', content: reply });
    busy = false;
    abortController = null;
    els.send.textContent = 'Отправить';
    els.send.disabled = false;
    els.input.focus();
  }
}

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (busy) {
    abortController?.abort();
  } else {
    sendMessage();
  }
});

els.input.addEventListener('input', autosize);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.form.requestSubmit();
  }
});

init();
