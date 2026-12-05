import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionService } from './session.service';
import { createLogger } from '../../common/services/logger.service';

/**
 * Restart delays after a session is first seen FAILED, then repeated at the last value forever.
 * The engine's own reconnect loop gives up within ~30s, so a WhatsApp-side outage of a few minutes
 * would otherwise leave the session dead until someone notices. Spaced out so a number that
 * WhatsApp is actively rejecting isn't hammered with logins.
 */
export const WATCHDOG_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000];

const DEFAULT_INTERVAL_MS = 30_000;
const MIN_INTERVAL_MS = 5_000;
const ALERT_TIMEOUT_MS = 10_000;

export const WATCHDOG_OPTIONS = Symbol('WATCHDOG_OPTIONS');

export type WatchdogAlertEvent = 'failed' | 'recovered' | 'needs_qr';

interface WatchState {
  firstFailedAt: number;
  attempts: number;
  nextAttemptAt: number;
  /** Set once a watchdog restart landed on a QR screen: the pairing is gone, retrying can't help. */
  parked: boolean;
}

export interface WatchdogOptions {
  enabled: boolean;
  intervalMs: number;
  alertUrl?: string;
  alertFormat: 'json' | 'text';
}

export function resolveWatchdogOptions(env: NodeJS.ProcessEnv = process.env): WatchdogOptions {
  const interval = Number.parseInt(env.SESSION_WATCHDOG_INTERVAL_MS ?? '', 10);
  return {
    enabled: env.SESSION_WATCHDOG_ENABLED !== 'false',
    intervalMs: Number.isFinite(interval) && interval >= MIN_INTERVAL_MS ? interval : DEFAULT_INTERVAL_MS,
    alertUrl: env.SESSION_WATCHDOG_ALERT_URL?.trim() || undefined,
    alertFormat: env.SESSION_WATCHDOG_ALERT_FORMAT === 'text' ? 'text' : 'json',
  };
}

export function backoffFor(attempts: number): number {
  return WATCHDOG_BACKOFF_MS[Math.min(attempts, WATCHDOG_BACKOFF_MS.length - 1)];
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/**
 * Auto-recovers sessions stuck in FAILED (engine reconnect attempts exhausted) by restarting them
 * with backoff, and optionally POSTs an alert when a session fails, recovers, or needs re-pairing.
 *
 * Only sessions that were paired at least once (have a phone) are touched: a session that failed
 * during its first QR pairing needs a human, not a restart loop. A user stop moves the session to
 * DISCONNECTED, which the watchdog never restarts.
 */
@Injectable()
export class SessionWatchdogService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('SessionWatchdog');
  private readonly options: WatchdogOptions;
  private readonly states = new Map<string, WatchState>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;

  constructor(
    private readonly sessionService: SessionService,
    @Optional() @Inject(WATCHDOG_OPTIONS) options?: WatchdogOptions,
  ) {
    this.options = options ?? resolveWatchdogOptions();
  }

  onApplicationBootstrap(): void {
    if (!this.options.enabled) {
      this.logger.log('Session watchdog disabled (SESSION_WATCHDOG_ENABLED=false)');
      return;
    }
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    this.timer.unref?.();
    this.logger.log(`Session watchdog running every ${Math.round(this.options.intervalMs / 1000)}s`, {
      action: 'watchdog_start',
      alerts: this.options.alertUrl ? this.options.alertFormat : 'off',
    });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now: number = Date.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const sessions = await this.sessionService.findAll();
      const present = new Set(sessions.map(s => s.id));
      for (const id of this.states.keys()) {
        if (!present.has(id)) this.states.delete(id);
      }
      for (const session of sessions) {
        await this.inspect(session, now);
      }
    } catch (error) {
      this.logger.error('Watchdog tick failed', error instanceof Error ? error.stack : String(error));
    } finally {
      this.ticking = false;
    }
  }

  private async inspect(session: Session, now: number): Promise<void> {
    let state = this.states.get(session.id);

    if (session.status === SessionStatus.FAILED) {
      if (!session.phone) return;
      if (!state) {
        state = { firstFailedAt: now, attempts: 0, nextAttemptAt: now + backoffFor(0), parked: false };
        this.states.set(session.id, state);
        this.logger.warn(`Session failed: ${session.name}; auto-restart scheduled`, {
          sessionId: session.id,
          reason: session.lastError,
          action: 'watchdog_detected',
        });
        await this.alert('failed', session, {
          reason: session.lastError ?? 'unknown',
          nextAttemptInMs: backoffFor(0),
        });
      }
      if (!state.parked && now >= state.nextAttemptAt) {
        await this.restart(session, state, now);
      }
      return;
    }

    if (!state) return;

    switch (session.status) {
      case SessionStatus.READY:
        this.states.delete(session.id);
        this.logger.log(`Session recovered: ${session.name}`, {
          sessionId: session.id,
          attempts: state.attempts,
          downtimeMs: now - state.firstFailedAt,
          action: 'watchdog_recovered',
        });
        await this.alert('recovered', session, { attempts: state.attempts, downtimeMs: now - state.firstFailedAt });
        break;
      case SessionStatus.QR_READY:
        if (!state.parked) {
          state.parked = true;
          this.logger.warn(`Session needs re-pairing: ${session.name}; watchdog stopped retrying`, {
            sessionId: session.id,
            action: 'watchdog_needs_qr',
          });
          await this.alert('needs_qr', session, {});
        }
        break;
      case SessionStatus.DISCONNECTED:
        // Stopped by a user (the watchdog's own stop is always followed by a start in the same call).
        this.states.delete(session.id);
        break;
      default:
        // INITIALIZING / AUTHENTICATING: a restart is in flight, check again next tick.
        break;
    }
  }

  private async restart(session: Session, state: WatchState, now: number): Promise<void> {
    state.attempts += 1;
    state.nextAttemptAt = now + backoffFor(state.attempts);
    this.logger.log(`Restarting failed session: ${session.name} (attempt ${state.attempts})`, {
      sessionId: session.id,
      attempt: state.attempts,
      action: 'watchdog_restart',
    });
    try {
      // A FAILED engine is still registered, so start() alone is rejected as "already started".
      await this.sessionService.stop(session.id);
      await this.sessionService.start(session.id);
    } catch (error) {
      this.logger.error(
        `Watchdog restart failed for session: ${session.name}`,
        error instanceof Error ? error.message : String(error),
        { sessionId: session.id, attempt: state.attempts, action: 'watchdog_restart_failed' },
      );
    }
  }

  private async alert(event: WatchdogAlertEvent, session: Session, details: Record<string, unknown>): Promise<void> {
    if (!this.options.alertUrl) return;

    const label = session.phone ? `"${session.name}" (+${session.phone})` : `"${session.name}"`;
    let text: string;
    if (event === 'failed') {
      text =
        `⚠️ Zaajil: session ${label} failed: ${String(details.reason)}. ` +
        `Auto-restart in ${formatDuration(Number(details.nextAttemptInMs))}.`;
    } else if (event === 'recovered') {
      text =
        `✅ Zaajil: session ${label} recovered after ${formatDuration(Number(details.downtimeMs))} ` +
        `(${String(details.attempts)} restart attempt(s)).`;
    } else {
      text = `🔑 Zaajil: session ${label} needs re-pairing. Open the dashboard and scan the QR code.`;
    }

    const json = this.options.alertFormat === 'json';
    const body = json
      ? JSON.stringify({
          // `text` is read by Slack / Google Chat, `content` by Discord.
          text,
          content: text,
          event: `session.watchdog.${event}`,
          session: { id: session.id, name: session.name, phone: session.phone },
          ...details,
          timestamp: new Date().toISOString(),
        })
      : text;

    try {
      const res = await fetch(this.options.alertUrl, {
        method: 'POST',
        headers: { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8' },
        body,
        signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(`Watchdog alert rejected with HTTP ${res.status}`, { action: 'watchdog_alert_failed' });
      }
    } catch (error) {
      this.logger.warn(`Watchdog alert could not be sent: ${error instanceof Error ? error.message : String(error)}`, {
        action: 'watchdog_alert_failed',
      });
    }
  }
}
