import { Test } from '@nestjs/testing';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionService } from './session.service';
import {
  SessionWatchdogService,
  WATCHDOG_BACKOFF_MS,
  WatchdogOptions,
  backoffFor,
  resolveWatchdogOptions,
} from './session-watchdog.service';

const T0 = 1_800_000_000_000;

interface SentRequest {
  headers: Record<string, string>;
  body: string;
}
type FetchMock = jest.Mock<Promise<{ ok: boolean; status: number }>, [string, SentRequest]>;

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    name: 'shop',
    status: SessionStatus.FAILED,
    phone: '963900000000',
    pushName: 'Shop',
    lastError: 'reconnect attempts exhausted (5)',
    ...overrides,
  } as Session;
}

describe('SessionWatchdogService', () => {
  let sessions: Session[];
  let sessionService: { findAll: jest.Mock; stop: jest.Mock; start: jest.Mock };
  let fetchMock: FetchMock;
  const sent = (i: number): Record<string, unknown> =>
    JSON.parse(fetchMock.mock.calls[i][1].body) as Record<string, unknown>;
  const originalFetch = global.fetch;

  const build = (opts: Partial<WatchdogOptions> = {}): SessionWatchdogService =>
    new SessionWatchdogService(sessionService as unknown as SessionService, {
      enabled: true,
      intervalMs: 30_000,
      alertFormat: 'json',
      ...opts,
    });

  beforeEach(() => {
    sessions = [makeSession()];
    sessionService = {
      findAll: jest.fn(() => Promise.resolve(sessions)),
      stop: jest.fn(() => Promise.resolve()),
      start: jest.fn(() => Promise.resolve()),
    };
    fetchMock = jest.fn<Promise<{ ok: boolean; status: number }>, [string, SentRequest]>(() =>
      Promise.resolve({ ok: true, status: 200 }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('waits for the first backoff before restarting a newly failed session', async () => {
    const wd = build();
    await wd.tick(T0);
    expect(sessionService.stop).not.toHaveBeenCalled();

    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0] - 1);
    expect(sessionService.stop).not.toHaveBeenCalled();

    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0]);
    expect(sessionService.stop).toHaveBeenCalledWith('s1');
    expect(sessionService.start).toHaveBeenCalledWith('s1');
    expect(sessionService.stop.mock.invocationCallOrder[0]).toBeLessThan(
      sessionService.start.mock.invocationCallOrder[0],
    );
  });

  it('backs off between repeated restarts and caps at the last delay', async () => {
    const wd = build();
    let now = T0;
    await wd.tick(now);
    now += WATCHDOG_BACKOFF_MS[0];
    await wd.tick(now);
    expect(sessionService.start).toHaveBeenCalledTimes(1);

    // Still failed: next attempt only after the second backoff step.
    await wd.tick(now + WATCHDOG_BACKOFF_MS[1] - 1);
    expect(sessionService.start).toHaveBeenCalledTimes(1);
    now += WATCHDOG_BACKOFF_MS[1];
    await wd.tick(now);
    expect(sessionService.start).toHaveBeenCalledTimes(2);

    expect(backoffFor(100)).toBe(WATCHDOG_BACKOFF_MS[WATCHDOG_BACKOFF_MS.length - 1]);
  });

  it('ignores failed sessions that were never paired', async () => {
    sessions = [makeSession({ phone: null })];
    const wd = build({ alertUrl: 'https://alerts.example/hook' });
    await wd.tick(T0);
    await wd.tick(T0 + 10 * 60_000);
    expect(sessionService.stop).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('alerts on failure and on recovery, with downtime and attempts', async () => {
    const wd = build({ alertUrl: 'https://alerts.example/hook' });
    await wd.tick(T0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const failed = sent(0);
    expect(failed.event).toBe('session.watchdog.failed');
    expect(failed.reason).toBe('reconnect attempts exhausted (5)');
    expect(String(failed.text)).toContain('"shop" (+963900000000) failed');
    expect(failed.content).toBe(failed.text);

    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0]);
    sessions = [makeSession({ status: SessionStatus.READY })];
    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0] + 30_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const recovered = sent(1);
    expect(recovered.event).toBe('session.watchdog.recovered');
    expect(recovered.attempts).toBe(1);
    expect(recovered.downtimeMs).toBe(WATCHDOG_BACKOFF_MS[0] + 30_000);

    // Recovered state is forgotten: a later failure alerts again.
    sessions = [makeSession()];
    await wd.tick(T0 + 3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stops retrying and alerts once when a restart lands on a QR screen', async () => {
    const wd = build({ alertUrl: 'https://alerts.example/hook' });
    await wd.tick(T0);
    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0]);

    sessions = [makeSession({ status: SessionStatus.QR_READY })];
    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0] + 30_000);
    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0] + 60_000);
    const events = fetchMock.mock.calls.map((_, i) => sent(i).event);
    expect(events).toEqual(['session.watchdog.failed', 'session.watchdog.needs_qr']);

    // The QR times out and the engine fails again: still parked, no more restarts.
    sessions = [makeSession()];
    await wd.tick(T0 + 24 * 3_600_000);
    expect(sessionService.start).toHaveBeenCalledTimes(1);
  });

  it('forgets a session the user stopped, and one that was deleted', async () => {
    const wd = build();
    await wd.tick(T0);
    sessions = [makeSession({ status: SessionStatus.DISCONNECTED })];
    await wd.tick(T0 + 1000);

    // Failing again starts a fresh backoff from the beginning.
    sessions = [makeSession()];
    await wd.tick(T0 + 2000);
    await wd.tick(T0 + 2000 + WATCHDOG_BACKOFF_MS[0] - 1);
    expect(sessionService.start).not.toHaveBeenCalled();

    sessions = [];
    await wd.tick(T0 + 3000);
    sessions = [makeSession()];
    await wd.tick(T0 + 3000 + WATCHDOG_BACKOFF_MS[0] - 1);
    expect(sessionService.start).not.toHaveBeenCalled();
  });

  it('keeps going after a restart throws, and schedules the next attempt', async () => {
    sessionService.start.mockRejectedValueOnce(new Error('boom'));
    const wd = build();
    await wd.tick(T0);
    await expect(wd.tick(T0 + WATCHDOG_BACKOFF_MS[0])).resolves.toBeUndefined();
    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0] + WATCHDOG_BACKOFF_MS[1]);
    expect(sessionService.start).toHaveBeenCalledTimes(2);
  });

  it('survives an alert endpoint that is down', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const wd = build({ alertUrl: 'https://alerts.example/hook' });
    await expect(wd.tick(T0)).resolves.toBeUndefined();
    await wd.tick(T0 + WATCHDOG_BACKOFF_MS[0]);
    expect(sessionService.start).toHaveBeenCalledTimes(1);
  });

  it('sends plain text when the alert format is text', async () => {
    const wd = build({ alertUrl: 'https://ntfy.example/topic', alertFormat: 'text' });
    await wd.tick(T0);
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers['Content-Type']).toMatch(/^text\/plain/);
    expect(init.body).toMatch(/^⚠️ Zaajil: session "shop"/);
  });

  it('does not overlap ticks', async () => {
    let release!: () => void;
    sessionService.findAll.mockImplementationOnce(
      () => new Promise<Session[]>(resolve => (release = () => resolve(sessions))),
    );
    const wd = build();
    const first = wd.tick(T0);
    await wd.tick(T0);
    expect(sessionService.findAll).toHaveBeenCalledTimes(1);
    release();
    await first;
  });
});

describe('resolveWatchdogOptions', () => {
  it('defaults to enabled, 30s, no alerts, json', () => {
    expect(resolveWatchdogOptions({})).toEqual({
      enabled: true,
      intervalMs: 30_000,
      alertUrl: undefined,
      alertFormat: 'json',
    });
  });

  it('reads overrides and rejects a too-small or junk interval', () => {
    expect(
      resolveWatchdogOptions({
        SESSION_WATCHDOG_ENABLED: 'false',
        SESSION_WATCHDOG_INTERVAL_MS: '60000',
        SESSION_WATCHDOG_ALERT_URL: ' https://hooks.example/x ',
        SESSION_WATCHDOG_ALERT_FORMAT: 'text',
      }),
    ).toEqual({ enabled: false, intervalMs: 60_000, alertUrl: 'https://hooks.example/x', alertFormat: 'text' });
    expect(resolveWatchdogOptions({ SESSION_WATCHDOG_INTERVAL_MS: '10' }).intervalMs).toBe(30_000);
    expect(resolveWatchdogOptions({ SESSION_WATCHDOG_INTERVAL_MS: 'abc' }).intervalMs).toBe(30_000);
  });
});

describe('SessionWatchdogService DI', () => {
  it('is constructed by Nest without the optional options token', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [SessionWatchdogService, { provide: SessionService, useValue: { findAll: jest.fn() } }],
    }).compile();
    expect(moduleRef.get(SessionWatchdogService)).toBeInstanceOf(SessionWatchdogService);
  });
});
