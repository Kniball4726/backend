/**
 * Cola asíncrona por clave para serializar operaciones secuenciales
 * que comparten un mismo recurso (por ejemplo, numeración correlativa de comprobantes AFIP).
 */
export class KeyedAsyncQueue {
  private readonly queues = new Map<string, Promise<unknown>>();

  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tracked = run.finally(() => {
      if (this.queues.get(key) === tracked) {
        this.queues.delete(key);
      }
    });
    this.queues.set(key, tracked);
    return run;
  }
}
