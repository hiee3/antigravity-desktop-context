// Sidecar backend for the Context Usage panel.
//
// Serves the panel and a /api/report endpoint that runs context_report.py (the
// same parser as the /context skill) on the open conversation's database. The
// model's context window and display name come from the app's live model
// catalog (GetAvailableModels), like the agy CLI.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { extractGeminiQuota } from './quota.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'context_report.py');
const GEMINI_DIR = process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
const CONVERSATIONS = join(GEMINI_DIR, 'antigravity', 'conversations');
const DATA_DIR = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(HERE, '.data');
const CATALOG_PATH = join(DATA_DIR, 'model-catalog.json');
const CATALOG_TTL_MS = 5 * 60 * 1000;
const CATALOG_MIN_REFRESH_MS = 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const app = new SidecarApp();

// --- python -------------------------------------------------------------------

const PYTHON_CANDIDATES = process.platform === 'win32'
  ? [['python', []], ['py', ['-3']], ['python3', []], ['uv', ['run', '--no-project', 'python']]]
  : [['python3', []], ['python', []], ['uv', ['run', '--no-project', 'python']]];
let python = null;

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)));
  });
}

async function findPython() {
  if (python) return python;
  const candidates = [...PYTHON_CANDIDATES];
  try {
    const uvPy = (await run('uv', ['python', 'find'], 5000)).trim().split(/\r?\n/)[0]?.trim();
    if (uvPy) candidates.splice(candidates.length - 1, 0, [uvPy, []]);
  } catch { /* uv not available or no managed Python found */ }
  for (const [cmd, pre] of candidates) {
    try {
      const out = await run(cmd, [...pre, '--version'], 5000);
      if (/^Python 3\./.test(out.trim())) {
        python = { cmd, pre };
        return python;
      }
    } catch { /* try the next candidate */ }
  }
  throw new Error('Python 3 not found. Install it from python.org or uv and restart Antigravity.');
}

// --- live model catalog -------------------------------------------------------

let catalogFetchedAt = 0;
let catalogInFlight = null;
let cachedModels = null;
let cachedModelsFetchedAt = '';

function lsRequest(method, body) {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) return Promise.reject(new Error('no language server address'));
  const base = new URL(addr.startsWith('http') ? addr : `http://${addr}`);
  const data = JSON.stringify(body);
  const transport = base.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request({
      hostname: base.hostname,
      port: base.port,
      path: `/exa.language_server_pb.LanguageServerService/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrf,
        'Content-Length': Buffer.byteLength(data),
      },
      timeout: 5000,
      rejectUnauthorized: false,
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${method}: HTTP ${res.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(text)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${method}: timeout`)));
    req.on('error', reject);
    req.end(data);
  });
}

async function refreshCatalog(minAgeMs = CATALOG_TTL_MS) {
  if (catalogInFlight) return catalogInFlight;
  if (Date.now() - catalogFetchedAt < minAgeMs && cachedModels && existsSync(CATALOG_PATH)) return;
  catalogInFlight = (async () => {
    try {
      const resp = await lsRequest('GetAvailableModels', { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } });
      const models = resp?.response?.models || resp?.models || {};
      cachedModels = models;
      cachedModelsFetchedAt = new Date().toISOString();
      const catalog = {};
      for (const [id, m] of Object.entries(models)) {
        const maxTokens = Number(m?.maxTokens) || 0;
        if (maxTokens > 0) catalog[id] = { maxTokens, displayName: m.displayName || '' };
      }
      if (Object.keys(catalog).length) {
        mkdirSync(DATA_DIR, { recursive: true });
        writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
      }
    } catch (err) {
      console.error('[context] model catalog unavailable, using built-in limits:', err.message);
    } finally {
      catalogFetchedAt = Date.now();
      catalogInFlight = null;
    }
  })();
  return catalogInFlight;
}

// --- report -------------------------------------------------------------------

const cache = new Map(); // conversationId -> { key, report }

function workspacePath(uri) {
  if (!uri || !uri.startsWith('file:')) return '';
  let p = decodeURIComponent(uri.replace(/^file:\/\//, ''));
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return p;
}

function fileStamp(path) {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

function buildGeminiQuota(modelId) {
  const q = extractGeminiQuota(cachedModels, modelId, cachedModelsFetchedAt);
  if (!q) return null;
  const nextRefreshMs = catalogFetchedAt > 0 ? catalogFetchedAt + CATALOG_MIN_REFRESH_MS : 0;
  return {
    ...q,
    cooldown_s: CATALOG_MIN_REFRESH_MS / 1000,
    next_refresh_at: nextRefreshMs ? new Date(nextRefreshMs).toISOString() : null,
  };
}

async function report(conversationId, workspaceUri, forceQuotaRefresh = false) {
  if (!UUID.test(conversationId || '')) {
    return { error: 'no-conversation' };
  }
  const db = join(CONVERSATIONS, `${conversationId}.db`);
  if (!existsSync(db)) {
    return { error: 'no-database' };
  }
  const workspace = workspacePath(workspaceUri);
  const dbStamp = [fileStamp(db), fileStamp(`${db}-wal`), workspace].join('|');
  const prev = cache.get(conversationId);
  const dbChanged = !prev || prev.dbStamp !== dbStamp;
  await refreshCatalog((dbChanged || forceQuotaRefresh) ? CATALOG_MIN_REFRESH_MS : CATALOG_TTL_MS);

  const key = [dbStamp, fileStamp(CATALOG_PATH)].join('|');
  if (prev && prev.key === key) {
    return {
      ...prev.report,
      gemini_quota: buildGeminiQuota(prev.report.model_id),
    };
  }

  const { cmd, pre } = await findPython();
  const args = [...pre, SCRIPT, '--db', db, '--json'];
  if (existsSync(CATALOG_PATH)) args.push('--model-catalog', CATALOG_PATH);
  if (workspace) args.push('--workspace', workspace);
  const out = await run(cmd, args);
  const parsed = JSON.parse(out);
  const result = { ...parsed, updatedAt: new Date().toISOString() };
  cache.set(conversationId, { dbStamp, key, report: result });
  return {
    ...result,
    gemini_quota: buildGeminiQuota(result.model_id),
  };
}

app.page('/', () => new Response(readFileSync(join(HERE, 'index.html'), 'utf8'), { contentType: 'text/html' }));

app.api('/api/report', async (data) => {
  try {
    const forceQuotaRefresh = data.refreshQuota === '1' || data.refreshQuota === 'true';
    return await report(data.conversationId, data.workspace, forceQuotaRefresh);
  } catch (err) {
    return { error: 'failed', message: err.message };
  }
}, 'GET');

app.run();
refreshCatalog();
