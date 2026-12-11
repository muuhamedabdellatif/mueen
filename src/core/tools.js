'use strict';
// أدوات الوكيل: قراءة/كتابة/عرض مجلد/بحث/تشغيل أوامر/خطة.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PathEscapeError, resolveInWorkspace, relativeToWorkspace } = require('./paths');
const { buildDiff } = require('./diff');

const MAX_READ_CHARS = 120000;
const MAX_READ_LINES = 2000;
const SHELL_HEAD = 5000;
const SHELL_TAIL = 2000;
const SHELL_LIMIT = SHELL_HEAD + SHELL_TAIL;
const MAX_SHELL_CAPTURE = 4 * 1024 * 1024;

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv']);

function toolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'قراءة محتوى ملف نصي من مجلد العمل. بترجع الأسطر مرقمة.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'مسار الملف بالنسبة لمجلد العمل' },
            start_line: { type: 'integer', description: 'أول سطر (اختياري، يبدأ من 1)' },
            end_line: { type: 'integer', description: 'آخر سطر (اختياري)' }
          },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'كتابة أو تعديل ملف. بيطلب موافقة المستخدم قبل التنفيذ وبينعرض الـ diff.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'مسار الملف بالنسبة لمجلد العمل' },
            content: { type: 'string', description: 'المحتوى الكامل الجديد للملف' }
          },
          required: ['path', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'عرض محتويات مجلد داخل مجلد العمل (الملفات والمجلدات).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'المجلد، افتراضيًا جذر مجلد العمل' },
            depth: { type: 'integer', description: 'عمق العرض، من 1 لـ 4 (افتراضي 1)' }
          },
          required: []
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'search_text',
        description: 'بحث نصي في ملفات مجلد العمل وبيرجّع المسار ورقم السطر.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'النص المطلوب البحث عنه' },
            path: { type: 'string', description: 'مجلد أو ملف البحث (اختياري)' },
            ignore_case: { type: 'boolean', description: 'تجاهل حالة الحروف (افتراضي true)' },
            max_results: { type: 'integer', description: 'أقصى عدد نتائج (افتراضي 60)' }
          },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'run_shell',
        description: 'تشغيل أمر في التيرمنال جوه مجلد العمل. بيطلب موافقة صريحة من المستخدم قبل التشغيل.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'الأمر المطلوب تشغيله' },
            timeout_sec: { type: 'integer', description: 'مهلة التنفيذ بالثواني (افتراضي 60)' }
          },
          required: ['command']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'plan',
        description: 'تسجيل خطة عمل خطوة بخطوة قبل التنفيذ. أداة للقراءة فقط ومابتغيّرش أي حاجة.',
        parameters: {
          type: 'object',
          properties: {
            steps: { type: 'array', items: { type: 'string' }, description: 'خطوات الخطة بالترتيب' }
          },
          required: ['steps']
        }
      }
    }
  ];
}

function ok(text, meta) {
  return { ok: true, text: String(text), meta: meta || null };
}
function fail(text, meta) {
  return { ok: false, text: String(text), meta: meta || null };
}

function isProbablyBinary(buf) {
  const probe = buf.subarray(0, 8000);
  for (let i = 0; i < probe.length; i++) if (probe[i] === 0) return true;
  return false;
}

function numberLines(text, startLine) {
  const lines = text.split('\n');
  const width = String(startLine + lines.length).length;
  return lines
    .map((line, i) => String(startLine + i).padStart(width, ' ') + ' | ' + line)
    .join('\n');
}

function toolReadFile(ctx, args) {
  let abs;
  try {
    abs = resolveInWorkspace(ctx.workspace, args.path);
  } catch (e) {
    return fail(e.message);
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (_e) {
    return fail('الملف مش موجود: ' + args.path);
  }
  if (stat.isDirectory()) return fail('ده مجلد مش ملف: ' + args.path);
  const buf = fs.readFileSync(abs);
  if (isProbablyBinary(buf)) return fail('الملف مش نصي (binary)، مقدرش أقرأه كنص: ' + args.path);
  let text = buf.toString('utf8');
  const allLines = text.split('\n');
  const start = Math.max(1, parseInt(args.start_line, 10) || 1);
  const end = args.end_line ? Math.min(allLines.length, parseInt(args.end_line, 10) || allLines.length) : allLines.length;
  const slice = allLines.slice(start - 1, Math.min(end, start - 1 + MAX_READ_LINES));
  text = slice.join('\n');
  let note = '';
  if (slice.length === MAX_READ_LINES && end - start + 1 > MAX_READ_LINES) {
    note = '\n... (الملف أطول، اقرأ باقي الأسطر بـ start_line)';
  }
  if (text.length > MAX_READ_CHARS) {
    text = text.slice(0, MAX_READ_CHARS);
    note += '\n... (تم اختصار المحتوى لـ ' + MAX_READ_CHARS + ' حرف)';
  }
  return ok(numberLines(text, start) + note, { path: args.path, lines: slice.length });
}

async function toolWriteFile(ctx, args) {
  let abs;
  try {
    abs = resolveInWorkspace(ctx.workspace, args.path);
  } catch (e) {
    return fail(e.message);
  }
  if (ctx.readOnly) return fail('وضع الخطة مفعّل (قراءة فقط): الكتابة على الملفات متقفلة. اقترح الخطة للمستخدم.');
  const rel = relativeToWorkspace(ctx.workspace, abs);
  const existed = fs.existsSync(abs);
  if (existed && fs.statSync(abs).isDirectory()) return fail('ده مجلد مش ملف: ' + args.path);
  const oldContent = existed ? fs.readFileSync(abs, 'utf8') : '';
  const newContent = String(args.content == null ? '' : args.content);
  if (existed && oldContent === newContent) {
    return ok('الملف بالفعل فيه نفس المحتوى، مفيش تغيير: ' + rel);
  }
  const diff = buildDiff(oldContent, newContent);
  const approved = await ctx.approve({
    kind: 'write',
    path: rel,
    abs_path: abs,
    is_new: !existed,
    added: diff.added,
    removed: diff.removed,
    diff: diff.text
  });
  if (!approved) {
    return fail('المستخدم رفض تعديل الملف "' + rel + '". الملف ماتغيّرش. اسأله إيه اللي عايزه أو اقترح بديل.');
  }
  const snap = ctx.session ? ctx.session.snapshot(abs, rel, oldContent, existed) : null;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, newContent, 'utf8');
  if (ctx.session) ctx.session.log('file_write', { rel_path: rel, snapshot_id: snap && snap.id, added: diff.added, removed: diff.removed });
  return ok(
    'تم ' + (existed ? 'تعديل' : 'إنشاء') + ' الملف: ' + rel + ' (+' + diff.added + ' / -' + diff.removed + ' سطر)',
    { path: rel, snapshot_id: snap && snap.id, added: diff.added, removed: diff.removed }
  );
}

function toolListDir(ctx, args) {
  let abs;
  try {
    abs = resolveInWorkspace(ctx.workspace, args.path || '.');
  } catch (e) {
    return fail(e.message);
  }
  if (!fs.existsSync(abs)) return fail('المجلد مش موجود: ' + (args.path || '.'));
  if (!fs.statSync(abs).isDirectory()) return fail('ده ملف مش مجلد: ' + (args.path || '.'));
  const depth = Math.max(1, Math.min(4, parseInt(args.depth, 10) || 1));
  const out = [];
  let count = 0;
  function walk(dir, prefix, level) {
    if (level > depth || count > 800) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_e) {
      return;
    }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      if (SKIP_DIRS.has(entry.name)) {
        out.push(prefix + entry.name + '/ (اتخطى)');
        continue;
      }
      const full = path.join(dir, entry.name);
      count++;
      if (entry.isDirectory()) {
        out.push(prefix + entry.name + '/');
        walk(full, prefix + '  ', level + 1);
      } else {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch (_e) { /* ignore */ }
        out.push(prefix + entry.name + ' (' + size + ' بايت)');
      }
      if (count > 800) {
        out.push('... (العدد كبير، العرض اتقطع)');
        return;
      }
    }
  }
  walk(abs, '', 1);
  const header = 'محتوى: ' + (args.path || '.') + '\n';
  return ok(header + (out.length ? out.join('\n') : '(مجلد فاضي)'), { entries: out.length });
}

function toolSearchText(ctx, args) {
  const query = String(args.query == null ? '' : args.query);
  if (!query) return fail('محتاج نص للبحث.');
  let base;
  try {
    base = resolveInWorkspace(ctx.workspace, args.path || '.');
  } catch (e) {
    return fail(e.message);
  }
  const ignoreCase = args.ignore_case !== false;
  const maxResults = Math.max(1, Math.min(300, parseInt(args.max_results, 10) || 60));
  const needle = ignoreCase ? query.toLowerCase() : query;
  const results = [];
  let scanned = 0;
  let filesScanned = 0;

  function searchFile(file) {
    if (results.length >= maxResults || filesScanned > 5000) return;
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (_e) {
      return;
    }
    if (!stat.isFile() || stat.size > 1024 * 1024) return;
    filesScanned++;
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch (_e) {
      return;
    }
    if (isProbablyBinary(buf)) return;
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const hay = ignoreCase ? lines[i].toLowerCase() : lines[i];
      if (hay.includes(needle)) {
        results.push(relativeToWorkspace(ctx.workspace, file) + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 240));
        if (results.length >= maxResults) return;
      }
    }
  }

  function walk(dir) {
    if (results.length >= maxResults || scanned > 20000) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_e) {
      return;
    }
    for (const entry of entries) {
      scanned++;
      if (results.length >= maxResults || scanned > 20000) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) searchFile(full);
    }
  }

  const stat = fs.statSync(base);
  if (stat.isFile()) searchFile(base);
  else walk(base);

  if (!results.length) return ok('مفيش نتائج لـ "' + query + '" في ' + (args.path || 'مجلد العمل'), { matches: 0 });
  return ok('نتائج البحث عن "' + query + '" (' + results.length + '):\n' + results.join('\n'), { matches: results.length });
}

function truncateShellOutput(full, session, label) {
  if (full.length <= SHELL_LIMIT) return { text: full, truncated: false };
  let artifact = '';
  if (session) {
    try {
      artifact = session.writeArtifact(label || 'shell-output', full);
    } catch (_e) { /* ignore */ }
  }
  const text =
    full.slice(0, SHELL_HEAD) +
    '\n\n... (تم اختصار ' + (full.length - SHELL_LIMIT) + ' حرف من المخرجات) ...\n' +
    (artifact ? 'النص الكامل اتحفظ في: ' + artifact + '\n' : '') +
    '\n' +
    full.slice(full.length - SHELL_TAIL);
  return { text: text, truncated: true, artifact: artifact };
}

function execShell(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const isWin = process.platform === 'win32';
    const child = spawn(command, {
      cwd: cwd,
      shell: isWin ? true : '/bin/sh',
      windowsHide: true,
      detached: !isWin,
      env: Object.assign({}, process.env)
    });
    let out = '';
    let err = '';
    let killedForTimeout = false;
    let killedForSize = false;
    const timer = setTimeout(() => {
      killedForTimeout = true;
      try {
        if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], { windowsHide: true });
        else process.kill(-child.pid, 'SIGKILL');
      } catch (_e) {
        try { child.kill('SIGKILL'); } catch (_e2) { /* ignore */ }
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (out.length < MAX_SHELL_CAPTURE) out += chunk.toString('utf8');
      else killedForSize = true;
    });
    child.stderr.on('data', (chunk) => {
      if (err.length < MAX_SHELL_CAPTURE) err += chunk.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err + '\n' + e.message, ms: Date.now() - started, timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout: out, stderr: err, ms: Date.now() - started, timedOut: killedForTimeout, sizeCapped: killedForSize });
    });
  });
}

async function toolRunShell(ctx, args) {
  const command = String(args.command == null ? '' : args.command).trim();
  if (!command) return fail('محتاج أمر للتشغيل.');
  if (ctx.readOnly) return fail('وضع الخطة مفعّل (قراءة فقط): تشغيل الأوامر متقفل. اقترح الخطة للمستخدم.');
  const approved = await ctx.approve({ kind: 'shell', command: command, cwd: ctx.workspace });
  if (!approved) {
    return fail('المستخدم رفض تشغيل الأمر: `' + command + '`. الأمر ماتشغّلش. اسأله عن البديل أو عدّل الأمر.');
  }
  const timeoutSec = Math.max(1, Math.min(300, parseInt(args.timeout_sec, 10) || 60));
  const res = await execShell(command, ctx.workspace, timeoutSec * 1000);
  const parts = [];
  parts.push('الأمر: ' + command);
  parts.push('كود الخروج: ' + res.code + (res.timedOut ? ' (اتوقف بعد ' + timeoutSec + ' ثانية)' : '') + ' — المدة: ' + res.ms + 'ms');
  if (res.stdout) {
    const t = truncateShellOutput(res.stdout, ctx.session, 'stdout');
    parts.push('--- stdout ---\n' + t.text);
    if (t.artifact) parts.push('(المخرجات الكاملة: ' + t.artifact + ')');
  }
  if (res.stderr) {
    const t = truncateShellOutput(res.stderr, ctx.session, 'stderr');
    parts.push('--- stderr ---\n' + t.text);
  }
  if (!res.stdout && !res.stderr) parts.push('(مفيش مخرجات)');
  if (ctx.session) ctx.session.log('shell_run', { command: command, code: res.code, ms: res.ms, timed_out: !!res.timedOut });
  return {
    ok: res.code === 0,
    text: parts.join('\n'),
    meta: { command: command, exit_code: res.code, ms: res.ms, timed_out: !!res.timedOut }
  };
}

function toolPlan(ctx, args) {
  const steps = Array.isArray(args.steps) ? args.steps.map((s) => String(s)) : [];
  if (!steps.length) return fail('الخطة لازم يكون فيها خطوات.');
  if (ctx.session) ctx.session.log('plan', { steps: steps });
  const body = steps.map((s, i) => i + 1 + '. ' + s).join('\n');
  return ok('تم تسجيل الخطة (أداة للقراءة فقط، مفيش أي تغيير حصل):\n' + body, { steps: steps.length });
}

const TOOLS = {
  read_file: { approval: 'none', run: toolReadFile },
  write_file: { approval: 'write', run: toolWriteFile },
  list_dir: { approval: 'none', run: toolListDir },
  search_text: { approval: 'none', run: toolSearchText },
  run_shell: { approval: 'shell', run: toolRunShell },
  plan: { approval: 'none', run: toolPlan }
};

async function runTool(ctx, name, args) {
  const tool = TOOLS[name];
  if (!tool) return fail('أداة غير معروفة: ' + name);
  try {
    return await tool.run(ctx, args || {});
  } catch (e) {
    if (e instanceof PathEscapeError) return fail(e.message);
    return fail('حصل خطأ في تنفيذ الأداة ' + name + ': ' + e.message);
  }
}

module.exports = { toolSchemas, runTool, TOOLS, truncateShellOutput };
