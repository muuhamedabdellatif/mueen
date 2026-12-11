'use strict';
// diff بسيط (LCS) لعرض التعديلات قبل الموافقة على الكتابة.

const MAX_CELLS = 4000000;

function lcsOps(a, b) {
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_CELLS) return null;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j]
        ? dp[(i + 1) * w + (j + 1)] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push([' ', a[i]]);
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
      ops.push(['-', a[i]]);
      i++;
    } else {
      ops.push(['+', b[j]]);
      j++;
    }
  }
  while (i < n) ops.push(['-', a[i++]]);
  while (j < m) ops.push(['+', b[j++]]);
  return ops;
}

function splitLines(text) {
  if (text === '') return [];
  return String(text).replace(/\r\n/g, '\n').split('\n');
}

// يرجّع { text, added, removed, truncated }
function buildDiff(oldText, newText, opts) {
  const options = opts || {};
  const context = options.context == null ? 3 : options.context;
  const oldLines = splitLines(oldText == null ? '' : oldText);
  const newLines = splitLines(newText == null ? '' : newText);

  let ops = lcsOps(oldLines, newLines);
  let truncated = false;
  if (!ops) {
    // ملف كبير: مقارنة سطر بسطر بدل LCS
    ops = [];
    const max = Math.max(oldLines.length, newLines.length);
    for (let i = 0; i < max; i++) {
      if (oldLines[i] === newLines[i]) ops.push([' ', oldLines[i] == null ? '' : oldLines[i]]);
      else {
        if (oldLines[i] != null) ops.push(['-', oldLines[i]]);
        if (newLines[i] != null) ops.push(['+', newLines[i]]);
      }
    }
    truncated = true;
  }

  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op[0] === '+') added++;
    else if (op[0] === '-') removed++;
  }

  // تجميع في hunks مع سياق
  const changed = [];
  ops.forEach((op, idx) => {
    if (op[0] !== ' ') changed.push(idx);
  });

  const lines = [];
  let oldNo = 1;
  let newNo = 1;
  const numbers = [];
  for (const op of ops) {
    numbers.push([oldNo, newNo]);
    if (op[0] !== '+') oldNo++;
    if (op[0] !== '-') newNo++;
  }

  if (changed.length === 0) {
    return { text: '(مفيش فروق: المحتوى الجديد مطابق للقديم)', added: 0, removed: 0, truncated };
  }

  const ranges = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }

  const MAX_LINES = options.maxLines == null ? 400 : options.maxLines;
  for (const [start, end] of ranges) {
    if (lines.length > MAX_LINES) {
      lines.push('... (بقية الفروق مش معروضة، الملف كبير)');
      break;
    }
    lines.push('@@ -' + numbers[start][0] + ' +' + numbers[start][1] + ' @@');
    for (let idx = start; idx <= end && idx < ops.length; idx++) {
      lines.push(ops[idx][0] + ops[idx][1]);
    }
  }

  return { text: lines.join('\n'), added, removed, truncated };
}

module.exports = { buildDiff };
