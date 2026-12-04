import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface PluginEventEnvelope {
  schemaVersion: '1.0';
  eventId: number;
  sequence: number;
  type: string;
  workspaceId: string;
  runId: string;
  traceId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export class SqliteEventTailer {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastEventId = 0;
  private initializedCursor = false;
  private readonly listeners = new Set<(event: PluginEventEnvelope) => void>();

  constructor(
    workspaceRoot: string,
    private readonly pollIntervalMs = 400,
  ) {
    this.dbPath = path.join(workspaceRoot, '.mlops', 'state.sqlite');
  }

  subscribe(listener: (event: PluginEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private ensureDb(): DatabaseSync | null {
    if (this.db) return this.db;
    if (!existsSync(this.dbPath)) return null;
    try {
      const db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout=5000;');
      this.db = db;
      return db;
    } catch {
      return null;
    }
  }

  private poll(): void {
    const db = this.ensureDb();
    if (!db) return;

    try {
      if (!this.initializedCursor) {
        const row = db
          .prepare('SELECT COALESCE(MAX(event_id), 0) AS max_id FROM events')
          .get() as { max_id?: number } | undefined;
        this.lastEventId = Number(row?.max_id ?? 0);
        this.initializedCursor = true;
        return;
      }

      const rows = db
        .prepare(
          'SELECT event_id, workspace_id, run_id, trace_id, type, timestamp, data_json FROM events WHERE event_id > ? ORDER BY event_id ASC LIMIT 200',
        )
        .all(this.lastEventId) as Array<Record<string, unknown>>;

      for (const row of rows) {
        const eventId = Number(row.event_id);
        this.lastEventId = eventId;
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(String(row.data_json ?? '{}')) as Record<string, unknown>;
        } catch {
          data = {};
        }
        const envelope: PluginEventEnvelope = {
          schemaVersion: '1.0',
          eventId,
          sequence: eventId,
          type: String(row.type),
          workspaceId: String(row.workspace_id),
          runId: String(row.run_id),
          traceId: String(row.trace_id),
          timestamp: String(row.timestamp),
          data,
        };
        for (const listener of this.listeners) {
          listener(envelope);
        }
      }
    } catch {
      // Transient SQLITE_BUSY or schema not yet migrated; retry on next tick.
    }
  }
}
