'use strict';
// إعدادات التطبيق: بتتخزن في ملف محلي على الجهاز بس (صلاحيات 600).
const fs = require('fs');
const path = require('path');

const PRESETS = {
  gemini: {
    label: 'Gemini (مجاني)',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    model: 'gemini-2.5-flash',
    key_url: 'https://aistudio.google.com/apikey'
  },
  openai: {
    label: 'OpenAI',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    key_url: 'https://platform.openai.com/api-keys'
  },
  openrouter: {
    label: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
    key_url: 'https://openrouter.ai/keys'
  }
};

const DEFAULTS = {
  base_url: PRESETS.gemini.base_url,
  model: PRESETS.gemini.model,
  api_key: '',
  workspace: '',
  max_turns: 25,
  temperature: 0.2,
  request_timeout_ms: 180000,
  preset: 'gemini'
};

function settingsPath(dir) {
  return path.join(dir, 'settings.json');
}

function normalize(raw) {
  const out = Object.assign({}, DEFAULTS);
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
    }
  }
  out.base_url = String(out.base_url || '').trim();
  out.model = String(out.model || '').trim();
  out.api_key = String(out.api_key || '');
  out.workspace = String(out.workspace || '');
  out.max_turns = Math.max(1, Math.min(200, parseInt(out.max_turns, 10) || 25));
  return out;
}

function load(dir) {
  const file = settingsPath(dir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalize(raw);
  } catch (_e) {
    return normalize({});
  }
}

function save(dir, settings) {
  const file = settingsPath(dir);
  const data = normalize(settings);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_e) { /* على ويندوز مش بيأثر */ }
  return data;
}

// نسخة آمنة للعرض في الواجهة: المفتاح مش بيرجع كامل
function publicView(settings) {
  const key = settings.api_key || '';
  return {
    base_url: settings.base_url,
    model: settings.model,
    workspace: settings.workspace,
    max_turns: settings.max_turns,
    preset: settings.preset || 'custom',
    has_key: key.length > 0,
    api_key_masked: key.length > 0 ? key.slice(0, 4) + '•'.repeat(Math.max(4, key.length - 8)) + key.slice(-4) : ''
  };
}

module.exports = { PRESETS, DEFAULTS, load, save, normalize, publicView, settingsPath };
