import { Client } from 'pg';
import { log } from './log';

const MAX_BACKOFF_MS = 30_000;

/** One dedicated connection running LISTEN jobs (LLD 5.1 step 1). Reconnects with backoff. */
export class JobsListener {
  private client: Client | null = null;
  private stopped = false;
  private backoffMs = 1000;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly databaseUrl: string,
    private readonly onWake: () => void,
  ) {}

  async start(): Promise<void> {
    if (this.stopped) return;
    const client = new Client({ connectionString: this.databaseUrl, application_name: 'bulk-worker-listen' });
    this.client = client;
    let failed = false;
    const fail = (err: Error) => {
      if (failed) return;
      failed = true;
      if (this.stopped) return;
      log('listener_error', { error: err.message, retry_in_ms: this.backoffMs });
      client.end().catch(() => undefined);
      this.retryTimer = setTimeout(() => void this.start(), this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    };
    client.on('error', fail);
    client.on('end', () => fail(new Error('connection ended')));
    client.on('notification', () => this.onWake());
    try {
      await client.connect();
      // A listening connection looks idle to the server; it must never be cut for that.
      await client.query('SET idle_session_timeout = 0');
      await client.query('LISTEN jobs');
      this.backoffMs = 1000;
      log('listener_ready');
      this.onWake(); // notifications sent while disconnected are lost
    } catch (err) {
      fail(err as Error);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    await this.client?.end().catch(() => undefined);
  }
}
