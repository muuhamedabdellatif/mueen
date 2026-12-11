'use strict';
// حلقة الوكيل: streaming + tool calls + موافقات + سقف turns + معالجة 429.
const { toolSchemas, runTool } = require('./tools');

const SYSTEM_PROMPT = `انت وكيل برمجي بيشتغل على جهاز المستخدم (ويندوز) جوه مجلد عمل محدد.
قواعدك:
1. بتتكلم عربي مصري واضح ومختصر.
2. بتستخدم الأدوات بدل التخمين. قبل أي تعديل كبير سجّل خطة بأداة plan.
3. أي كتابة ملف أو أمر shell بيطلب موافقة المستخدم، ولو رفض متعيدش نفس الطلب بالطريقة نفسها، اسأله أو اقترح بديل.
4. مسموح ليك تشتغل جوه مجلد العمل بس. أي مسار بره بيرجع مرفوض.
5. لما تخلص المهمة، لخّص باختصار إيه اللي اتعمل ونتيجة كل خطوة. متقولش إن حاجة نجحت غير لو شفت نتيجتها من الأداة.
6. لو الأدوات رجّعت خطأ، اقرأ الخطأ وصلّح المسار أو الأمر، ومتكدبش على المستخدم.`;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      }, { once: true });
    }
  });
}

function parseRetryAfter(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  const asNumber = Number(trimmed);
  if (!Number.isNaN(asNumber) && asNumber >= 0) return Math.round(asNumber * 1000);
  const asDate = Date.parse(trimmed);
  if (!Number.isNaN(asDate)) return Math.max(0, asDate - Date.now());
  return null;
}

function endpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('مفيش base_url في الإعدادات.');
  if (/\/chat\/completions$/.test(base)) return base;
  return base + '/chat/completions';
}

async function postWithRetry(opts) {
  const { url, body, apiKey, onEvent, signal, fetchImpl, maxAttempts } = opts;
  const attempts = maxAttempts || 6;
  let attempt = 0;
  for (;;) {
    attempt++;
    if (signal && signal.aborted) throw new Error('aborted');
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + (apiKey || '')
      },
      body: JSON.stringify(body),
      signal: signal
    });
    if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
      let detail = '';
      try {
        detail = await res.text();
      } catch (_e) { /* ignore */ }
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      const backoff = Math.min(30000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 250);
      const delay = Math.min(60000, retryAfter != null ? retryAfter : backoff);
      if (attempt >= attempts) {
        throw new Error('السيرفر رجّع ' + res.status + ' بعد ' + attempt + ' محاولات. استنى شوية وجرب تاني، أو غيّر الموديل. ' + detail.slice(0, 200));
      }
      onEvent({
        type: 'retry',
        attempt: attempt,
        max_attempts: attempts,
        status: res.status,
        delay_ms: delay,
        source: retryAfter != null ? 'retry-after' : 'backoff',
        detail: detail.slice(0, 300)
      });
      await sleep(delay, signal);
      continue;
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = await res.text();
      } catch (_e) { /* ignore */ }
      throw new Error('فشل الاتصال بالموديل (HTTP ' + res.status + '): ' + detail.slice(0, 500));
    }
    return res;
  }
}

// قراءة SSE: بيرجّع { content, toolCalls, finishReason }
async function readStream(res, onEvent, signal) {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const json = await res.json();
    const choice = (json.choices && json.choices[0]) || {};
    const msg = choice.message || {};
    if (msg.content) onEvent({ type: 'delta', text: msg.content });
    return {
      content: msg.content || '',
      toolCalls: (msg.tool_calls || []).map((tc, i) => ({
        id: tc.id || 'call_' + i,
        name: (tc.function && tc.function.name) || '',
        arguments: (tc.function && tc.function.arguments) || '{}'
      })),
      finishReason: choice.finish_reason || 'stop'
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  const calls = [];
  let finishReason = '';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(payload);
    } catch (_e) {
      return;
    }
    const choice = (json.choices && json.choices[0]) || null;
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === 'string' && delta.content.length) {
      content += delta.content;
      onEvent({ type: 'delta', text: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        const index = part.index == null ? calls.length : part.index;
        if (!calls[index]) calls[index] = { id: '', name: '', arguments: '' };
        if (part.id) calls[index].id = part.id;
        if (part.function && part.function.name) calls[index].name += part.function.name;
        if (part.function && typeof part.function.arguments === 'string') calls[index].arguments += part.function.arguments;
      }
    }
  };

  for (;;) {
    if (signal && signal.aborted) throw new Error('aborted');
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line);
    }
  }
  if (buffer) handleLine(buffer);

  return {
    content: content,
    toolCalls: calls.filter(Boolean).map((c, i) => ({
      id: c.id || 'call_' + i,
      name: c.name,
      arguments: c.arguments || '{}'
    })),
    finishReason: finishReason
  };
}

function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (_e) {
    return { ok: false, value: null };
  }
}

async function runAgent(opts) {
  const settings = opts.settings || {};
  const messages = opts.messages;
  const ctx = opts.ctx;
  const onEvent = opts.onEvent || function () {};
  const signal = opts.signal;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const maxTurns = Math.max(1, Math.min(200, parseInt(settings.max_turns, 10) || 25));
  const maxAttempts = opts.maxAttempts || 6;
  const url = endpoint(settings.base_url);

  if (!messages.length || messages[0].role !== 'system') {
    messages.unshift({ role: 'system', content: SYSTEM_PROMPT });
  }

  let turns = 0;
  let lastContent = '';
  for (let turn = 1; turn <= maxTurns; turn++) {
    turns = turn;
    onEvent({ type: 'turn_start', turn: turn, max_turns: maxTurns });

    const body = {
      model: settings.model,
      messages: messages,
      tools: toolSchemas(),
      tool_choice: 'auto',
      temperature: settings.temperature == null ? 0.2 : settings.temperature,
      stream: true
    };

    const res = await postWithRetry({ url: url, body: body, apiKey: settings.api_key, onEvent: onEvent, signal: signal, fetchImpl: fetchImpl, maxAttempts: maxAttempts });
    const result = await readStream(res, onEvent, signal);
    lastContent = result.content || '';

    const assistantMsg = { role: 'assistant', content: result.content || '' };
    if (result.toolCalls.length) {
      assistantMsg.tool_calls = result.toolCalls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.arguments }
      }));
      if (!assistantMsg.content) delete assistantMsg.content;
    }
    messages.push(assistantMsg);
    onEvent({ type: 'assistant_end', content: result.content || '', tool_calls: result.toolCalls });

    if (!result.toolCalls.length) {
      onEvent({ type: 'done', turns: turns, content: lastContent });
      return { ok: true, turns: turns, content: lastContent, stopped: 'complete' };
    }

    for (const call of result.toolCalls) {
      const parsed = safeJsonParse(call.arguments || '{}');
      let toolResult;
      if (!parsed.ok) {
        toolResult = { ok: false, text: 'الوسائط (arguments) مش JSON صالح: ' + String(call.arguments).slice(0, 200) };
      } else {
        onEvent({ type: 'tool_start', name: call.name, args: parsed.value, call_id: call.id });
        toolResult = await runTool(ctx, call.name, parsed.value);
      }
      onEvent({
        type: 'tool_result',
        name: call.name,
        ok: !!toolResult.ok,
        text: toolResult.text,
        meta: toolResult.meta || null,
        call_id: call.id
      });
      messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: toolResult.text });
    }
  }

  const notice = 'وصلنا لسقف الـ turns (' + maxTurns + ') ووقفت. المهمة ممكن تكون لسه ناقصة.';
  messages.push({ role: 'assistant', content: notice });
  onEvent({ type: 'limit', turns: turns, max_turns: maxTurns, message: notice });
  return { ok: true, turns: turns, content: lastContent, stopped: 'turn_limit', notice: notice };
}

module.exports = { runAgent, SYSTEM_PROMPT, parseRetryAfter, endpoint };
