// Serial async write queue ensuring SQLite mutations execute strictly in FIFO order.
// A failure in one task rejects only that task's promise without stalling subsequent tasks.

export class SerialWriteQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(() => task());
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  flush(): Promise<void> {
    return this.tail;
  }
}
