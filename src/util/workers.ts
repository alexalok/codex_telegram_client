export class KeyedWorkers {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string | number, work: () => Promise<T>): Promise<T> {
    const k = String(key);
    const result = (this.tails.get(k) ?? Promise.resolve())
      .catch(() => {})
      .then(work);
    this.tails.set(k, result);
    void result
      .finally(() => {
        if (this.tails.get(k) === result) this.tails.delete(k);
      })
      .catch(() => {});
    return result;
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.tails.values()]);
  }
}
