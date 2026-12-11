'use strict';
// سجل الجلسة (JSONL) + snapshots للملفات قبل التعديل عشان زرار التراجع (Undo).
const fs = require('fs');
const path = require('path');

function stamp() {
  return new Date().toISOString();
}

function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'x';
}

class Session {
  constructor(dir) {
    this.dir = dir;
    this.eventsPath = path.join(dir, 'events.jsonl');
    this.snapDir = path.join(dir, 'snapshots');
    this.artifactDir = path.join(dir, 'artifacts');
    this.indexPath = path.join(this.snapDir, 'index.json');
    fs.mkdirSync(this.snapDir, { recursive: true });
    fs.mkdirSync(this.artifactDir, { recursive: true });
    this.snapshots = this._loadIndex();
  }

  static create(baseDir, meta) {
    const id = 'session-' + stamp().replace(/[:.]/g, '-');
    const dir = path.join(baseDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const s = new Session(dir);
    s.log('session_start', Object.assign({ session_id: id }, meta || {}));
    return s;
  }

  _loadIndex() {
    try {
      return JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
    } catch (_e) {
      return [];
    }
  }

  _saveIndex() {
    fs.writeFileSync(this.indexPath, JSON.stringify(this.snapshots, null, 2), 'utf8');
  }

  log(type, data) {
    const row = { ts: stamp(), type: type };
    if (data !== undefined) row.data = data;
    fs.appendFileSync(this.eventsPath, JSON.stringify(row) + '\n', 'utf8');
    return row;
  }

  // بيحفظ نسخة من محتوى الملف قبل التعديل. content = null معناها الملف مش موجود.
  snapshot(absPath, relPath, content, existed) {
    const id = 'snap-' + String(this.snapshots.length + 1).padStart(4, '0') + '-' + Date.now();
    const blob = path.join(this.snapDir, safeName(id) + '.blob');
    if (existed && content != null) fs.writeFileSync(blob, content, 'utf8');
    const entry = {
      id: id,
      ts: stamp(),
      path: absPath,
      rel_path: relPath,
      existed: !!existed,
      blob: existed ? blob : null,
      undone: false
    };
    this.snapshots.push(entry);
    this._saveIndex();
    this.log('snapshot', { id: id, rel_path: relPath, existed: !!existed });
    return entry;
  }

  writeArtifact(name, content) {
    const file = path.join(this.artifactDir, safeName(name) + '-' + Date.now() + '.txt');
    fs.writeFileSync(file, content, 'utf8');
    return file;
  }

  undoLast() {
    for (let i = this.snapshots.length - 1; i >= 0; i--) {
      const snap = this.snapshots[i];
      if (snap.undone) continue;
      if (snap.existed) {
        const content = fs.readFileSync(snap.blob, 'utf8');
        fs.mkdirSync(path.dirname(snap.path), { recursive: true });
        fs.writeFileSync(snap.path, content, 'utf8');
      } else {
        try {
          fs.unlinkSync(snap.path);
        } catch (_e) { /* الملف مش موجود أصلاً */ }
      }
      snap.undone = true;
      snap.undone_at = stamp();
      this._saveIndex();
      this.log('undo', { id: snap.id, rel_path: snap.rel_path, restored_existing: snap.existed });
      return { ok: true, rel_path: snap.rel_path, restored_existing: snap.existed, snapshot_id: snap.id };
    }
    return { ok: false, reason: 'مفيش تعديلات ممكن أترجع عنها في الجلسة دي.' };
  }

  pendingUndoCount() {
    return this.snapshots.filter((s) => !s.undone).length;
  }
}

module.exports = { Session };
