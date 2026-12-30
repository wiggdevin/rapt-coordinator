import { printKey, type PrintHandler, type PrintTask, type QueuePort } from "./port.js";

export class MemoryPrintQueue implements QueuePort {
  private readonly pending = new Map<string, { task: PrintTask; at: number }>();
  private readonly active = new Set<string>();
  private readonly closed = new Set<string>();

  enqueue(task: PrintTask) {
    return this.schedule(task, new Date());
  }

  async schedule(task: PrintTask, at: Date) {
    const key = printKey(task);
    if (!Number.isFinite(at.getTime())) throw new Error("Invalid schedule time");
    if (this.pending.has(key) || this.active.has(key) || this.closed.has(key)) return false;
    this.pending.set(key, { task: { ...task }, at: at.getTime() });
    return true;
  }

  async cancel(task: PrintTask) {
    const key = printKey(task);
    if (!this.pending.delete(key)) return false;
    if (task.type !== "print.reconcile") this.closed.add(key);
    return true;
  }

  async stats() {
    const now = Date.now();
    const oldest = Math.min(now, ...Array.from(this.pending.values(), j => j.at));
    return { pending: this.pending.size, active: this.active.size, retrying: 0, dead: 0,
      stuck: 0, oldestPendingSeconds: Math.floor((now - oldest) / 1000) };
  }

  /** One deterministic pass. Failed jobs remain pending for the next pass. */
  async runDue(handle: PrintHandler, now = Date.now()) {
    for (const [key, item] of [...this.pending]) {
      if (item.at > now || this.pending.get(key) !== item) continue;
      this.pending.delete(key);
      this.active.add(key);
      try {
        const next = await handle(item.task, key, new AbortController().signal);
        if (next && item.task.type !== "print.reconcile") throw new Error("Only polls can repeat");
        if (next) this.pending.set(key, { task: item.task, at: next.getTime() });
        else if (item.task.type !== "print.reconcile") this.closed.add(key);
      } catch (error) {
        this.pending.set(key, item);
        throw error;
      } finally {
        this.active.delete(key);
      }
    }
  }
}
