#!/usr/bin/env node
// 离线运行 GLM 压缩：把记忆中尚未被 GLM 压缩的条目（memories + observations）批量送 GLM 生成语义摘要。
// 也可用于一次性补压缩存量历史（851 条）。
//
// 用法：
//   set ZHIPU_API_KEY=你的key            (或在设置→固化记忆里保存，或写入数据库同目录的 glm-api-key.txt)
//   node scripts/glm-compress.mjs [--db <path>] [--limit N] [--batch 6] [--model glm-4.7-flash] [--base-url <url>] [--dry-run]
//
// 说明：失败会保留本地摘要（digest_source='local'），下次可重跑；幂等。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SolidMemoryStore } from '../lib/store.js';
import { GlmClient, resolveGlmConfig } from '../lib/glm.js';
import { loadSettingsFile } from '../lib/settings.js';

function parseArgs(argv) {
  const opts = {
    db: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'solid-memory', 'solid-memory.db'),
    limit: 0,
    batch: 6,
    model: '',
    baseURL: '',
    apiKeyEnv: 'ZHIPU_API_KEY',
    settings: '',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db' && argv[i + 1]) opts.db = path.resolve(argv[++i]);
    else if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--batch' && argv[i + 1]) opts.batch = Math.max(1, Math.min(20, Number(argv[++i]) || 6));
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--base-url' && argv[i + 1]) opts.baseURL = argv[++i];
    else if (a === '--api-key-env' && argv[i + 1]) opts.apiKeyEnv = argv[++i];
    else if (a === '--settings' && argv[i + 1]) opts.settings = path.resolve(argv[++i]);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/glm-compress.mjs [--db <path>] [--limit N] [--batch 6] [--model glm-4.7-flash] [--base-url <url>] [--dry-run]');
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.db)) { console.error(`数据库不存在: ${opts.db}`); process.exit(1); }
  // 与插件设置页保持一致：默认读取 <数据库目录>/solid-memory.settings.json（可用 --settings 指定）。
  const settingsFile = opts.settings || path.join(path.dirname(opts.db), 'solid-memory.settings.json');
  const saved = loadSettingsFile(settingsFile);
  const cfg = resolveGlmConfig({
    model: opts.model || saved.model || undefined,
    baseURL: opts.baseURL || saved.baseURL || undefined,
    credentialRef: saved.credentialRef || undefined,
    apiKeyEnv: opts.apiKeyEnv,
    batchSize: opts.batch,
  });
  const digestChars = Number(saved.digestChars) > 0 ? Number(saved.digestChars) : 180;
  const store = new SolidMemoryStore(opts.db);
  const glm = new GlmClient(cfg, { keyFilePath: path.join(path.dirname(opts.db), 'glm-api-key.txt') });
  try {
    const pendingAll = store.listPendingCompression({ limit: 100000 });
    console.log(`待 GLM 压缩：${pendingAll.length} 条（memories ${pendingAll.filter((p) => p.kind === 'memory').length}，history ${pendingAll.filter((p) => p.kind === 'history').length}）`);
    if (opts.dryRun) { store.close(); return; }
    if (pendingAll.length === 0) { console.log('没有待压缩条目。'); store.close(); return; }
    if (!(await glm.isConfigured())) {
      console.error('未找到 GLM API Key：请设置环境变量 ZHIPU_API_KEY，或写入 ' + path.join(path.dirname(opts.db), 'glm-api-key.txt'));
      store.close();
      process.exitCode = 2;
      return;
    }
    console.log(`模型 ${cfg.model} @ ${cfg.baseURL}，每批 ${opts.batch} 条，摘要 ${digestChars} 字（设置文件：${settingsFile}）`);
    let processed = 0; let failed = 0; let batches = 0; let consecutiveFailures = 0;
    const target = opts.limit > 0 ? opts.limit : Infinity;
    while (processed + failed < target) {
      const take = Math.min(opts.batch, target - processed - failed);
      const pending = store.listPendingCompression({ limit: take });
      if (pending.length === 0) break;
      const payload = pending.map((it) => ({ id: `${it.kind === 'memory' ? 'M' : 'H'}${it.id}`, kind: it.kind, text: it.text }));
      // 稳健模式：批量失败/部分缺失时对未覆盖条目逐条 summarizeOne 回退。
      const outcome = await glm.summarizeItems(payload, { maxChars: digestChars });
      let ok = 0;
      for (const it of pending) {
        const ref = `${it.kind === 'memory' ? 'M' : 'H'}${it.id}`;
        const digest = outcome.digests.get(ref) ?? outcome.digests.get(it.id);
        if (typeof digest === 'string' && digest.trim()) {
          store.updateDigest(it.kind, it.id, digest.slice(0, Math.max(360, digestChars * 2)), { model: cfg.model, source: 'glm' });
          processed += 1;
          ok += 1;
        } else {
          failed += 1;
        }
      }
      if (ok > 0) batches += 1;
      if (outcome.errors.length) console.error(`批次警告（${ok}/${pending.length} 成功）：${outcome.errors.slice(-2).join('；')}`);
      if (batches % 5 === 0 || processed % 30 === 0) console.log(`进度：processed=${processed} failed=${failed} batches=${batches} remain=${store.listPendingCompression({ limit: 100000 }).length}`);
      if (ok === 0) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3) { console.error('连续 3 批没有产出，先停止（可用 --limit 1 单独排查）。'); break; }
        console.error(`本批无产出，冷却 10 秒后重试（连续失败 ${consecutiveFailures}/3）…`);
        await new Promise((r) => setTimeout(r, 10000));
      } else consecutiveFailures = 0;
    }
    const remain = store.listPendingCompression({ limit: 100000 }).length;
    if (remain > 0) console.log(`仍有 ${remain} 条未被 GLM 压缩（保持本地摘要，可重跑本脚本补齐）。`);
    console.log(JSON.stringify({ processed, failed, batches, remain, stats: store.stats() }, null, 2));
  } finally {
    store.close();
  }
}

main().catch((error) => { console.error('glm-compress 失败:', error); process.exit(1); });
