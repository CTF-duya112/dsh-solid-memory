// GLM 摘要压缩队列：把尚未被 GLM 压缩的 memories / observations 交给 GLM 生成语义摘要。
// 设计：
//   - 在后台串行分批调用（每批 batchSize 条合并为一个请求），不阻塞对话
//   - 失败进入冷却（retryDelayMs），下次触发再重试；单条失败不影响其他条
//   - 成功后写入 digest / digest_source='glm' / digest_model / digest_at
//   - 本地确定性摘要（digest_source='local'）始终兜底，队列清空后全部变为 'glm'

export class GlmCompressor {
  /**
   * @param {import('./store.js').SolidMemoryStore} store
   * @param {import('./glm.js').GlmClient} glm
   * @param {object} opts
   */
  constructor(store, glm, opts = {}) {
    this.store = store;
    this.glm = glm;
    this.cfg = glm?.cfg ?? {};
    this.digestChars = Number(opts.digestChars) || 180;
    this.batchSize = Math.max(1, Math.min(20, Number(this.cfg.batchSize) || 6));
    this.retryDelayMs = Math.max(5000, Number(opts.retryDelayMs) || 60000);
    this.debounceMs = Math.max(0, Number(opts.debounceMs) || 1200);
    this.maxBatchesPerRun = Math.max(1, Number(opts.maxBatchesPerRun) || 200);
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.timer = null;
    this.running = false;
    this.stopped = false;
    this.paused = false;
    this.cooldownUntil = 0;
    this.stats = { processed: 0, failed: 0, batches: 0, lastError: null, lastRunAt: 0 };
    this._wake = null;
  }

  /** 安排一次后台处理（去抖）。 */
  schedule(delayMs = this.debounceMs) {
    if (this.stopped || this.paused) return;
    if (this.running) return;
    if (this.timer) return;
    const now = Date.now();
    const wait = Math.max(delayMs, this.cooldownUntil - now, 0);
    this.timer = setTimeout(() => {
      this.timer = null;
      this._run().catch((error) => {
        this.stats.lastError = String(error?.message ?? error);
        this.log(`compress run failed: ${this.stats.lastError}`);
        this.schedule(this.retryDelayMs);
      });
    }, wait);
    try { this.timer.unref?.(); } catch { /* ignore */ }
  }

  start() {
    if (this.stopped || this.paused) return;
    this._kick().then((ok) => { if (ok) this.schedule(); });
  }

  /** 立即开始一轮压缩（忽略冷却与已排队的等待；设置页的“立即压缩”）。 */
  now() {
    if (this.stopped || this.paused) return false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.cooldownUntil = 0;
    this.schedule(0);
    return true;
  }

  /** 唤醒：若当前在冷却中且距离冷却结束还早，则等冷却；由 schedule 统一处理定时。 */
  async _kick() {
    if (this.stopped || this.running) return false;
    if (!(await this.glm.isConfigured())) return false;
    return true;
  }

  async _run() {
    if (this.stopped || this.running || this.paused) return;
    if (Date.now() < this.cooldownUntil) { this.schedule(this.cooldownUntil - Date.now()); return; }
    if (!(await this.glm.isConfigured())) return;
    this.running = true;
    this.stats.lastRunAt = Date.now();
    let didWork = false;
    try {
      for (let batch = 0; batch < this.maxBatchesPerRun; batch += 1) {
        if (this.stopped) break;
        const pending = this.store.listPendingCompression({ limit: this.batchSize });
        if (pending.length === 0) break;
        const payload = pending.map((it) => ({ id: `${it.kind === 'memory' ? 'M' : 'H'}${it.id}`, kind: it.kind, text: it.text }));
        // 稳健模式：批量失败/部分缺失时自动逐条回退，单条成功也算进展。
        let outcome;
        try {
          outcome = await this.glm.summarizeItems(payload, { maxChars: this.digestChars });
        } catch (error) {
          outcome = { digests: new Map(), errors: [String(error?.message ?? error)] };
        }
        for (const it of pending) {
          const ref = `${it.kind === 'memory' ? 'M' : 'H'}${it.id}`;
          const digest = outcome.digests.get(ref) ?? outcome.digests.get(it.id);
          if (typeof digest === 'string' && digest.trim()) {
            const clean = this.#clampDigest(digest, this.digestChars);
            this.store.updateDigest(it.kind, it.id, clean, { model: this.cfg.model || 'glm', source: 'glm' });
            this.stats.processed += 1;
            didWork = true;
          } else {
            this.stats.failed += 1;
          }
        }
        if (outcome.digests.size > 0) {
          this.stats.batches += 1;
          this.stats.lastError = outcome.errors.length ? outcome.errors[outcome.errors.length - 1] : null;
        } else {
          this.stats.lastError = outcome.errors[outcome.errors.length - 1] || 'GLM 压缩未返回可用摘要';
          this.cooldownUntil = Date.now() + this.retryDelayMs;
          this.log(`compress batch failed: ${this.stats.lastError}`);
          break;
        }
      }
    } finally {
      this.running = false;
    }
    // 还有待压缩条目且没有进入冷却 -> 继续安排下一轮。
    if (!this.stopped && didWork && Date.now() >= this.cooldownUntil) {
      const remain = this.store.listPendingCompression({ limit: 1 });
      if (remain.length > 0) this.schedule(200);
    }
  }

  #clampDigest(text, maxChars) {
    const s = String(text).replace(/\s+/g, ' ').trim();
    const limit = Math.max(40, Math.min(1000, Number(maxChars) || 180));
    if (s.length <= limit) return s;
    return `${s.slice(0, limit - 1)}…`;
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  status() {
    return {
      ...this.stats,
      running: this.running,
      cooldownMs: Math.max(0, this.cooldownUntil - Date.now()),
    };
  }
}
