/**
 * Regression test for the frontier (尝鲜) model group:
 *   - catalogue entries match the official desktop client's runtime catalog
 *     (<userData>/users/<account>/model-catalog.json, frontier/尝鲜 group):
 *       "Xing4.1-Preview" ↔ xing4.1-preview  (context 1024000 / output 128000 / input 896000)
 *       "Qwen4-Max"       ↔ qwen4-max       (context 200000 / output 65536; input not provided)
 *       "Kimi K3.1 Pro"   ↔ kimi-k3.1-pro-a (context 200000 / output 65536; input not provided)
 *   - per-model limits apply by default without breaking global overrides,
 *     and overrides are ISOLATED: touching one model never clobbers another
 *   - v1 signing headers build cleanly for each frontier model payload
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'tg-frontier-'));
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;

const DIR = join(import.meta.dirname, '..');
const { FALLBACK_MODELS, SIGN_PATH } = await import(pathToFileURL(join(DIR, 'lib/product.js')).href);
const cfg = await import(pathToFileURL(join(DIR, 'lib/model-config.js')).href);
const { buildInferHeaders } = await import(pathToFileURL(join(DIR, 'lib/sign.js')).href);

/** Catalog pairs as persisted by the official client (model-catalog.json, schema v5). */
const FRONTIER = Object.freeze([
  { name: 'Xing4.1-Preview', id: 'xing4.1-preview', contextWindow: 1_024_000, maxOutputTokens: 128_000 },
  { name: 'Qwen4-Max', id: 'qwen4-max', contextWindow: 200_000, maxOutputTokens: 65_536 },
  { name: 'Kimi K3.1 Pro', id: 'kimi-k3.1-pro-a', contextWindow: 200_000, maxOutputTokens: 65_536 },
]);

try {
  // ── display names resolve to exactly these modelIDs (picker shows the name, requests carry the id) ─
  for (const expected of FRONTIER) {
    const entry = FALLBACK_MODELS.find((m) => m.name === expected.name);
    assert.ok(entry, `${expected.name} must be listed in FALLBACK_MODELS`);
    assert.equal(entry.id, expected.id, `displayName "${expected.name}" must map to modelID ${expected.id}`);
    assert.equal(entry.contextWindow, expected.contextWindow);
    assert.equal(entry.maxTokens, expected.maxOutputTokens);
  }

  // ── fresh install (no config.json): each model keeps its own catalogue limits ─
  for (const expected of FRONTIER) {
    assert.deepEqual(
      cfg.limitsFor(expected.id),
      { contextWindow: expected.contextWindow, maxOutputTokens: expected.maxOutputTokens },
      `fresh-install limits for ${expected.id}`,
    );
  }

  // ── a global context-only override moves every window but must NOT flatten
  //    the per-model default OUTPUT caps (the core limit-isolation property) ─
  //    (config state persists across sections: the global 150K stays stored.)
  await cfg.writeConfig({ contextWindow: 150_000 });
  for (const expected of FRONTIER) {
    assert.deepEqual(
      cfg.limitsFor(expected.id),
      { contextWindow: 150_000, maxOutputTokens: expected.maxOutputTokens },
      `global window must not override ${expected.id}'s default output cap`,
    );
  }

  // ── a perModel override for ONE model must NOT touch the others: kimi/xing
  //    keep exactly the limits they had before the qwen write ───────────────
  await cfg.writeConfig({ perModel: { 'qwen4-max': { contextWindow: 128_000, maxOutputTokens: 32_768 } } });
  assert.deepEqual(cfg.limitsFor('qwen4-max'), { contextWindow: 128_000, maxOutputTokens: 32_768 });
  assert.deepEqual(cfg.limitsFor('kimi-k3.1-pro-a'), { contextWindow: 150_000, maxOutputTokens: 65_536 });
  assert.deepEqual(cfg.limitsFor('xing4.1-preview'), { contextWindow: 150_000, maxOutputTokens: 128_000 });

  // ── shallow copies and invalid globals must NOT clobber per-model defaults
  //    (shallow copy: global 150K still applies, cap preserved; invalid globals
  //    normalise back to defaults, so the catalog base wins) ──────────────────
  assert.deepEqual(
    cfg.limitsFor('kimi-k3.1-pro-a', { ...cfg.readConfig() }),
    { contextWindow: 150_000, maxOutputTokens: 65_536 },
  );
  assert.deepEqual(
    cfg.limitsFor('kimi-k3.1-pro-a', cfg.normalizeConfig({ contextWindow: 1, maxOutputTokens: 0 })),
    { contextWindow: 200_000, maxOutputTokens: 65_536 },
  );

  // ── an explicit per-model override takes precedence for EACH model ──────
  for (const expected of FRONTIER) {
    await cfg.writeConfig({ perModel: { [expected.id]: { contextWindow: 96_000, maxOutputTokens: 24_576 } } });
    assert.deepEqual(cfg.limitsFor(expected.id), { contextWindow: 96_000, maxOutputTokens: 24_576 });
  }

  // ── v1 signing + request body carry each frontier modelID exactly as the
  //    adapter writes it (options.model is passed through verbatim) ─────────
  for (const expected of FRONTIER) {
    const body = JSON.stringify({ model: expected.id, messages: [{ role: 'user', content: 'ping' }], stream: true });
    const headers = buildInferHeaders({
      credential: {
        token: 'tenant:eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.sigsegment1234567890',
        device_id: '0123456789ab',
        install_id: '11111111-2222-3333-4444-555555555555',
      },
      body,
      method: 'POST',
      signPath: SIGN_PATH,
    });
    assert.equal(headers['X-Superagent-Sign-Version'], 'v1');
    assert.match(headers['X-Superagent-Signature'], /^[0-9a-f]{64}$/);
    assert.ok(headers['X-Token']);
  }

  console.log('✓ frontier models (xing/qwen/kimi) catalogue, limit isolation, and v1 signing tests passed');
} finally {
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
  rmSync(home, { recursive: true, force: true });
}
