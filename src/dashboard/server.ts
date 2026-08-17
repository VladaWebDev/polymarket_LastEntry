/**
 * Dashboard HTTP + websocket server.
 *
 * Serves a static single-page UI and streams snapshots. Deliberately
 * dependency-light — `node:http` plus `ws`, no framework, no build step — so
 * the dashboard cannot break the bot's deploy.
 *
 * Endpoints
 *  - `GET  /`            the UI
 *  - `GET  /api/state`   full snapshot, for a cold start or a curl
 *  - `GET  /api/window?close=<epochMs>`  one window's decision trail
 *  - `GET  /api/health`  liveness
 *  - `POST /api/command` `{ action: 'kill' }`
 *  - `WS   /ws`          snapshot stream at `pushIntervalMs`
 *
 * **Safety.** Binds to `127.0.0.1` by default, and when `authToken` is set it
 * is required on every request including the websocket upgrade. This page can
 * stop a live trading bot; it must never be casually exposed.
 *
 * The server is an *observer*. If it cannot bind, the caller is expected to log
 * loudly and keep trading — killing a live position because a UI port is taken
 * would be a far worse outcome than running blind.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';
import type { DashboardState } from './state.js';

export interface DashboardConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  /** Snapshot broadcast interval, in ms. */
  readonly pushIntervalMs: number;
  /** Optional shared secret, required as `?token=` or `X-Dashboard-Token`. */
  readonly authToken?: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
// Works from both the `src` (tsx) and `dist` (compiled) layouts.
const PUBLIC_DIRS = [join(HERE, 'public'), join(HERE, '..', '..', 'src', 'dashboard', 'public')];

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export interface DashboardTrailSource {
  /** Decision trail for the window closing at `closeTime`, or null. */
  windowTrail(closeTime: number): unknown;
  /**
   * The shadow's fills in that window.
   *
   * Served with the trail rather than in the 4 Hz snapshot: it is only ever
   * wanted for the one window being inspected, and the shadow trades a
   * minority of them.
   */
  shadowFills?(closeTime: number): readonly unknown[];
  /** The shadow's own decision trail for that window. */
  shadowTrail?(closeTime: number): unknown;
  /**
   * A page of every resolved window, newest first.
   *
   * Served on demand rather than pushed: the snapshot goes out at 4 Hz and
   * carries only the most recent windows, while this can be thousands of rows
   * that change once every five minutes.
   */
  journalPage?(offset: number, limit: number): { rows: readonly unknown[]; total: number };
}

export interface DashboardCommands {
  /** Stop opening new positions. Existing ones still settle. */
  kill(reason: string): void;
}

export interface DashboardServerDeps {
  readonly config: DashboardConfig;
  readonly state: DashboardState;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly commands?: DashboardCommands;
  /**
   * Supplies per-window decision trails.
   *
   * Served on demand rather than pushed with every snapshot: a trail is a few
   * hundred events and only ever wanted for the one window being inspected, so
   * broadcasting all of them would multiply the wire payload for something
   * nobody is looking at.
   */
  readonly trails?: DashboardTrailSource;
}

interface SocketLike {
  send(data: string): void;
  close(): void;
  readyState: number;
  on(event: string, handler: (...args: unknown[]) => void): void;
}

export class DashboardServer {
  private server: Server | null = null;
  private wss: { close(): void } | null = null;
  private pushTimer: number | null = null;
  private readonly clients = new Set<SocketLike>();
  /** When the chart history was last broadcast; it only moves at 1 Hz. */
  private lastSeriesAt = 0;

  constructor(private readonly deps: DashboardServerDeps) {}

  private get log(): Logger {
    return this.deps.logger ?? nullLogger;
  }

  async start(): Promise<{ host: string; port: number }> {
    const { host, port } = this.deps.config;
    const server = createServer((req, res) => this.handle(req, res));
    this.server = server;

    // `ws` is imported lazily so the HTTP layer can be tested without it.
    const { WebSocketServer } = await import('ws');
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (socket: unknown, req: IncomingMessage) => {
      const client = socket as SocketLike;
      if (!this.authorised(req)) {
        client.close();
        return;
      }
      this.clients.add(client);
      // A joining client needs the whole history, whatever the broadcast
      // cadence is doing.
      client.send(JSON.stringify(this.deps.state.payload(this.deps.clock.now(), true)));
      client.on('close', () => this.clients.delete(client));
      client.on('error', () => this.clients.delete(client));
    });
    this.wss = wss as unknown as { close(): void };

    await new Promise<void>((resolve, reject) => {
      // Surface a bind failure as a rejected promise rather than an unhandled
      // 'error' event, so the caller decides whether it is fatal.
      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('error', onError);
        reject(
          err.code === 'EADDRINUSE'
            ? new Error(`port ${port} is already in use — is another instance running?`)
            : err,
        );
      };
      server.on('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });

    this.pushTimer = this.deps.clock.setInterval(() => this.broadcast(), this.deps.config.pushIntervalMs);
    return { host, port };
  }

  async stop(): Promise<void> {
    if (this.pushTimer !== null) this.deps.clock.clearTimer(this.pushTimer);
    this.pushTimer = null;
    for (const c of this.clients) {
      try {
        c.close();
      } catch {
        // A socket that is already gone is not an error worth reporting.
      }
    }
    this.clients.clear();
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.server = null;
  }

  private broadcast(): void {
    if (this.clients.size === 0) return;
    const now = this.deps.clock.now();
    const withSeries = now - this.lastSeriesAt >= 1_000;
    if (withSeries) this.lastSeriesAt = now;
    const message = JSON.stringify(this.deps.state.payload(now, withSeries));
    for (const client of this.clients) {
      try {
        if (client.readyState === 1) client.send(message);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private authorised(req: IncomingMessage): boolean {
    const token = this.deps.config.authToken;
    if (!token) return true;
    const url = new URL(req.url ?? '/', 'http://localhost');
    return url.searchParams.get('token') === token || req.headers['x-dashboard-token'] === token;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!this.authorised(req)) {
      return send(res, 401, MIME['.json'] as string, JSON.stringify({ error: 'unauthorised' }));
    }
    if (url.pathname === '/api/state') {
      return send(
        res,
        200,
        MIME['.json'] as string,
        JSON.stringify(this.deps.state.payload(this.deps.clock.now())),
      );
    }
    if (url.pathname === '/api/window') {
      // Check the raw parameter, not the coerced number: `Number(null)` and
      // `Number('')` are both 0, so a *missing* argument would otherwise look
      // like a valid request for the epoch and come back 404 instead of 400.
      const raw = url.searchParams.get('close');
      const close = Number(raw);
      if (raw === null || raw.trim() === '' || !Number.isFinite(close)) {
        return send(res, 400, MIME['.json'] as string, JSON.stringify({ error: 'close required' }));
      }
      const trail = this.deps.trails?.windowTrail(close) ?? null;
      if (trail === null) {
        return send(res, 404, MIME['.json'] as string, JSON.stringify({ error: 'no trail for that window' }));
      }
      // Merged into the trail payload so the popup keeps one fetch.
      const shadowFills = this.deps.trails?.shadowFills?.(close) ?? [];
      const shadowTrail = this.deps.trails?.shadowTrail?.(close) ?? null;
      return send(
        res,
        200,
        MIME['.json'] as string,
        JSON.stringify({ ...(trail as Record<string, unknown>), shadowFills, shadowTrail }),
      );
    }
    if (url.pathname === '/api/journal') {
      const page = this.deps.trails?.journalPage;
      if (!page) return send(res, 404, MIME['.json'] as string, JSON.stringify({ error: 'not available' }));
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '60');
      // Rejected rather than coerced: a NaN offset silently becomes page one,
      // which looks like the pager is stuck rather than like a bad request.
      if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(limit) || limit <= 0 || limit > 500) {
        return send(res, 400, MIME['.json'] as string, JSON.stringify({ error: 'bad offset or limit' }));
      }
      return send(res, 200, MIME['.json'] as string, JSON.stringify(page(offset, limit)));
    }
    if (url.pathname === '/api/health') {
      return send(res, 200, MIME['.json'] as string, JSON.stringify({ ok: true, ts: this.deps.clock.now() }));
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      return void this.handleCommand(req, res);
    }
    return this.serveStatic(url.pathname, res);
  }

  private async handleCommand(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    let action: string | undefined;
    try {
      action = (JSON.parse(body || '{}') as { action?: string }).action;
    } catch {
      return send(res, 400, MIME['.json'] as string, JSON.stringify({ error: 'bad json' }));
    }
    const commands = this.deps.commands;
    if (!commands) {
      return send(res, 503, MIME['.json'] as string, JSON.stringify({ error: 'no command handler' }));
    }
    if (action === 'kill') {
      commands.kill('dashboard button');
      this.log.warn('operator stopped new entries from the dashboard');
      return send(res, 200, MIME['.json'] as string, JSON.stringify({ ok: true }));
    }
    return send(res, 400, MIME['.json'] as string, JSON.stringify({ error: `unknown action ${String(action)}` }));
  }

  private serveStatic(pathname: string, res: ServerResponse): void {
    const rel = pathname === '/' ? 'index.html' : normalize(pathname).replace(/^([/\\])+/, '');
    // Path traversal guard: the resolved file must stay inside the public dir.
    if (rel.includes('..')) return send(res, 403, 'text/plain', 'forbidden');
    for (const dir of PUBLIC_DIRS) {
      const file = join(dir, rel);
      if (!file.startsWith(dir)) continue;
      if (!existsSync(file)) continue;
      const mime = MIME[extname(file)] ?? 'application/octet-stream';
      return send(res, 200, mime, readFileSync(file));
    }
    send(res, 404, 'text/plain', 'not found');
  }
}

function send(res: ServerResponse, status: number, contentType: string, body: string | Buffer): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
      // A command body is a few dozen bytes; anything larger is not one.
      if (data.length > 64_000) data = data.slice(0, 64_000);
    });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}
