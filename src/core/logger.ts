/**
 * Structured logging.
 *
 * A logger is injected, never imported as a singleton, so tests can capture
 * output ({@link MemoryLogger}) and the dashboard can tee the live stream.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  readonly ts: number;
  readonly level: LogLevel;
  readonly scope: string;
  readonly msg: string;
  readonly data?: Record<string, unknown>;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
  /** Derive a logger that tags every record with a nested scope. */
  child(scope: string): Logger;
}

export type LogSink = (record: LogRecord) => void;

/** Logger that forwards records to one or more sinks above a minimum level. */
export class BaseLogger implements Logger {
  constructor(
    private readonly scope: string,
    private readonly minLevel: LogLevel,
    private readonly sinks: LogSink[],
    private readonly nowFn: () => number = Date.now,
  ) {}

  debug(msg: string, data?: Record<string, unknown>): void {
    this.emit('debug', msg, data);
  }
  info(msg: string, data?: Record<string, unknown>): void {
    this.emit('info', msg, data);
  }
  warn(msg: string, data?: Record<string, unknown>): void {
    this.emit('warn', msg, data);
  }
  error(msg: string, data?: Record<string, unknown>): void {
    this.emit('error', msg, data);
  }

  child(scope: string): Logger {
    return new BaseLogger(`${this.scope}:${scope}`, this.minLevel, this.sinks, this.nowFn);
  }

  /** Attach an extra sink (used to tee the log into the dashboard). */
  addSink(sink: LogSink): void {
    this.sinks.push(sink);
  }

  private emit(level: LogLevel, msg: string, data?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;
    const record: LogRecord = { ts: this.nowFn(), level, scope: this.scope, msg, ...(data ? { data } : {}) };
    for (const sink of this.sinks) sink(record);
  }
}

/** Human-readable single-line console sink. */
export const consoleSink: LogSink = (r) => {
  const time = new Date(r.ts).toISOString().slice(11, 23);
  const tail = r.data && Object.keys(r.data).length > 0 ? ` ${JSON.stringify(r.data)}` : '';
  const line = `${time} ${r.level.toUpperCase().padEnd(5)} [${r.scope}] ${r.msg}${tail}`;
  if (r.level === 'error') console.error(line);
  else if (r.level === 'warn') console.warn(line);
  else console.log(line);
};

/** JSONL sink, one record per line — what you want in production. */
export const jsonSink: LogSink = (r) => console.log(JSON.stringify(r));

/** Test double that keeps everything in memory. */
export class MemoryLogger extends BaseLogger {
  readonly records: LogRecord[] = [];

  constructor(scope = 'test', minLevel: LogLevel = 'debug') {
    const records: LogRecord[] = [];
    super(scope, minLevel, [(r) => records.push(r)]);
    this.records = records;
  }

  override child(scope: string): Logger {
    // Children share the parent's array so assertions can look at one place.
    const parent = this;
    return {
      debug: (m, d) => parent.debug(`${scope}: ${m}`, d),
      info: (m, d) => parent.info(`${scope}: ${m}`, d),
      warn: (m, d) => parent.warn(`${scope}: ${m}`, d),
      error: (m, d) => parent.error(`${scope}: ${m}`, d),
      child: (s) => parent.child(`${scope}:${s}`),
    };
  }
}

/** Convenience factory for the composition root. */
export function createLogger(opts: { level?: LogLevel; json?: boolean; scope?: string } = {}): BaseLogger {
  return new BaseLogger(opts.scope ?? 'bot', opts.level ?? 'info', [opts.json ? jsonSink : consoleSink]);
}

/** Logger that discards everything (default for library-style construction). */
export const nullLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => nullLogger,
};
