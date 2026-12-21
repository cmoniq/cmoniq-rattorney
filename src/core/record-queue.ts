/**
 * The writers of one record run one after the other.
 *
 * The record of a session is written by every writer of that session: the path of a write
 * call, the validation, the answer, the state of a request. Two of those writers can run at
 * the same time - a session that writes several files in parallel fires several write calls
 * at once - and a plain read-modify-write loses the change of the writer that read the
 * record first. The record then holds fewer paths than the session wrote, and the commit of
 * those paths is refused by the gate as unapproved.
 *
 * The queue is the guard inside one process: the writer of a record waits for the writer
 * before it. The guard across processes is the revision of the document, which the store
 * checks when it writes.
 */
export class RecordQueue {
  /** The tail of the chain of every record that is being written. */
  private readonly chains = new Map<string, Promise<unknown>>()

  /**
   * Run `work` after the work that is already queued for the record.
   *
   * A writer that failed does not stop the writers behind it: their work is independent of
   * the failure, and the chain of the record continues.
   */
  async run<T>(recordId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(recordId)
    const result = previous ? previous.then(work, work) : work()
    const chain = result.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(recordId, chain)
    try {
      return await result
    } finally {
      // The chain of a record that nobody writes any more is dropped.
      if (this.chains.get(recordId) === chain) this.chains.delete(recordId)
    }
  }
}
