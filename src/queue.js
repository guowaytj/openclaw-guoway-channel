/**
 * 会话级串行 + 全局并发上限的任务队列。
 *
 * 同一访客会话的多条消息必须按顺序处理，否则 Agent 回复会乱序；
 * 不同会话之间并行，但整体并发受控，避免模型/工具调用被瞬时打满。
 */
export class KeyedQueue {
  constructor({ concurrency = 8 } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.active = 0;
    this.pending = [];
    this.chains = new Map();
  }

  /**
   * @param {string} key 会话 ID
   * @param {() => Promise<any>} task
   */
  run(key, task) {
    const prev = this.chains.get(key) || Promise.resolve();
    const current = prev
      .catch(() => {})
      .then(() => this.schedule(task));

    this.chains.set(key, current);
    // 链尾清理：避免 Map 随会话数无限增长
    current
      .catch(() => {})
      .then(() => {
        if (this.chains.get(key) === current) this.chains.delete(key);
      });

    return current;
  }

  schedule(task) {
    return new Promise((resolve, reject) => {
      const execute = () => {
        this.active += 1;
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1;
            this.pump();
          });
      };
      if (this.active < this.concurrency) execute();
      else this.pending.push({ execute, cancel: reject });
    });
  }

  pump() {
    while (this.active < this.concurrency && this.pending.length > 0) {
      this.pending.shift().execute();
    }
  }

  /** 丢弃所有尚未开始的任务；正在执行的任务不受影响。 */
  clear(reason = new Error('queue cleared')) {
    const pending = this.pending;
    this.pending = [];
    for (const entry of pending) entry.cancel(reason);
  }

  get status() {
    return { active: this.active, queued: this.pending.length, sessions: this.chains.size };
  }
}
