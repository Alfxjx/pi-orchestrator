import * as path from "node:path";

interface QueuedTask {
  paths: string[];
  resolve: () => void;
}

function normalizeComparable(resolved: string): string {
  const normalized = resolved.endsWith(path.sep) && resolved.length > path.parse(resolved).root.length
    ? resolved.slice(0, -1)
    : resolved;
  return process.platform === "darwin" || process.platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

export function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const left of a) {
    for (const right of b) {
      if (left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep)) return true;
    }
  }
  return false;
}

export class PathLockManager {
  private held: string[][] = [];
  private queue: QueuedTask[] = [];

  async runWithLocks<T>(files: readonly string[] | undefined, cwd: string, fn: () => Promise<T>): Promise<T> {
    const keys = files && files.length
      ? files.map((file) => normalizeComparable(path.resolve(cwd, file)))
      : [normalizeComparable(path.resolve(cwd))];

    await new Promise<void>((resolve) => {
      this.queue.push({ paths: keys, resolve });
      this.pump();
    });

    try {
      return await fn();
    } finally {
      const index = this.held.indexOf(keys);
      if (index >= 0) this.held.splice(index, 1);
      this.pump();
    }
  }

  private pump(): void {
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i]!;
      if (this.held.some((heldPaths) => pathsOverlap(heldPaths, item.paths))) continue;
      this.queue.splice(i, 1);
      i -= 1;
      this.held.push(item.paths);
      item.resolve();
    }
  }
}

export function mapWithConcurrencyLimit<TIn, TOut>(
  items: readonly TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: TOut[] = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  return Promise.all(workers).then(() => results);
}
