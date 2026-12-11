'use strict';

const api = window.mueen;
const $ = (id) => document.getElementById(id);

const state = {
  settings: null,
  presets: {},
  busy: false,
  streamingEl: null,
  currentTool: null,
  pendingApproval: null,
  undoPending: 0
};

/* ---------- helpers ---------- */
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function scrollDown() {
  const chat = $('chat');
  chat.scrollTop = chat.scrollHeight;
}

let toastTimer = null;
function toast(message) {
  const t = $('toast');
  t.textContent = message;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function hideEmpty() {
  const e = $('emptyState');
  if (e) e.remove();
}

/* ---------- chat rendering ---------- */
function addUserMessage(text) {
  hideEmpty();
  const wrap = el('div', 'msg user');
  wrap.appendChild(el('div', 'who', 'إنت'));
  const bubble = el('div', 'bubble', text);
  wrap.appendChild(bubble);
  $('chat').appendChild(wrap);
  scrollDown();
  return wrap;
}

function addAssistantMessage(text) {
  hideEmpty();
  const wrap = el('div', 'msg assistant');
  wrap.appendChild(el('div', 'who', 'مُعين'));
  const bubble = el('div', 'bubble', text || '');
  wrap.appendChild(bubble);
  $('chat').appendChild(wrap);
  scrollDown();
  return bubble;
}

function addSystemNote(text) {
  hideEmpty();
  const wrap = el('div', 'msg system');
  wrap.appendChild(el('div', 'bubble', text));
  $('chat').appendChild(wrap);
  scrollDown();
  return wrap;
}

function addToolCard(name, args) {
  hideEmpty();
  const details = el('details', 'tool');
  const summary = el('summary');
  summary.appendChild(el('span', 'tname', name));
  const stat = el('span', 'tstat', 'شغال…');
  summary.appendChild(stat);
  details.appendChild(summary);
  const pre = el('pre', '', 'الوسائط:\n' + JSON.stringify(args, null, 2));
  details.appendChild(pre);
  details.open = false;
  $('chat').appendChild(details);
  scrollDown();
  return { details, stat, pre };
}

function setToolResult(card, ok, text) {
  if (!card) return;
  card.stat.textContent = ok ? 'تم' : 'فشل';
  card.stat.className = 'tstat ' + (ok ? 'ok' : 'err');
  card.pre.textContent = (card.pre.textContent || '') + '\n\n--- النتيجة ---\n' + text;
  if (!ok) card.details.open = true;
  scrollDown();
}

/* ---------- events from main ---------- */
api.onEvent((ev) => {
  switch (ev.type) {
    case 'turn_start':
      if (ev.turn > 1) addSystemNote('دورة ' + ev.turn + ' من ' + ev.max_turns);
      break;
    case 'delta': {
      if (!state.streamingEl) state.streamingEl = addAssistantMessage('');
      state.streamingEl.textContent += ev.text;
      scrollDown();
      break;
    }
    case 'assistant_end':
      state.streamingEl = null;
      break;
    case 'tool_start':
      state.currentTool = addToolCard(ev.name, ev.args);
      break;
    case 'tool_result':
      setToolResult(state.currentTool, ev.ok, ev.text);
      state.currentTool = null;
      break;
    case 'retry':
      addSystemNote('السيرفر رجّع ' + ev.status + ' — إعادة محاولة ' + ev.attempt + ' بعد ' + Math.round(ev.delay_ms / 1000) + ' ثانية (' + (ev.source === 'retry-after' ? 'Retry-After' : 'backoff') + ')');
      break;
    case 'limit':
      addSystemNote(ev.message);
      break;
    case 'error':
      addSystemNote('خطأ: ' + ev.message);
      break;
    case 'undo':
      if (ev.result && ev.result.ok) {
        addSystemNote('تم التراجع عن آخر تعديل: ' + ev.result.rel_path);
        toast('رجّعت: ' + ev.result.rel_path);
      } else {
        toast((ev.result && ev.result.reason) || 'مفيش حاجة أترجع عنها');
      }
      break;
    default:
      break;
  }
});

/* ---------- approval modal ---------- */
function showApproval(req) {
  state.pendingApproval = req;
  const title = $('approvalTitle');
  const sub = $('approvalSub');
  const body = $('approvalBody');
  body.textContent = '';
  if (req.kind === 'shell') {
    title.textContent = 'موافقة مطلوبة: تشغيل أمر';
    sub.textContent = 'الأمر هيتشغّل بصلاحيات حسابك في ويندوز جوه مجلد العمل. متوافقش على أمر مش فاهمه.';
    const cmd = el('div', '', req.command);
    body.appendChild(cmd);
  } else {
    title.textContent = 'موافقة مطلوبة: ' + (req.is_new ? 'إنشاء ملف' : 'تعديل ملف');
    sub.textContent = req.path + '  (+' + (req.added || 0) + ' / -' + (req.removed || 0) + ' سطر)';
    const lines = String(req.diff || '').split('\n');
    for (const line of lines) {
      const span = el('div', line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '', line);
      body.appendChild(span);
    }
  }
  $('approvalModal').classList.remove('hidden');
}

function answerApproval(approved) {
  const req = state.pendingApproval;
  if (!req) return;
  state.pendingApproval = null;
  $('approvalModal').classList.add('hidden');
  api.respondApproval(req.id, approved);
}

$('approveBtn').addEventListener('click', () => answerApproval(true));
$('rejectBtn').addEventListener('click', () => answerApproval(false));

api.onApproval((req) => showApproval(req));

/* ---------- settings ---------- */
function renderSettings(view) {
  state.settings = view.settings;
  state.presets = view.presets || {};
  $('baseUrl').value = view.settings.base_url || '';
  $('model').value = view.settings.model || '';
  $('maxTurns').value = view.settings.max_turns || 25;
  $('workspaceInput').value = view.settings.workspace || '';
  $('workspacePath').textContent = view.settings.workspace || 'مش متحدد';
  $('modelChip').textContent = (view.settings.model || '—') + ' · ' + (view.settings.base_url || '');
  $('apiKey').value = '';
  $('apiKey').placeholder = view.settings.has_key ? ('محفوظ: ' + view.settings.api_key_masked) : 'لسه محطتش مفتاح';
  $('keyState').textContent = view.settings.has_key
    ? 'المفتاح متخزن محليًا على الجهاز (settings.json بصلاحيات مقفولة). سيبه فاضي لو مش عايز تغيّره.'
    : 'المفتاح لسه مش متخزن.';
  renderPresets();
}

function renderPresets() {
  const box = $('presets');
  box.textContent = '';
  const entries = Object.entries(state.presets || {});
  for (const [key, preset] of entries) {
    const b = el('button', 'btn', preset.label);
    b.addEventListener('click', () => {
      $('baseUrl').value = preset.base_url;
      $('model').value = preset.model;
      toast('اتحط preset: ' + preset.label + ' — محتاج تحفظ');
    });
    box.appendChild(b);
  }
  const hint = el('span', 'muted', 'أي endpoint متوافق مع OpenAI بيشتغل.');
  box.appendChild(hint);
}

$('settingsBtn').addEventListener('click', () => $('settingsDrawer').classList.remove('hidden'));
$('closeSettings').addEventListener('click', () => $('settingsDrawer').classList.add('hidden'));

$('pickWorkspace').addEventListener('click', async () => {
  const res = await api.pickWorkspace();
  if (res.ok) {
    $('workspaceInput').value = res.workspace;
    $('workspacePath').textContent = res.workspace;
    toast('اتحدد مجلد العمل');
  }
});

$('saveSettings').addEventListener('click', async () => {
  const payload = {
    base_url: $('baseUrl').value.trim(),
    model: $('model').value.trim(),
    max_turns: parseInt($('maxTurns').value, 10) || 25
  };
  const key = $('apiKey').value.trim();
  if (key) payload.api_key = key;
  const res = await api.saveSettings(payload);
  renderSettings({ settings: res.settings, presets: state.presets });
  $('saveHint').textContent = 'اتحفظ ✔';
  toast('الإعدادات اتحفظت');
  setTimeout(() => ($('saveHint').textContent = ''), 2500);
});

/* ---------- composer ---------- */
const input = $('input');
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(140, input.scrollHeight) + 'px';
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
$('sendBtn').addEventListener('click', send);

function setBusy(busy) {
  state.busy = busy;
  $('sendBtn').classList.toggle('hidden', busy);
  $('stopBtn').classList.toggle('hidden', !busy);
  $('input').disabled = busy;
}

async function send() {
  const text = input.value.trim();
  if (!text || state.busy) return;
  input.value = '';
  input.style.height = 'auto';
  addUserMessage(text);
  state.streamingEl = null;
  setBusy(true);
  const readOnly = $('readOnly').checked;
  const res = await api.send(text, readOnly);
  setBusy(false);
  if (!res.ok && res.error) addSystemNote('مش اتبعتت: ' + res.error);
  if (res.ok && res.undo_pending > 0) {
    state.undoPending = res.undo_pending;
    $('undoBtn').textContent = '↩ تراجع (' + res.undo_pending + ')';
  }
  input.focus();
}

$('stopBtn').addEventListener('click', () => api.abort());

$('undoBtn').addEventListener('click', async () => {
  const res = await api.undo();
  if (res && res.ok) {
    toast('رجّعت: ' + res.rel_path);
    const info = await api.sessionInfo();
    state.undoPending = info.undo_pending;
    $('undoBtn').textContent = state.undoPending ? '↩ تراجع (' + state.undoPending + ')' : '↩ تراجع';
  } else {
    toast((res && res.reason) || 'مفيش حاجة أترجع عنها');
  }
});

$('newChatBtn').addEventListener('click', async () => {
  await api.reset();
  $('chat').innerHTML = '';
  state.streamingEl = null;
  state.undoPending = 0;
  $('undoBtn').textContent = '↩ تراجع';
  addSystemNote('جلسة جديدة اتبدأت. السجل القديم محفوظ في مجلد الجلسات.');
});

/* ---------- boot ---------- */
(async function boot() {
  const view = await api.getSettings();
  renderSettings(view);
  if (!view.settings.has_key || !view.settings.workspace) {
    $('settingsDrawer').classList.remove('hidden');
  }
  input.focus();
})();

/* واجهة للاختبار الآلي (screenshot) */
window.__mueenUI = {
  addUserMessage: addUserMessage,
  addAssistantMessage: addAssistantMessage,
  addSystemNote: addSystemNote,
  addToolCard: addToolCard,
  setToolResult: setToolResult,
  showApproval: showApproval,
  answerApproval: answerApproval,
  openSettings: () => $('settingsDrawer').classList.remove('hidden'),
  state: state
};
