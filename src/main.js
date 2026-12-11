'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const config = require('./core/config');
const { Session } = require('./core/session');
const { runAgent } = require('./core/agent');

let win = null;
let settings = null;
let session = null;
let running = false;
let controller = null;
let readOnly = false;
const messages = [];
const pendingApprovals = new Map();

function userDataDir() {
  return app.getPath('userData');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    backgroundColor: '#0f1418',
    title: 'مُعين — وكيل محلي',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', () => {
    win = null;
    for (const resolve of pendingApprovals.values()) resolve(false);
    pendingApprovals.clear();
  });
  return win;
}

function newSession() {
  const base = path.join(userDataDir(), 'sessions');
  session = Session.create(base, {
    model: settings.model,
    base_url: settings.base_url,
    workspace: settings.workspace
  });
  messages.length = 0;
  return session;
}

function requestApproval(payload) {
  return new Promise((resolve) => {
    if (!win) return resolve(false);
    const id = 'ap-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    pendingApprovals.set(id, resolve);
    win.webContents.send('approval:request', Object.assign({ id: id }, payload));
  });
}

function sendEvent(ev) {
  if (session) session.log('event', ev);
  if (win && !win.isDestroyed()) win.webContents.send('agent:event', ev);
}

app.whenReady().then(() => {
  settings = config.load(userDataDir());
  newSession();
  createWindow();

  ipcMain.handle('settings:get', () => ({
    settings: config.publicView(settings),
    presets: config.PRESETS,
    app: { version: app.getVersion(), platform: process.platform, userData: userDataDir(), session: session && path.basename(session.dir) }
  }));

  ipcMain.handle('settings:save', (_e, payload) => {
    const next = Object.assign({}, settings, payload || {});
    if (payload && (payload.api_key === '' || payload.api_key == null)) next.api_key = settings.api_key;
    settings = config.save(userDataDir(), next);
    return { ok: true, settings: config.publicView(settings) };
  });

  ipcMain.handle('settings:clear-key', () => {
    settings = config.save(userDataDir(), Object.assign({}, settings, { api_key: '' }));
    return { ok: true, settings: config.publicView(settings) };
  });

  ipcMain.handle('workspace:pick', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'اختار مجلد العمل',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settings.workspace || app.getPath('home')
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    settings = config.save(userDataDir(), Object.assign({}, settings, { workspace: res.filePaths[0] }));
    return { ok: true, workspace: settings.workspace };
  });

  ipcMain.handle('workspace:open', () => {
    if (settings.workspace && fs.existsSync(settings.workspace)) shell.openPath(settings.workspace);
    return { ok: true };
  });

  ipcMain.handle('approval:respond', (_e, payload) => {
    const resolve = pendingApprovals.get(payload && payload.id);
    if (resolve) {
      pendingApprovals.delete(payload.id);
      resolve(!!payload.approved);
    }
    return { ok: true };
  });

  ipcMain.handle('chat:send', async (_e, payload) => {
    const text = String((payload && payload.text) || '').trim();
    if (!text) return { ok: false, error: 'الرسالة فاضية.' };
    if (running) return { ok: false, error: 'الوكيل مشغول بمهمة تانية.' };
    if (!settings.api_key) return { ok: false, error: 'مفيش API key. افتح الإعدادات وحط المفتاح الأول.' };
    if (!settings.workspace) return { ok: false, error: 'اختار مجلد العمل من الإعدادات الأول.' };
    if (!fs.existsSync(settings.workspace)) return { ok: false, error: 'مجلد العمل مش موجود على الجهاز: ' + settings.workspace };

    readOnly = !!(payload && payload.read_only);
    running = true;
    controller = new AbortController();
    messages.push({ role: 'user', content: text });
    if (session) session.log('user_message', { text: text, read_only: readOnly });
    try {
      const result = await runAgent({
        settings: settings,
        messages: messages,
        ctx: {
          workspace: settings.workspace,
          session: session,
          approve: requestApproval,
          readOnly: readOnly
        },
        onEvent: sendEvent,
        signal: controller.signal
      });
      if (session) session.log('agent_done', { turns: result.turns, stopped: result.stopped });
      return { ok: true, result: result, undo_pending: session ? session.pendingUndoCount() : 0 };
    } catch (err) {
      const msg = err && err.message === 'aborted' ? 'اتوقفت بناءً على طلبك.' : (err && err.message) || String(err);
      if (session) session.log('agent_error', { message: msg });
      sendEvent({ type: 'error', message: msg });
      return { ok: false, error: msg };
    } finally {
      running = false;
      controller = null;
      readOnly = false;
    }
  });

  ipcMain.handle('chat:abort', () => {
    if (controller) controller.abort();
    return { ok: true };
  });

  ipcMain.handle('chat:reset', () => {
    messages.length = 0;
    newSession();
    return { ok: true, session: session && path.basename(session.dir) };
  });

  ipcMain.handle('undo:last', () => {
    if (!session) return { ok: false, reason: 'مفيش جلسة.' };
    const res = session.undoLast();
    sendEvent({ type: 'undo', result: res });
    return res;
  });

  ipcMain.handle('session:info', () => ({
    dir: session && session.dir,
    undo_pending: session ? session.pendingUndoCount() : 0,
    events_file: session && session.eventsPath
  }));

  ipcMain.handle('session:open-folder', () => {
    if (session) shell.openPath(session.dir);
    return { ok: true };
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

module.exports = { getWindow: () => win };
