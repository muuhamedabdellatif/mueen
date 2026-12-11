'use strict';
// اختبار التطبيق الحقيقي (Electron) من أول لآخرة: واجهة + IPC + موافقات + أدوات، مع screenshots.
// بيتشغل بـ: xvfb-run -a npx electron --no-sandbox --disable-gpu test/smoke-main.js
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SHOT_DIR = process.env.MUEEN_SHOT_DIR || '/downloads/screens';
const WORK_WS = path.join(os.tmpdir(), 'mueen-smoke-ws');
const USER_DATA = path.join(os.tmpdir(), 'mueen-smoke-userdata');

fs.mkdirSync(SHOT_DIR, { recursive: true });
fs.rmSync(WORK_WS, { recursive: true, force: true });
fs.mkdirSync(WORK_WS, { recursive: true });
fs.writeFileSync(path.join(WORK_WS, 'notes.txt'), 'ملف تجريبي جوه مجلد العمل\n', 'utf8');
fs.mkdirSync(USER_DATA, { recursive: true });
app.setPath('userData', USER_DATA);

const config = require('../src/core/config');
const { createMockServer } = require('./mock-server');

const PORT = 8791;
const mock = createMockServer({
  script: [
    { type: 'tool', calls: [{ name: 'read_file', args: { path: '../outside.txt' } }] },
    { type: 'tool', calls: [{ name: 'write_file', args: { path: 'report.md', content: '# تقرير\n\nالملف notes.txt اتقرأ بنجاح.\n' } }] },
    { type: 'tool', calls: [{ name: 'run_shell', args: { command: 'echo shell-ok > shell.txt' } }] },
    { type: 'text', content: 'خلصت: المسار اللي بره المجلد اترفض زي المتوقع، وعملت report.md، وشغّلت أمر shell بعد موافقتك.' }
  ]
});
mock.listen(PORT);

config.save(USER_DATA, {
  base_url: 'http://127.0.0.1:' + PORT + '/v1',
  api_key: 'smoke-test-key',
  model: 'mock-model',
  workspace: WORK_WS,
  max_turns: 25
});

const main = require('../src/main.js');

const results = [];
const consoleErrors = [];

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(win, name) {
  const img = await win.webContents.capturePage();
  const png = img.toPNG();
  const file = path.join(SHOT_DIR, name);
  fs.writeFileSync(file, png);
  const size = img.getSize();
  check('screenshot ' + name, png.length > 5000 && size.width > 300, size.width + 'x' + size.height + ' · ' + Math.round(png.length / 1024) + 'KB');
  return file;
}

async function js(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

async function waitFor(win, expr, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  while (Date.now() < deadline) {
    let value = false;
    try {
      value = await js(win, 'Boolean(' + expr + ')');
    } catch (_e) {
      value = false;
    }
    if (value) return true;
    await wait(150);
  }
  throw new Error('وقت انتهى وانتظار فشل: ' + label);
}

app.whenReady().then(async () => {
  try {
    const win = main.getWindow();
    if (!win) throw new Error('الشباك ماتعملش');
    win.webContents.on('console-message', (_e, level, message) => {
      if (level >= 2) consoleErrors.push(message);
    });
    if (win.webContents.isLoading()) {
      await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    }
    await wait(900);

    // 1) الواجهة فتحت والإعدادات اتقرأت
    const title = await js(win, 'document.title');
    const hasUi = await js(win, 'Boolean(window.__mueenUI && document.getElementById("sendBtn"))');
    check('نافذة التطبيق فتحت والواجهة اتحملت', hasUi, 'title=' + title + ' · dir=' + (await js(win, 'document.documentElement.dir')));

    const view = await js(win, 'window.mueen.getSettings().then(v=>v.settings)');
    check('الإعدادات وصلت للواجهة عن طريق IPC', view && view.has_key && view.workspace === WORK_WS, 'model=' + (view && view.model) + ' · workspace=' + (view && view.workspace));
    check('المفتاح مش ظاهر كامل في الواجهة', view && !String(view.api_key_masked).includes('smoke-test-key'), 'masked=' + (view && view.api_key_masked));

    await shot(win, '01-empty.png');

    // 2) الإعدادات
    await js(win, 'window.__mueenUI.openSettings()');
    await wait(350);
    await shot(win, '02-settings.png');
    await js(win, 'document.getElementById("closeSettings").click()');
    await wait(200);

    // 3) نبعت رسالة حقيقية للوكيل على سيرفر mock
    await js(win, `(() => {
      const i = document.getElementById('input');
      i.value = 'اقرأ notes.txt واعمل تقرير، وجرب تقرأ ملف بره مجلد العمل';
      i.dispatchEvent(new Event('input'));
      document.getElementById('sendBtn').click();
      return true;
    })()`);

    // 4) أول موافقة (كتابة ملف) — لازم تظهر وحدها
    await waitFor(win, '!document.getElementById("approvalModal").classList.contains("hidden")', 'ظهور مودال الموافقة (كتابة ملف)');
    const approvalTitle = await js(win, 'document.getElementById("approvalTitle").textContent');
    const approvalBody = await js(win, 'document.getElementById("approvalBody").textContent');
    check('مودال الموافقة ظهر قبل الكتابة', approvalTitle.includes('ملف'), approvalTitle + ' · diff: ' + approvalBody.replace(/\s+/g, ' ').slice(0, 80));
    check('الـ diff فيه سطر مضاف', approvalBody.includes('+') && approvalBody.includes('report.md') === false, approvalBody.split('\n').filter(Boolean).length + ' سطر في الـ diff');
    await shot(win, '03-approval-write.png');
    await js(win, 'document.getElementById("approveBtn").click()');

    // 5) موافقة تانية (shell)
    await waitFor(win, '!document.getElementById("approvalModal").classList.contains("hidden")', 'ظهور مودال الموافقة (shell)');
    const shellBody = await js(win, 'document.getElementById("approvalBody").textContent');
    check('مودال الموافقة ظهر قبل أمر الـ shell', shellBody.includes('echo shell-ok'), shellBody.trim());
    await shot(win, '04-approval-shell.png');
    await js(win, 'document.getElementById("approveBtn").click()');

    // 6) نستنى الحلقة تخلص
    await waitFor(win, 'window.__mueenUI.state.busy === false && document.getElementById("approvalModal").classList.contains("hidden")', 'نهاية الحلقة', 30000);
    await wait(500);
    await shot(win, '05-chat-result.png');

    const toolCards = await js(win, 'document.querySelectorAll("details.tool").length');
    const failedCards = await js(win, 'document.querySelectorAll("details.tool .tstat.err").length');
    const assistantText = await js(win, '[...document.querySelectorAll(".msg.assistant .bubble")].map(e=>e.textContent).join(" | ")');
    check('الحلقة نفّذت 3 أدوات في الواجهة', toolCards === 3, 'tool cards=' + toolCards);
    check('قراءة مسار بره المجلد رجعت فشل في الواجهة', failedCards === 1, 'failed cards=' + failedCards);
    check('رد الموديل النهائي ظهر في الشات', assistantText.includes('خلصت'), assistantText.slice(0, 120));

    // 7) الملفات على القرص
    const reportPath = path.join(WORK_WS, 'report.md');
    const shellPath = path.join(WORK_WS, 'shell.txt');
    check('report.md اتكتب فعلاً على القرص', fs.existsSync(reportPath) && fs.readFileSync(reportPath, 'utf8').includes('تقرير'), fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf8').replace(/\n/g, ' ').slice(0, 60) : 'مش موجود');
    check('أمر الـ shell اتنفذ وانتج shell.txt', fs.existsSync(shellPath), fs.existsSync(shellPath) ? fs.readFileSync(shellPath, 'utf8').trim() : 'مش موجود');

    // 8) التراجع من الواجهة
    await js(win, 'document.getElementById("undoBtn").click()');
    await wait(700);
    check('زرار التراجع رجّع الحالة قبل آخر تعديل', !fs.existsSync(reportPath), fs.existsSync(reportPath) ? 'الملف لسه موجود' : 'report.md اتشال بعد التراجع');
    await shot(win, '06-after-undo.png');

    // 9) سجل الجلسة
    const sessionsRoot = path.join(USER_DATA, 'sessions');
    const sessionDirs = fs.readdirSync(sessionsRoot).map((d) => path.join(sessionsRoot, d));
    const eventsFile = sessionDirs.map((d) => path.join(d, 'events.jsonl')).filter((f) => fs.existsSync(f))[0];
    const eventsRaw = eventsFile ? fs.readFileSync(eventsFile, 'utf8').trim().split('\n') : [];
    const validJson = eventsRaw.every((line) => {
      try {
        JSON.parse(line);
        return true;
      } catch (_e) {
        return false;
      }
    });
    check('سجل الجلسة JSONL اتكتب وصالح', eventsRaw.length > 5 && validJson, eventsRaw.length + ' حدث في ' + (eventsFile ? path.basename(eventsFile) : 'مفيش'));
    check('السجل مش فيه المفتاح', eventsFile ? !fs.readFileSync(eventsFile, 'utf8').includes('smoke-test-key') : false, 'بحثت عن smoke-test-key');

    check('مفيش أخطاء console في الواجهة', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' / '));

    const failed = results.filter((r) => !r.ok).length;
    fs.writeFileSync(path.join(SHOT_DIR, 'smoke-report.json'), JSON.stringify({ total: results.length, failed, results }, null, 2), 'utf8');
    console.log('\nنتيجة اختبار Electron: ' + (results.length - failed) + '/' + results.length + ' نجح');
    await mock.close();
    app.exit(failed ? 1 : 0);
  } catch (err) {
    console.log('SMOKE ERROR: ' + (err && err.stack ? err.stack : err));
    results.push({ name: 'smoke run', ok: false, detail: String(err && err.message) });
    fs.writeFileSync(path.join(SHOT_DIR, 'smoke-report.json'), JSON.stringify({ total: results.length, failed: results.length, results }, null, 2), 'utf8');
    try {
      await mock.close();
    } catch (_e) { /* ignore */ }
    app.exit(2);
  }
});
