// Unit test for the manifest-aware beta skill gate in mcp-server.mjs:
// - the strict per-skill check (SKILL.md + every reference the served manifest
//   declares, counted from successful egl_read_knowledge reads only),
// - the fail-open one-bit fallback when the served package has no manifest,
// - the gate-blocks.jsonl friction log (strict + fail-open modes),
// - the compact status carrying loadedKnowledge as its first key.
// It spawns the real server twice against one fake panel: once with the beta
// knowledge package (strict) and once with a temp dir holding a lone dummy
// SKILL.md (fail-open). No model involved.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const PANEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BETA_KNOWLEDGE = path.join(PANEL, 'beta-agent');

// The beta manifest's declarations, in manifest order — the gate compares the
// loaded set against exactly these, so the test drives the same files.
const REF_EDITING = [
  'skills/reference-editing/SKILL.md',
  'references/reference-editing/reference-mapping.md',
  'references/reference-editing/vision-refs-and-recreate.md',
  'references/reference-editing/local-edit-and-seam-control.md',
  'references/research/local/qwen-image-2.1-features.md',
  'references/research/local/qwen-seamless-local-edit.md',
];
const DESIGN_PIPELINE = ['skills/design-pipeline/SKILL.md', 'templates/design-job.yaml'];
const PHOTOCRAFT = [
  'skills/photocraft-production/SKILL.md',
  'references/photocraft/command-catalog.md',
  'references/photocraft/document-type-shapes.md',
  'references/photocraft/layers-masks-adjustments.md',
  'references/photocraft/filters-transform-export.md',
];

const posts = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    const send = (code, payload) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST') posts.push({ path: url.pathname, body });
    if (req.method === 'POST' && url.pathname === '/api/jobs') {
      return send(200, { job: { id: 'job_test', status: 'running' } });
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs/job_test') {
      return send(200, { job: { id: 'job_test', status: 'done', outPath: 'C:/a/out.png' } });
    }
    if (req.method === 'POST' && url.pathname === '/api/photocraft/edit-active') {
      return send(200, { ok: true, mode: 'region' });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(200, {
        engine: { ready: true, editReady: true, workflows: {}, models: {} },
        settings: { workflow: 'quality', width: 1024, height: 1024, transparent: false },
        photocraft: { running: false, version: '1', document: null },
      });
    }
    return send(404, { error: `No route for ${req.method} ${url.pathname}` });
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

function connect(extraEnv) {
  const child = spawn(process.execPath, ['mcp-server.mjs'], {
    cwd: PANEL,
    env: {
      ...process.env,
      EGGLAB_URL: `http://127.0.0.1:${port}`,
      EGGLAB_TOKEN: 'test',
      EGGLAB_TOOLSET: 'agent-beta',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  lines.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  let id = 0;
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const callId = ++id;
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new Error(`MCP ${method} timed out`));
      }, 20000);
      pending.set(callId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: callId, method, params }) + '\n');
    });
  }
  async function call(name, args) {
    const msg = await request('tools/call', { name, arguments: args });
    const text = msg.result?.content?.[0]?.text || msg.error?.message || '';
    return { isError: Boolean(msg.result?.isError || msg.error), text };
  }
  const readAll = async (paths) => {
    for (const p of paths) await call('read_knowledge', { path: p });
  };
  return { child, request, call, readAll, stderrText: () => stderr };
}

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

const INIT = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'beta-gate-test', version: '1' },
};
const EDIT_PROMPT = 'Remove the sky. Keep everything else unchanged.';
const ACTIVE_PROMPT = 'Brighten the sky. Keep everything else unchanged.';

// Fail-open root: a package with one dummy SKILL.md and no manifest.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egglab-gate-failopen-'));
fs.mkdirSync(path.join(tmpDir, 'skills', 'reference-editing'), { recursive: true });
fs.writeFileSync(
  path.join(tmpDir, 'skills', 'reference-editing', 'SKILL.md'),
  '# Reference editing (fail-open dummy)\n',
);

const strict = connect({ EGGLAB_KNOWLEDGE_ROOT: BETA_KNOWLEDGE });
const legacy = connect({ EGGLAB_KNOWLEDGE_ROOT: tmpDir });

try {
  await strict.request('initialize', INIT);
  await legacy.request('initialize', INIT);

  // The fake path has no pixels; inspect still sets the inspected bit before
  // the dispatch fails, exactly as a real inspect would. Gate #1 fires ahead of
  // gate #2, so the cold probes below still see the skill message first.
  await strict.call('inspect', { path: 'C:/a/source.png' });

  // ---- strict gate: cold calls are blocked, per tool, with the file list ----
  const coldEdit = await strict.call('edit', { prompt: EDIT_PROMPT });
  check(
    'cold egl_edit is blocked by the skill gate',
    coldEdit.isError &&
      coldEdit.text.includes('is not fully loaded (missing 6 of 6 files)') &&
      coldEdit.text.includes(REF_EDITING.join(', ')),
    coldEdit.text.slice(0, 140),
  );
  check(
    'the gate names the recreate-this-image protocol',
    coldEdit.text.includes('references/reference-editing/vision-refs-and-recreate.md') &&
      coldEdit.text.includes('recreate-this-image protocol'),
  );

  const coldGen = await strict.call('generate', { prompt: 'A copper ibis at dusk.' });
  check(
    'cold egl_generate is blocked by design-pipeline',
    coldGen.isError &&
      coldGen.text.includes('skill "design-pipeline" is not fully loaded (missing 2 of 2 files)') &&
      coldGen.text.includes(DESIGN_PIPELINE.join(', ')),
    coldGen.text.slice(0, 120),
  );

  const coldActive = await strict.call('photocraft_edit_active', { prompt: ACTIVE_PROMPT, region: [0, 0, 10, 10] });
  check(
    'cold egl_photocraft_edit_active is blocked by photocraft-production',
    coldActive.isError &&
      coldActive.text.includes('missing 5 of 5 files') &&
      coldActive.text.includes(PHOTOCRAFT.join(', ')),
    coldActive.text.slice(0, 120),
  );
  check('blocked calls never reach the panel', posts.length === 0, `posts: ${posts.length}`);

  // ---- strict gate: partial load, cross-skill files, a failed read ----
  await strict.readAll([REF_EDITING[0], REF_EDITING[1], REF_EDITING[3]]);
  const partial = await strict.call('edit', { prompt: EDIT_PROMPT });
  check(
    'a partial load blocks with only the missing files named',
    partial.isError &&
      partial.text.includes('missing 3 of 6 files') &&
      partial.text.includes('references/reference-editing/vision-refs-and-recreate.md') &&
      partial.text.includes('references/research/local/qwen-seamless-local-edit.md') &&
      !partial.text.includes('reference-mapping.md'),
    partial.text.slice(0, 140),
  );

  await strict.readAll(DESIGN_PIPELINE);
  const cross = await strict.call('edit', { prompt: EDIT_PROMPT });
  check(
    "another skill's loaded files never unlock egl_edit",
    cross.isError && cross.text.includes('missing 3 of 6 files'),
    cross.text.slice(0, 100),
  );

  const badRead = await strict.call('read_knowledge', { path: 'skills/reference-editing/NOT-A-FILE.md' });
  const cross2 = await strict.call('edit', { prompt: EDIT_PROMPT });
  check(
    'a failed read never counts toward the gate',
    badRead.text.includes('not_found') && cross2.isError && cross2.text.includes('missing 3 of 6 files'),
    cross2.text.slice(0, 100),
  );

  // ---- strict gate: full loads unlock the production tools ----
  await strict.readAll([REF_EDITING[2], REF_EDITING[4], REF_EDITING[5]]);
  const beforeEdit = posts.length;
  const edit = await strict.call('edit', {
    prompt: 'Replace the sky with warm dusk light. Keep everything else unchanged.',
    images: ['C:/a/donor.png'],
  });
  const jobPost = posts.slice(beforeEdit).find((p) => p.path === '/api/jobs');
  check('a fully loaded skill unlocks egl_edit', !edit.isError && Boolean(jobPost), edit.text.slice(0, 100));

  const beforeGen = posts.length;
  const gen = await strict.call('generate', { prompt: 'A copper ibis perched on a weathered rail at dusk.', workflow: 'quality' });
  const genPost = posts.slice(beforeGen).find((p) => p.path === '/api/jobs');
  check('design-pipeline loaded unlocks egl_generate', !gen.isError && Boolean(genPost), gen.text.slice(0, 100));

  await strict.readAll(PHOTOCRAFT);
  const beforeActive = posts.length;
  const active = await strict.call('photocraft_edit_active', { prompt: ACTIVE_PROMPT, region: [0, 0, 10, 10] });
  const activePost = posts.slice(beforeActive).find((p) => p.path === '/api/photocraft/edit-active');
  check('photocraft-production loaded unlocks the canvas edit', !active.isError && Boolean(activePost), active.text.slice(0, 100));

  // ---- S5: the compact status leads with the loaded set ----
  const status = await strict.call('status', {});
  check(
    'compact status leads with loadedKnowledge',
    status.text.indexOf('loadedKnowledge') > -1 &&
      status.text.indexOf('loadedKnowledge') < 30 &&
      status.text.includes('skills/design-pipeline/SKILL.md'),
    status.text.slice(0, 60),
  );

  // ---- S3: strict gate blocks are measured ----
  const readLog = (file) => {
    try {
      return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const betaLog = readLog(path.join(BETA_KNOWLEDGE, 'logs', 'gate-blocks.jsonl'));
  check(
    'strict gate blocks are logged with the missing set',
    betaLog.some(
      (e) =>
        e.tool === 'edit' &&
        e.skill === 'reference-editing' &&
        Array.isArray(e.missing) &&
        e.missing.length === 6 &&
        typeof e.ts === 'string',
    ),
    `${betaLog.length} entries`,
  );

  // ---- fail-open spawn: no manifest -> warn + the legacy one-bit gate ----
  const legacyCold = await legacy.call('edit', { prompt: EDIT_PROMPT });
  check(
    'fail-open: the legacy one-bit gate survives verbatim',
    legacyCold.isError &&
      legacyCold.text.includes('Load the routed skill first: call egl_read_knowledge (ROUTER.md step 0)') &&
      legacyCold.text.includes('skills/reference-editing/SKILL.md for edits, skills/design-pipeline/SKILL.md for designs,') &&
      legacyCold.text.includes('Production stays locked until the skill body is read.'),
    legacyCold.text.slice(0, 120),
  );

  const dummy = await legacy.call('read_knowledge', { path: 'skills/reference-editing/SKILL.md' });
  check('fail-open: the dummy skill serves from the temp root', dummy.text.includes('fail-open dummy'), dummy.text.slice(0, 60));

  await legacy.call('inspect', { path: 'C:/a/source.png' });
  const beforeLegacy = posts.length;
  const legacyActive = await legacy.call('photocraft_edit_active', { prompt: ACTIVE_PROMPT, region: [0, 0, 10, 10] });
  const legacyPost = posts.slice(beforeLegacy).find((p) => p.path === '/api/photocraft/edit-active');
  check('fail-open: one read unlocks production (one bit)', !legacyActive.isError && Boolean(legacyPost), legacyActive.text.slice(0, 100));

  check(
    'fail-open: startup warns about the missing manifest',
    /falls back to the one-bit knowledgeLoaded check/.test(legacy.stderrText()),
  );
  const tmpLog = readLog(path.join(tmpDir, 'logs', 'gate-blocks.jsonl'));
  check('fail-open: the log records missing: null', tmpLog.some((e) => e.tool === 'edit' && e.missing === null));
} catch (err) {
  console.log(`FAIL  harness error — ${err.message}`);
  failures++;
} finally {
  strict.child.kill();
  legacy.child.kill();
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${failures ? 'FAILED' : 'OK'} — ${failures} failure(s)`);
process.exit(failures ? 1 : 0);