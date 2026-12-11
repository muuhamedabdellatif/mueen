'use strict';
// اختبارات التطبيق: أدوات، تقييد مسارات، موافقات، undo، 429، وحلقة الوكيل الكاملة على سيرفر mock.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const config = require('../src/core/config');
const { Session } = require('../src/core/session');
const { runTool } = require('../src/core/tools');
const { runAgent } = require('../src/core/agent');
const { createMockServer } = require('./mock-server');

const results = [];
let currentGroup = 'عام';

function group(name) {
  currentGroup = name;
  console.log('\n== ' + name + ' ==');
}

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ group: currentGroup, name, ok: true, ms: Date.now() - started, detail: detail || '' });
    console.log('  PASS  ' + name + (detail ? '  — ' + detail : ''));
  } catch (err) {
    results.push({ group: currentGroup, name, ok: false, ms: Date.now() - started, detail: err.message });
    console.log('  FAIL  ' + name + '  — ' + err.message);
  }
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCtx(workspace, session, approveFn, readOnly) {
  return {
    workspace,
    session,
    approve: approveFn || (async () => true),
    readOnly: !!readOnly
  };
}

function baseSettings(baseUrl, extra) {
  return Object.assign({
    base_url: baseUrl,
    api_key: 'test-key-123',
    model: 'mock-model',
    max_turns: 25,
    temperature: 0.2
  }, extra || {});
}

async function main() {
  const root = mkTmp('mueen-test-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  // ---------- 1) الإعدادات ----------
  group('الإعدادات والتخزين المحلي');
  const settingsDir = path.join(root, 'cfg');
  await test('حفظ واسترجاع الإعدادات من ملف محلي', () => {
    config.save(settingsDir, { base_url: 'http://x/v1', model: 'm1', api_key: 'sk-secret-abcdef', workspace: workspace, max_turns: 30 });
    const loaded = config.load(settingsDir);
    assert.strictEqual(loaded.model, 'm1');
    assert.strictEqual(loaded.api_key, 'sk-secret-abcdef');
    assert.strictEqual(loaded.max_turns, 30);
    return 'settings.json + القيم رجعت زي ما اتحفظت';
  });

  await test('المفتاح مش بيرجع كامل في واجهة الإعدادات', () => {
    const view = config.publicView(config.load(settingsDir));
    assert.ok(view.has_key);
    assert.ok(!view.api_key_masked.includes('secret'));
    return 'has_key=' + view.has_key + ' mask=' + view.api_key_masked;
  });

  await test('ملف الإعدادات صلاحياته مقفولة (600)', () => {
    if (process.platform === 'win32') return 'اتخطى على ويندوز (الصلاحيات بتتظبط بالـ ACL)';
    const mode = fs.statSync(config.settingsPath(settingsDir)).mode & 0o777;
    assert.strictEqual(mode, 0o600, 'mode=' + mode.toString(8));
    return 'mode=600';
  });

  // ---------- 2) تقييد المسارات ----------
  group('تقييد المسارات على مجلد العمل');
  const session1 = Session.create(sessionsDir, { test: 'paths' });
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'السطر الأول\nالسطر الثاني\n', 'utf8');

  await test('مسار جوه المجلد بيشتغل', async () => {
    const r = await runTool(makeCtx(workspace, session1), 'read_file', { path: 'note.txt' });
    assert.ok(r.ok, r.text);
    assert.ok(r.text.includes('السطر الثاني'));
    return 'قرأ note.txt';
  });

  await test('مسار مطلق جوه المجلد بيشتغل', async () => {
    const r = await runTool(makeCtx(workspace, session1), 'read_file', { path: path.join(workspace, 'note.txt') });
    assert.ok(r.ok, r.text);
    return 'absolute-inside OK';
  });

  await test('رفض ../ للخروج من المجلد', async () => {
    const r = await runTool(makeCtx(workspace, session1), 'read_file', { path: '../outside.txt' });
    assert.strictEqual(r.ok, false);
    assert.ok(r.text.includes('خارج مجلد العمل'), r.text);
    return 'اترفض: ../outside.txt';
  });

  await test('رفض مسار مطلق بره المجلد (/etc/passwd)', async () => {
    const target = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd';
    const r = await runTool(makeCtx(workspace, session1), 'read_file', { path: target });
    assert.strictEqual(r.ok, false);
    assert.ok(r.text.includes('خارج مجلد العمل'), r.text);
    return 'اترفض: ' + target;
  });

  await test('رفض الهروب بـ symlink', async () => {
    const outside = path.join(root, 'outside-dir');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET', 'utf8');
    const link = path.join(workspace, 'link-out');
    try {
      fs.symlinkSync(outside, link, 'dir');
    } catch (e) {
      return 'اتخطى: مش قادر أعمل symlink في البيئة دي (' + e.code + ')';
    }
    const r = await runTool(makeCtx(workspace, session1), 'read_file', { path: 'link-out/secret.txt' });
    assert.strictEqual(r.ok, false, 'المفروض يترفض: ' + r.text);
    assert.ok(r.text.includes('symlink') || r.text.includes('خارج'), r.text);
    return 'اترفض قراءة ملف بره المجلد عن طريق symlink';
  });

  await test('رفض الكتابة على مسار بره المجلد', async () => {
    const r = await runTool(makeCtx(workspace, session1), 'write_file', { path: '../hack.txt', content: 'x' });
    assert.strictEqual(r.ok, false);
    assert.ok(!fs.existsSync(path.join(root, 'hack.txt')));
    return 'اترفض ومفيش ملف اتكتب بره';
  });

  // ---------- 3) أدوات القراءة ----------
  group('أدوات القراءة');
  await test('عرض مجلد', async () => {
    fs.mkdirSync(path.join(workspace, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'sub', 'inner.txt'), 'inner', 'utf8');
    const r = await runTool(makeCtx(workspace, session1), 'list_dir', { path: '.', depth: 2 });
    assert.ok(r.ok, r.text);
    assert.ok(r.text.includes('note.txt'));
    assert.ok(r.text.includes('inner.txt'));
    return 'عرض الجذر + مجلد فرعي';
  });

  await test('بحث نصي في الملفات', async () => {
    const r = await runTool(makeCtx(workspace, session1), 'search_text', { query: 'السطر الثاني' });
    assert.ok(r.ok, r.text);
    assert.ok(r.text.includes('note.txt:2'), r.text);
    return 'لقى note.txt:2';
  });

  await test('ملف مش موجود بيرجع خطأ مفهوم', async () => {
    const r = await runTool(makeCtx(workspace, session1), 'read_file', { path: 'ghost.txt' });
    assert.strictEqual(r.ok, false);
    assert.ok(r.text.includes('مش موجود'));
    return 'رسالة خطأ واضحة';
  });

  await test('أداة plan للقراءة فقط مابتغيّرش حاجة', async () => {
    const before = fs.readdirSync(workspace).sort().join(',');
    const r = await runTool(makeCtx(workspace, session1), 'plan', { steps: ['اقرأ الملف', 'لخّص'] });
    const after = fs.readdirSync(workspace).sort().join(',');
    assert.ok(r.ok);
    assert.strictEqual(before, after);
    assert.ok(r.text.includes('مفيش أي تغيير'));
    return 'الخطة اتسجلت والمجلد زي ما هو';
  });

  // ---------- 4) الكتابة + الموافقات ----------
  group('الكتابة والموافقات');
  const session2 = Session.create(sessionsDir, { test: 'write' });

  await test('كتابة ملف بعد الموافقة + عرض diff', async () => {
    let approvalPayload = null;
    const ctx = makeCtx(workspace, session2, async (p) => {
      approvalPayload = p;
      return true;
    });
    const r = await runTool(ctx, 'write_file', { path: 'new.txt', content: 'سطر جديد\n' });
    assert.ok(r.ok, r.text);
    assert.ok(approvalPayload, 'الموافقة لازم تكون اتطلبت');
    assert.strictEqual(approvalPayload.kind, 'write');
    assert.ok(approvalPayload.diff.includes('+سطر جديد'), approvalPayload.diff);
    assert.strictEqual(fs.readFileSync(path.join(workspace, 'new.txt'), 'utf8'), 'سطر جديد\n');
    return 'الملف اتكتب + diff ظهر في طلب الموافقة';
  });

  await test('تعديل ملف موجود + الـ diff فيه سطر محذوف ومضاف', async () => {
    let payload = null;
    const ctx = makeCtx(workspace, session2, async (p) => {
      payload = p;
      return true;
    });
    const r = await runTool(ctx, 'write_file', { path: 'new.txt', content: 'سطر معدّل\n' });
    assert.ok(r.ok, r.text);
    assert.ok(payload.diff.includes('-سطر جديد'));
    assert.ok(payload.diff.includes('+سطر معدّل'));
    assert.strictEqual(payload.is_new, false);
    return 'diff: -سطر جديد / +سطر معدّل';
  });

  await test('رفض الموافقة = الملف ماتغيّرش والرفض رجع للموديل كنص', async () => {
    const before = fs.readFileSync(path.join(workspace, 'new.txt'), 'utf8');
    const ctx = makeCtx(workspace, session2, async () => false);
    const r = await runTool(ctx, 'write_file', { path: 'new.txt', content: 'محتوى مرفوض\n' });
    assert.strictEqual(r.ok, false);
    assert.ok(r.text.includes('رفض'), r.text);
    assert.strictEqual(fs.readFileSync(path.join(workspace, 'new.txt'), 'utf8'), before);
    return 'الرفض رجع نص واضح والملف زي ما هو';
  });

  // ---------- 5) shell ----------
  group('تشغيل الأوامر (shell)');
  const session3 = Session.create(sessionsDir, { test: 'shell' });

  await test('أمر بموافقة بيشتغل وبيرجع المخرجات', async () => {
    let payload = null;
    const ctx = makeCtx(workspace, session3, async (p) => {
      payload = p;
      return true;
    });
    const r = await runTool(ctx, 'run_shell', { command: 'echo hello-from-agent' });
    assert.ok(r.ok, r.text);
    assert.strictEqual(payload.kind, 'shell');
    assert.ok(payload.command.includes('echo hello-from-agent'));
    assert.ok(r.text.includes('hello-from-agent'), r.text);
    return 'المخرجات: hello-from-agent';
  });

  await test('رفض الأمر = الأمر مابيتشغّلش خالص', async () => {
    const ctx = makeCtx(workspace, session3, async () => false);
    const r = await runTool(ctx, 'run_shell', { command: 'touch should-not-exist.txt' });
    assert.strictEqual(r.ok, false);
    assert.ok(!fs.existsSync(path.join(workspace, 'should-not-exist.txt')));
    assert.ok(r.text.includes('رفض'));
    return 'الأمر ماتنفذش والملف مش موجود';
  });

  await test('مخرجات كبيرة بتتقص والنص الكامل بيتحفظ', async () => {
    const ctx = makeCtx(workspace, session3, async () => true);
    const r = await runTool(ctx, 'run_shell', { command: 'node -e "process.stdout.write(\'x\'.repeat(30000))"', timeout_sec: 30 });
    assert.ok(r.text.includes('تم اختصار'), 'لازم يبان إن المخرجات اتقصرت');
    const m = r.text.match(/النص الكامل اتحفظ في: (\S+)/);
    assert.ok(m, 'لازم يكون فيه مسار للملف الكامل');
    const full = fs.readFileSync(m[1], 'utf8');
    assert.strictEqual(full.length, 30000);
    return 'اتقص لـ ' + r.text.length + ' حرف، الكامل ' + full.length + ' حرف في ' + path.basename(m[1]);
  });

  await test('أمر بياخد وقت أطول من المهلة بيتوقف', async () => {
    const ctx = makeCtx(workspace, session3, async () => true);
    const r = await runTool(ctx, 'run_shell', { command: 'node -e "setTimeout(()=>{},20000)"', timeout_sec: 2 });
    assert.ok(r.text.includes('اتوقف'), r.text);
    assert.ok(r.meta.timed_out, 'meta.timed_out');
    return 'اتوقف بعد المهلة (2 ثانية)';
  });

  // ---------- 6) وضع الخطة ----------
  group('وضع الخطة (قراءة فقط)');
  await test('وضع الخطة بيمنع الكتابة وتشغيل الأوامر', async () => {
    const ctx = makeCtx(workspace, session3, async () => true, true);
    const w = await runTool(ctx, 'write_file', { path: 'blocked.txt', content: 'x' });
    const s = await runTool(ctx, 'run_shell', { command: 'echo nope' });
    assert.strictEqual(w.ok, false);
    assert.strictEqual(s.ok, false);
    assert.ok(!fs.existsSync(path.join(workspace, 'blocked.txt')));
    return 'الكتابة والأوامر اتقفلوا في وضع الخطة';
  });

  // ---------- 7) Undo ----------
  group('التراجع (Undo)');
  const undoWs = path.join(root, 'undo-ws');
  fs.mkdirSync(undoWs, { recursive: true });
  const session4 = Session.create(sessionsDir, { test: 'undo' });

  await test('تراجع بيرجّع محتوى الملف القديم', async () => {
    const ctx = makeCtx(undoWs, session4, async () => true);
    await runTool(ctx, 'write_file', { path: 'doc.txt', content: 'الإصدار الأول\n' });
    await runTool(ctx, 'write_file', { path: 'doc.txt', content: 'الإصدار الثاني\n' });
    assert.strictEqual(fs.readFileSync(path.join(undoWs, 'doc.txt'), 'utf8'), 'الإصدار الثاني\n');
    const res = session4.undoLast();
    assert.ok(res.ok, JSON.stringify(res));
    assert.strictEqual(fs.readFileSync(path.join(undoWs, 'doc.txt'), 'utf8'), 'الإصدار الأول\n');
    return 'رجّع "الإصدار الأول"';
  });

  await test('تراجع تاني بيرجّع الملف لحالة ما قبل الإنشاء (بيتشال)', async () => {
    const res = session4.undoLast();
    assert.ok(res.ok);
    assert.ok(!fs.existsSync(path.join(undoWs, 'doc.txt')), 'الملف المفروض يتشال لأنه كان جديد');
    return 'الملف اللي كان جديد اتشال';
  });

  await test('تراجع من غير تعديلات بيرجع رسالة مفهومة', () => {
    const res = session4.undoLast();
    assert.strictEqual(res.ok, false);
    assert.ok(res.reason.includes('مفيش'));
    return 'رسالة: ' + res.reason;
  });

  // ---------- 8) معالجة 429 ----------
  group('معالجة 429 و Retry-After');
  const mock429 = createMockServer({
    script: [{ type: '429', retryAfter: 1 }, { type: 'text', content: 'نجحت بعد إعادة المحاولة' }]
  });
  const base429 = await mock429.listen();

  await test('429 مع Retry-After بيستنى وينجح', async () => {
    const events = [];
    const messages = [{ role: 'user', content: 'جرب' }];
    const t0 = Date.now();
    const res = await runAgent({
      settings: baseSettings(base429),
      messages,
      ctx: makeCtx(workspace, session3),
      onEvent: (ev) => events.push(ev)
    });
    const elapsed = Date.now() - t0;
    const retry = events.find((e) => e.type === 'retry');
    assert.ok(retry, 'لازم يكون فيه حدث retry');
    assert.strictEqual(retry.status, 429);
    assert.strictEqual(retry.source, 'retry-after');
    assert.strictEqual(retry.delay_ms, 1000);
    assert.ok(elapsed >= 950, 'استنى فعلاً: ' + elapsed + 'ms');
    assert.ok(res.content.includes('نجحت بعد إعادة المحاولة'));
    assert.strictEqual(mock429.state.requests.length, 2);
    return 'محاولة أولى 429 (Retry-After: 1s) → نجاح في المحاولة 2 بعد ' + elapsed + 'ms';
  });

  await test('429 متكرر بيوقف بعد سقف المحاولات برسالة واضحة', async () => {
    const mock = createMockServer({ script: [], fallback: { type: '429', retryAfter: 0 } });
    const base = await mock.listen();
    const events = [];
    let err = null;
    try {
      await runAgent({
        settings: baseSettings(base, { max_turns: 1 }),
        messages: [{ role: 'user', content: 'x' }],
        ctx: makeCtx(workspace, session3),
        onEvent: (ev) => events.push(ev),
        maxAttempts: 3
      });
    } catch (e) {
      err = e;
    }
    await mock.close();
    assert.ok(err, 'لازم يرمي خطأ');
    assert.ok(err.message.includes('429'), err.message);
    assert.strictEqual(events.filter((e) => e.type === 'retry').length, 2);
    return 'وقف بعد 3 محاولات: ' + err.message.slice(0, 60);
  });

  await mock429.close();

  // ---------- 9) الحلقة الكاملة ----------
  group('حلقة الوكيل الكاملة على سيرفر mock');
  const loopWs = path.join(root, 'loop-ws');
  fs.mkdirSync(loopWs, { recursive: true });
  fs.writeFileSync(path.join(loopWs, 'a.txt'), 'محتوى الملف أ\n', 'utf8');

  const mockLoop = createMockServer({
    script: [
      { type: 'tool', calls: [{ name: 'read_file', args: { path: 'a.txt' } }] },
      { type: 'tool', calls: [{ name: 'write_file', args: { path: 'report.md', content: '# تقرير\nالملف أ اتقرأ\n' } }] },
      { type: 'text', content: 'خلصت: قريت a.txt وعملت report.md' }
    ]
  });
  const baseLoop = await mockLoop.listen();

  await test('tool call → تنفيذ → رجوع للموديل → رد نهائي', async () => {
    const events = [];
    const messages = [{ role: 'user', content: 'اقرأ a.txt واعمل تقرير' }];
    const session = Session.create(sessionsDir, { test: 'loop' });
    const res = await runAgent({
      settings: baseSettings(baseLoop),
      messages,
      ctx: makeCtx(loopWs, session, async () => true),
      onEvent: (ev) => events.push(ev)
    });
    assert.ok(res.ok);
    assert.strictEqual(res.turns, 3);
    assert.ok(res.content.includes('خلصت'));
    assert.ok(fs.existsSync(path.join(loopWs, 'report.md')), 'الملف المفروض يكون اتكتب');
    const toolResults = events.filter((e) => e.type === 'tool_result');
    assert.strictEqual(toolResults.length, 2);
    assert.ok(toolResults[0].text.includes('محتوى الملف أ'));
    // الرسائل اللي رجعت للموديل لازم تكون فيها tool messages
    const toolMsgs = messages.filter((m) => m.role === 'tool');
    assert.strictEqual(toolMsgs.length, 2);
    assert.strictEqual(mockLoop.state.requests.length, 3);
    const lastBody = mockLoop.state.requests[2].body;
    assert.ok(lastBody.tools && lastBody.tools.length === 6, 'الأدوات لازم تتبعت مع كل طلب');
    return '3 دورات، أداتين اتنفذوا، والملف اتكتب';
  });

  await test('الـ API key بيتبعت في Authorization (والسيرفر شافه)', () => {
    const auth = mockLoop.state.requests[0].headers.authorization;
    assert.strictEqual(auth, 'Bearer test-key-123');
    return 'Authorization: Bearer test-key-123';
  });

  await test('streaming: الرد وصل على أجزاء (delta) مش مرة واحدة', async () => {
    const events = [];
    const mock = createMockServer({ script: [{ type: 'text', content: 'رد طويل شوية عشان يتقسم على أجزاء كتير في الـ streaming.' }] });
    const base = await mock.listen();
    await runAgent({
      settings: baseSettings(base),
      messages: [{ role: 'user', content: 'x' }],
      ctx: makeCtx(loopWs, session3),
      onEvent: (ev) => events.push(ev)
    });
    await mock.close();
    const deltas = events.filter((e) => e.type === 'delta');
    assert.ok(deltas.length >= 3, 'عدد الأجزاء=' + deltas.length);
    return deltas.length + ' أجزاء streaming';
  });

  await test('سقف الـ turns بيوقف الحلقة', async () => {
    const script = [];
    for (let i = 0; i < 10; i++) script.push({ type: 'tool', calls: [{ name: 'list_dir', args: { path: '.' } }] });
    const mock = createMockServer({ script });
    const base = await mock.listen();
    const events = [];
    const res = await runAgent({
      settings: baseSettings(base, { max_turns: 3 }),
      messages: [{ role: 'user', content: 'لف في دايرة' }],
      ctx: makeCtx(loopWs, session3),
      onEvent: (ev) => events.push(ev)
    });
    await mock.close();
    assert.strictEqual(res.stopped, 'turn_limit');
    assert.strictEqual(res.turns, 3);
    assert.strictEqual(mock.state.requests.length, 3);
    assert.ok(events.some((e) => e.type === 'limit'));
    return 'وقف عند 3 دورات زي السقف';
  });

  await test('رفض الموافقة داخل الحلقة بيرجع للموديل كنص مش بيكسر الحلقة', async () => {
    const ws = path.join(root, 'reject-ws');
    fs.mkdirSync(ws, { recursive: true });
    const mock = createMockServer({
      script: [
        { type: 'tool', calls: [{ name: 'write_file', args: { path: 'x.txt', content: 'x' } }] },
        { type: 'text', content: 'طيب مش هكتب، هشرحلك الخطة بس' }
      ]
    });
    const base = await mock.listen();
    const messages = [{ role: 'user', content: 'اكتب ملف' }];
    const res = await runAgent({
      settings: baseSettings(base),
      messages,
      ctx: makeCtx(ws, session3, async () => false),
      onEvent: () => {}
    });
    await mock.close();
    assert.ok(res.ok);
    assert.ok(res.content.includes('مش هكتب'));
    const toolMsg = messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg && toolMsg.content.includes('رفض'), 'الرفض لازم يوصل للموديل');
    assert.ok(!fs.existsSync(path.join(ws, 'x.txt')));
    return 'الرفض وصل للموديل والملف ماتكتبش';
  });

  await test('إيقاف (abort) بيقطع الحلقة', async () => {
    const controller = new AbortController();
    controller.abort();
    let err = null;
    try {
      await runAgent({
        settings: baseSettings(baseLoop),
        messages: [{ role: 'user', content: 'x' }],
        ctx: makeCtx(loopWs, session3),
        onEvent: () => {},
        signal: controller.signal
      });
    } catch (e) {
      err = e;
    }
    assert.ok(err && err.message === 'aborted', err && err.message);
    return 'الحلقة اتقطعت برسالة aborted';
  });

  // ---------- 10) سجل الجلسة ----------
  group('سجل الجلسة JSONL');
  await test('كل الأحداث بتتسجل كـ JSON صالح', async () => {
    const lines = fs.readFileSync(session1.eventsPath, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 1);
    for (const line of lines) JSON.parse(line);
    return lines.length + ' سطر JSON صالح في events.jsonl';
  });

  await test('السجل فيه رسائل المستخدم ونتائج الأدوات، ومفيش مفتاح API', async () => {
    const sessionLog = Session.create(sessionsDir, { test: 'log' });
    const mock = createMockServer({ script: [{ type: 'text', content: 'تمام' }] });
    const base = await mock.listen();
    const messages = [{ role: 'user', content: 'اختبار السجل' }];
    sessionLog.log('user_message', { text: 'اختبار السجل' });
    await runAgent({
      settings: baseSettings(base),
      messages,
      ctx: makeCtx(loopWs, sessionLog),
      onEvent: (ev) => sessionLog.log('event', ev)
    });
    await mock.close();
    const raw = fs.readFileSync(sessionLog.eventsPath, 'utf8');
    assert.ok(raw.includes('اختبار السجل'));
    assert.ok(raw.includes('assistant_end'));
    assert.ok(!raw.includes('test-key-123'), 'المفتاح المفروض ميتسجلش في السجل');
    return 'السجل فيه الأحداث ومفيش أي مفتاح';
  });

  // ---------- ملخص ----------
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const report = {
    generated_at: new Date().toISOString(),
    platform: process.platform + ' ' + process.arch,
    node: process.version,
    total: results.length,
    passed,
    failed,
    results
  };
  await mockLoop.close();
  const outJson = path.join(root, 'test-report.json');
  fs.writeFileSync(outJson, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n================');
  console.log('النتيجة: ' + passed + '/' + results.length + ' نجح، ' + failed + ' فشل');
  console.log('تقرير JSON: ' + outJson);
  fs.writeFileSync('/tmp/test-report.json', JSON.stringify(report, null, 2), 'utf8');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('انهيار في الاختبارات:', err);
  process.exit(2);
});
