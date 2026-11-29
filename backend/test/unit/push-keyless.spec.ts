import { loadConfig } from '../../src/config/config';
import { FcmPushSender } from '../../src/push/push-sender';

describe('push without a downloaded key (Google Cloud)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('PUSH_DRIVER=fcm with no key uses the project from GCP_PROJECT_ID', () => {
    delete process.env.FCM_SERVICE_ACCOUNT;
    delete process.env.FCM_PROJECT_ID;
    process.env.PUSH_DRIVER = 'fcm';
    process.env.GCP_PROJECT_ID = 'gp-test-1';
    const c = loadConfig();
    expect(c.push.driver).toBe('fcm');
    expect(c.push.fcm).toEqual({ projectId: 'gp-test-1' });
  });

  it('FCM_PROJECT_ID wins over GCP_PROJECT_ID', () => {
    delete process.env.FCM_SERVICE_ACCOUNT;
    process.env.PUSH_DRIVER = 'fcm';
    process.env.GCP_PROJECT_ID = 'gp-test-1';
    process.env.FCM_PROJECT_ID = 'firebase-other';
    expect(loadConfig().push.fcm).toEqual({ projectId: 'firebase-other' });
  });

  it('PUSH_DRIVER=fcm with no key and no project is refused', () => {
    delete process.env.FCM_SERVICE_ACCOUNT;
    delete process.env.FCM_PROJECT_ID;
    delete process.env.GCP_PROJECT_ID;
    process.env.PUSH_DRIVER = 'fcm';
    expect(() => loadConfig()).toThrow(/PUSH_DRIVER=fcm needs/);
  });

  it('an unknown PUSH_DRIVER is refused', () => {
    process.env.PUSH_DRIVER = 'apns';
    expect(() => loadConfig()).toThrow(/PUSH_DRIVER must be/);
  });

  it('signs in through the metadata server, caches the token, and sends to the project', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith('http://metadata.google.internal/')) {
        return new Response(JSON.stringify({ access_token: 'meta-token', expires_in: 3600 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const s = new FcmPushSender({ projectId: 'gp-test-1' }, fake);
    expect(await s.send('device-token', { title: 'Hi', body: 'There', data: { a: '1' } })).toBe('ok');
    expect(await s.send('device-token-2', { title: 'Hi', body: 'Again', data: {} })).toBe('ok');
    const meta = calls.filter((c) => c.url.startsWith('http://metadata.google.internal/'));
    expect(meta).toHaveLength(1);
    expect((meta[0].init?.headers as Record<string, string>)['Metadata-Flavor']).toBe('Google');
    const sends = calls.filter((c) => c.url.includes('fcm.googleapis.com'));
    expect(sends.map((c) => c.url)).toEqual([
      'https://fcm.googleapis.com/v1/projects/gp-test-1/messages:send',
      'https://fcm.googleapis.com/v1/projects/gp-test-1/messages:send',
    ]);
    expect((sends[0].init?.headers as Record<string, string>).authorization).toBe('Bearer meta-token');
    expect(calls.some((c) => c.url.includes('oauth2.googleapis.com'))).toBe(false);
  });

  it('a metadata failure is reported as a send error, not a crash', async () => {
    const fake = (async () => new Response('no', { status: 500 })) as typeof fetch;
    const s = new FcmPushSender({ projectId: 'gp-test-1' }, fake);
    expect(await s.send('device-token', { title: 'Hi', body: 'There', data: {} })).toBe('error');
  });
});
