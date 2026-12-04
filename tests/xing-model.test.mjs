/**
 * Regression test for Xing4.1-Preview (`xing4.1-preview`) integration:
 *   - catalogue entry matches the official desktop client's runtime catalog
 *     (users/<account>/model-catalog.json, frontier/尝鲜 group:
 *     displayName "Xing4.1-Preview" ↔ modelID `xing4.1-preview`)
 *   - model-specific 1024K / 128K limits apply by default without breaking global overrides
 *   - v1 signing headers build cleanly for a `xing4.1-preview` inference payload
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'tg-xing-'));
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;

const DIR = join(import.meta.dirname, '..');
const { FALLBACK_MODELS, SIGN_PATH } = await import(pathToFileURL(join(DIR, 'lib/product.js')).href);
const cfg = await import(pathToFileURL(join(DIR, 'lib/model-config.js')).href);
const { buildInferHeaders } = await import(pathToFileURL(join(DIR, 'lib/sign.js')).href);

try {
  const xing = FALLBACK_MODELS.find((m) => m.id === 'xing4.1-preview');
  assert.ok(xing, 'xing4.1-preview must be listed in FALLBACK_MODELS');
  assert.equal(xing.name, 'Xing4.1-Preview');
  assert.equal(xing.contextWindow, 1_024_000);
  assert.equal(xing.maxTokens, 128_000);

  // Fresh install (no config.json): xing4.1-preview keeps its 1024K / 128K limits.
  const freshLimits = cfg.limitsFor('xing4.1-preview');
  assert.deepEqual(freshLimits, { contextWindow: 1_024_000, maxOutputTokens: 128_000 });

  // Explicit per-model override takes precedence.
  await cfg.writeConfig({ perModel: { 'xing4.1-preview': { contextWindow: 256_000, maxOutputTokens: 32_768 } } });
  assert.deepEqual(cfg.limitsFor('xing4.1-preview'), { contextWindow: 256_000, maxOutputTokens: 32_768 });

  // Original v1 signing + message path works with model: 'xing4.1-preview'.
  const body = JSON.stringify({
    model: 'xing4.1-preview',
    messages: [{ role: 'user', content: 'ping' }],
    stream: true,
  });
  const headers = buildInferHeaders({
    credential: {
      token: 'tenant:eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjIwMDAwMDAwMDB9.sigsegment1234567890',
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

  console.log('✓ xing4.1-preview catalogue, limits, and v1 signing tests passed');
} finally {
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
  rmSync(home, { recursive: true, force: true });
}
