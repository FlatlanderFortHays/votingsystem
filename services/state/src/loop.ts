// A background loop: one run at a time, a fixed pause between runs, a run never throws, and stop()
// waits for the run in flight.
import type { ExtensionLog } from '@vs/server-core';

export class BackgroundLoop {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private started = false;
  private stopped = false;

  constructor(
    private readonly options: {
      name: string;
      enabled: boolean;
      intervalMs: number;
      run: () => Promise<void>;
      log: ExtensionLog;
    },
  ) {}

  start(): void {
    if (!this.options.enabled || this.started || this.stopped) return;
    this.started = true;
    this.schedule();
  }

  /** One pass now; if a pass is in flight it runs right after it. Never throws. */
  runOnce(): Promise<void> {
    const previous = this.running ?? Promise.resolve();
    const next = previous.then(() => this.safeRun());
    this.running = next;
    void next.finally(() => {
      if (this.running === next) this.running = null;
    });
    return next;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce().finally(() => this.schedule());
    }, this.options.intervalMs);
    this.timer.unref();
  }

  private async safeRun(): Promise<void> {
    try {
      await this.options.run();
    } catch (error) {
      this.options.log('error', `${this.options.name}: run failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
