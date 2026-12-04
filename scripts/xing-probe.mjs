#!/usr/bin/env node
/**
 * Manual single-shot probe for frontier models (Xing4.1-Preview et al.).
 *
 * WHY: DSH's picker cannot send to an unregistered model, and there is no
 * one-shot test command, so verifying a newly added modelID needs a manual
 * entry point. This script reuses the plugin's own request path —
 * lib/sign.js `buildInferHeaders` + `INFER_URL`, with a body constructed
 * exactly like `lib/adapter.js` `stream()` — against the credentials already
 * stored in ~/.dsh/.credentials.yaml.
 *
 * Safety by design:
 *   - ONE request, ONE prompt, no system message, no tools, NO auto-retry
 *     (ban-risk discipline: serial, human-paced, no probing);
 *   - never prints or writes credential values;
 *   - it consumes credits — run it only on purpose.
 *
 * Usage (from the repo root):  node scripts/xing-probe.mjs [modelID]
 *   default modelID = xing4.1-preview  (TeleAgent runtime model-catalog.json,
 *   frontier/尝鲜 group: displayName "Xing4.1-Preview" ↔ modelID xing4.1-preview)
 *
 * Verified 2026-12-04: HTTP 200, reply "OK", every SSE frame echoed
 * model:"xing4.1-preview", usage present (prompt 8 / completion 34 tokens).
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { buildInferHeaders, INFER_URL } from '../lib/sign.js';
import { REQUEST_TIMEOUT_MS, SIGN_PATH } from '../lib/product.js';

const PROMPT = '只回复 OK';
const MODEL = process.argv[2] ?? 'xing4.1-preview';

/** Extract a ref's value from ~/.dsh/.credentials.yaml (value is a quoted JSON string). */
function extractRefValue(yamlText, ref) {
  const m = yamlText.match(new RegExp(`^\\s{2}${ref}:\\s*'([\\s\\S]*?)'\\s*$`, 'm'));
  if (m) return m[1].replace(/''/g, "'"); // YAML '' escapes a single quote
  const m2 = yamlText.match(new RegExp(`^\\s{2}${ref}:\\s*([^'\\s][^\\n]*)$`, 'm'));
  return m2 ? m2[1].trim() : undefined;
}

/** Reads the local credential file only; never prints any value. */
async function loadCredential() {
  const yamlText = await readFile(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
  const raw = extractRefValue(yamlText, 'TELEAGENT_ACCESS_TOKEN');
  if (!raw) throw new Error('未在 .credentials.yaml 找到 TELEAGENT_ACCESS_TOKEN');
  const cred = typeof raw === 'string' && raw.startsWith('{') ? JSON.parse(raw) : { token: raw };
  if (!cred.token) throw new Error('凭据里没有 token 字段');
  // Same expiry rule as lib/credentials.js isExpired()
  const jwt = cred.token.includes(':') ? cred.token.split(':').slice(1).join(':') : cred.token;
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
  const expMs = typeof payload.exp === 'number' ? payload.exp * 1000 : cred.expires_at;
  if (expMs !== undefined && expMs <= Date.now()) {
    throw new Error(`token 已过期 (exp=${new Date(expMs).toISOString()})，请重新登录`);
  }
  return {
    credential: { token: cred.token, device_id: cred.device_id, install_id: cred.install_id },
    meta: { account_id: cred.account_id ?? payload.accountId, nickname: cred.nickname ?? payload.accountName },
  };
}

async function main() {
  const { credential, meta } = await loadCredential();
  console.log(`[probe] 账号 account_id=${meta.account_id} nickname=${meta.nickname}`);
  console.log(`[probe] 目标 modelID = ${MODEL}，提示词 = "${PROMPT}"（单次请求，不自动重试）`);

  // Body built exactly like lib/adapter.js stream(): model / messages / stream only.
  const body = { model: MODEL, messages: [{ role: 'user', content: PROMPT }], stream: true };
  const bodyStr = JSON.stringify(body); // serialized ONCE: signed and sent as the same bytes
  const headers = buildInferHeaders({ credential, body: bodyStr, method: 'POST', signPath: SIGN_PATH });
  console.log(`[probe] 端点 = ${INFER_URL}，请求体字节长度 = ${Buffer.byteLength(bodyStr)}`);

  const t0 = Date.now();
  let response;
  try {
    response = await fetch(INFER_URL, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    console.log(`[probe] 传输失败（不重试）：${error?.message ?? error}`);
    process.exitCode = 2;
    return;
  }

  console.log(`[probe] HTTP ${response.status} ${response.statusText}（耗时 ${Date.now() - t0}ms）`);
  const responseHeaders = Object.fromEntries(response.headers);

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    console.log(`[probe] 非 2xx，响应体（前 1000 字符）：\n${text.slice(0, 1000)}`);
    process.exitCode = 1;
    return;
  }

  // Consume the SSE raw, frame by frame, keeping every field (model / usage / …).
  let text = '';
  let usage = null;
  let serverModel = null;
  let finishReason = null;
  const decoder = new TextDecoder();
  let buf = '';
  outer: for await (const chunk of response.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') break outer;
      let ev;
      try { ev = JSON.parse(data); } catch { continue; }
      if (typeof ev.model === 'string') serverModel = ev.model;
      if (ev.usage) usage = ev.usage;
      if (ev.choices?.[0]?.finish_reason) finishReason = ev.choices[0].finish_reason;
      const delta = ev.choices?.[0]?.delta;
      text += typeof delta?.content === 'string' ? delta.content : '';
    }
  }

  console.log('\n[probe] ===== 汇总 =====');
  console.log(`    回答内容：${JSON.stringify(text)}`);
  console.log(`    服务端回显 model 字段：${serverModel ?? '(SSE 中无 model 字段)'}`);
  console.log(`    finish_reason：${finishReason ?? '(无)'}`);
  console.log(`    usage：${usage ? JSON.stringify(usage) : '(无)'}`);
  console.log(`    响应头 x-trace-id：${responseHeaders['x-trace-id'] ?? '(无)'}`);
}

main().catch((error) => {
  console.error(`[probe] 失败：${error?.message ?? error}`);
  process.exitCode = 2;
});
