// Only deterministic syntax results are retained. Project-dependent requests
// share in-flight work only, since compiler state can change outside the editor.
export class CodeRequests {
  private running = 0;
  private queue: Array<() => void> = [];
  private pending = new Map<string, { job: Promise<unknown>; consumers: Array<() => boolean> }>();
  private cache = new Map<string, { value: unknown; cost: number }>();
  private cost = 0;
  private generation = 0;

  constructor(private limit = 4, private budget = 2 * 1024 * 1024) {}

  clear() {
    this.generation++;
    this.pending.clear();
    this.cache.clear();
    this.cost = 0;
    // Resolve queued jobs through their stale-generation path without invoking IPC.
    for (const start of this.queue.splice(0)) start();
  }

  run<T>(
    key: string,
    task: () => Promise<T>,
    size?: (value: T) => number,
    current: () => boolean = () => true
  ): Promise<T> {
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached.value as T);
    }
    const existing = this.pending.get(key);
    if (existing) {
      existing.consumers.push(current);
      return existing.job as Promise<T>;
    }
    const consumers = [current];
    const generation = this.generation;
    const stale = () => new DOMException("Code context changed", "AbortError");
    const job = new Promise<T>((resolve, reject) => {
      const start = () => {
        // A queued request can outlive its node. Another block with identical
        // content can still need the result after the first one was destroyed.
        if (this.generation !== generation || !consumers.some(isCurrent => isCurrent())) {
          return reject(stale());
        }
        this.running++;
        void (async () => {
          try {
            const value = await task();
            if (this.generation !== generation) throw stale();
            if (size) {
              const cost = key.length * 2 + size(value) + 128;
              if (cost <= this.budget) {
                for (const [oldKey, old] of this.cache) {
                  if (this.cost + cost <= this.budget && this.cache.size < 128) break;
                  this.cost -= old.cost;
                  this.cache.delete(oldKey);
                }
                this.cache.set(key, { value, cost });
                this.cost += cost;
              }
            }
            resolve(value);
          } catch (err) {
            reject(err);
          } finally {
            this.running--;
            while (this.running < this.limit && this.queue.length) this.queue.shift()!();
          }
        })();
      };
      if (this.running < this.limit) start();
      else this.queue.push(start);
    }).finally(() => {
      if (this.pending.get(key)?.job === job) this.pending.delete(key);
    });
    this.pending.set(key, { job, consumers });
    return job;
  }
}

export const syntaxRequests = new CodeRequests();
export const projectRequests = new CodeRequests();
