import type { Logger } from 'pino';

export type Closer = () => Promise<void>;

/**
 * Runs registered closers in reverse order on SIGTERM/SIGINT, bounded by a deadline so the
 * container exits before Docker's stop_grace_period escalates to SIGKILL.
 */
export class Lifecycle {
  private readonly closers: Closer[] = [];
  private stopping = false;

  constructor(
    private readonly log: Logger,
    private readonly deadlineMs = 25_000,
  ) {}

  onShutdown(closer: Closer): void {
    this.closers.push(closer);
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  async shutdown(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.log.info({ reason }, 'shutting down');
    const deadline = new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), this.deadlineMs).unref(),
    );
    const work = (async () => {
      for (const close of [...this.closers].reverse()) {
        try {
          await close();
        } catch (err) {
          this.log.error({ err }, 'closer failed');
        }
      }
      return 'done' as const;
    })();
    if ((await Promise.race([work, deadline])) === 'timeout') this.log.warn('shutdown deadline reached');
  }

  installSignalHandlers(exit: (code: number) => void = (code) => process.exit(code)): void {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => void this.shutdown(signal).then(() => exit(0)));
    }
  }
}
