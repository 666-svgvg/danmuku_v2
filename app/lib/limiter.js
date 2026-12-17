// lib/limiter.js — 并发控制工具

// 信号量：限制同时进行的任务数
class Semaphore {
  constructor(max) {
    this.max = max;
    this.running = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.running < this.max) {
      this.running++;
      return;
    }
    await new Promise(resolve => this.queue.push(resolve));
    this.running++;
  }
  release() {
    this.running--;
    const next = this.queue.shift();
    if (next) next();
  }
  async run(fn) {
    await this.acquire();
    try { return await fn(); }
    finally { this.release(); }
  }
}

// 带并发限制的 map（保持顺序，限制同时进行数）
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      try { results[i] = await fn(items[i], i); }
      catch (e) { results[i] = { __error: e }; }
    }
  });
  await Promise.all(workers);
  return results;
}

// 随机延迟（打散启动）
function jitter(maxMs) {
  return new Promise(r => setTimeout(r, Math.floor(Math.random() * maxMs)));
}

module.exports = { Semaphore, mapLimit, jitter };