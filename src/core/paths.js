'use strict';
// تقييد المسارات: كل مسار لازم يكون جوه مجلد العمل اللي المستخدم اختاره.
const fs = require('fs');
const path = require('path');

class PathEscapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PathEscapeError';
  }
}

function realOrSelf(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch (_e) {
    return path.resolve(p);
  }
}

function isInside(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  const rel = path.relative(r, t);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep);
}

// بيرجّع المسار المطلق لو داخل مجلد العمل، وإلا يرمي PathEscapeError
function resolveInWorkspace(root, userPath) {
  if (!root || typeof root !== 'string') {
    throw new PathEscapeError('مفيش مجلد عمل متحدد. اختار مجلد العمل من الإعدادات الأول.');
  }
  const rootResolved = path.resolve(root);
  const raw = userPath == null ? '' : String(userPath).trim();
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootResolved, raw || '.');
  if (!isInside(rootResolved, target)) {
    throw new PathEscapeError('المسار خارج مجلد العمل ومرفوض: ' + raw);
  }
  // منع الهروب عن طريق symlink: بنفحص أعمق جزء موجود من المسار
  let probe = target;
  let guard = 0;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe && guard < 200) {
    probe = path.dirname(probe);
    guard++;
  }
  const realProbe = realOrSelf(probe);
  const realRoot = realOrSelf(rootResolved);
  if (!isInside(realRoot, realProbe)) {
    throw new PathEscapeError('المسار بيشاور على مكان خارج مجلد العمل (symlink) ومرفوض: ' + raw);
  }
  return target;
}

function relativeToWorkspace(root, absPath) {
  const rel = path.relative(path.resolve(root), path.resolve(absPath));
  return rel === '' ? '.' : rel;
}

module.exports = { PathEscapeError, isInside, resolveInWorkspace, relativeToWorkspace };
