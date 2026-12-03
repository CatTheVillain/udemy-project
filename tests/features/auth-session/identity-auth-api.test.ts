import { describe, expect, it, vi } from 'vitest';

import { createIdentityAuthApi } from '../../../src/features/auth-session/identity-auth-api';

type FetchArguments = Parameters<typeof fetch>;
type FetchResult = ReturnType<typeof fetch>;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolver, rejecter) => {
    resolve = resolver;
    reject = rejecter;
  });
  return { promise, resolve, reject };
}

function jsonResponse(value: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(value), { status, headers });
}

function requestHeaders(call: readonly unknown[]): Headers {
  return new Headers((call[1] as RequestInit | undefined)?.headers);
}

describe('BFI-002 identity auth transport', () => {
  it('bootstraps and rotates a feature-local CSRF value using only the published GET route', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'first' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'second' } }));
    const api = createIdentityAuthApi({ baseUrl: 'https://api.example.test/', fetch: fetchMock });

    await expect(api.csrf()).resolves.toBe('first');
    await expect(api.csrf()).resolves.toBe('second');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toBe('https://api.example.test/api/v1/auth/csrf');
      expect(call[1]).toMatchObject({ method: 'GET', credentials: 'include', body: undefined });
      expect(requestHeaders(call).get('Authorization')).toBe(null);
      expect(requestHeaders(call).get('X-CSRF-Token')).toBe(null);
      expect(requestHeaders(call).get('Cookie')).toBe(null);
    }
  });

  it('sends only the current CSRF header and email/password body to register and login', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf-register' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { registered: true } }, 201))
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf-login' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { authenticated: true } }));
    const api = createIdentityAuthApi({ baseUrl: 'https://api.example.test', fetch: fetchMock });

    const registrationToken = await api.csrf();
    await expect(
      api.register({
        csrfToken: registrationToken,
        email: 'student@example.test',
        password: 'not-a-session-token',
      }),
    ).resolves.toEqual({ registered: true });
    const loginToken = await api.csrf();
    await expect(
      api.login({
        csrfToken: loginToken,
        email: 'student@example.test',
        password: 'not-a-session-token',
      }),
    ).resolves.toEqual({ authenticated: true });

    for (const [call, path, token] of [
      [fetchMock.mock.calls[1], '/api/v1/auth/register', registrationToken],
      [fetchMock.mock.calls[3], '/api/v1/auth/login', loginToken],
    ] as const) {
      expect(call?.[0]).toBe(`https://api.example.test${path}`);
      expect(call?.[1]).toMatchObject({ method: 'POST', credentials: 'include' });
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        email: 'student@example.test',
        password: 'not-a-session-token',
      });
      expect(requestHeaders(call ?? []).get('X-CSRF-Token')).toBe(token);
      expect(requestHeaders(call ?? []).get('Authorization')).toBe(null);
      expect(requestHeaders(call ?? []).get('Cookie')).toBe(null);
    }
  });

  it('rejects any response envelope that is not the exact published CSRF or mutation result', async () => {
    const csrfFetch = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValue(jsonResponse({ data: { csrfToken: 'valid', ignored: true } }));
    await expect(createIdentityAuthApi({ fetch: csrfFetch }).csrf()).rejects.toMatchObject({
      kind: 'invalid_response',
      status: 200,
    });

    const registrationFetch = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { registered: false } }, 201));
    const registration = createIdentityAuthApi({ fetch: registrationFetch });
    const token = await registration.csrf();
    await expect(
      registration.register({ csrfToken: token, email: 'a@b.test', password: 'x' }),
    ).rejects.toMatchObject({ kind: 'invalid_response', status: 201 });

    const loginFetch = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { authenticated: true, profile: {} } }));
    const login = createIdentityAuthApi({ fetch: loginFetch });
    const loginToken = await login.csrf();
    await expect(
      login.login({ csrfToken: loginToken, email: 'a@b.test', password: 'x' }),
    ).rejects.toMatchObject({ kind: 'invalid_response', status: 200 });
  });

  it('rejects stale or missing CSRF values locally after rotation without a mutation request', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'old' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'current' } }))
      .mockResolvedValueOnce(jsonResponse({ data: { registered: true } }, 201));
    const api = createIdentityAuthApi({ fetch: fetchMock });

    await api.csrf();
    const current = await api.csrf();
    await expect(
      api.register({ csrfToken: 'old', email: 'a@b.test', password: 'x' }),
    ).rejects.toMatchObject({ kind: 'bad_request', status: null });
    await expect(
      api.register({ csrfToken: '', email: 'a@b.test', password: 'x' }),
    ).rejects.toMatchObject({ kind: 'bad_request', status: null });
    await expect(
      api.register({ csrfToken: current, email: 'a@b.test', password: 'x' }),
    ).resolves.toEqual({ registered: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('accepts an earlier successful CSRF refresh when the later overlapping refresh fails', async () => {
    const earlierResponse = createDeferred<Response>();
    const laterResponse = createDeferred<Response>();
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockReturnValueOnce(earlierResponse.promise)
      .mockReturnValueOnce(laterResponse.promise)
      .mockResolvedValueOnce(jsonResponse({ data: { registered: true } }, 201));
    const api = createIdentityAuthApi({ fetch: fetchMock });

    const earlierRefresh = api.csrf();
    const laterRefresh = api.csrf();
    const laterFailure = expect(laterRefresh).rejects.toMatchObject({
      kind: 'offline',
      status: null,
    });
    laterResponse.reject(new TypeError('offline'));
    await laterFailure;

    earlierResponse.resolve(jsonResponse({ data: { csrfToken: 'earlier' } }));
    const token = await earlierRefresh;

    await expect(
      api.register({ csrfToken: token, email: 'student@example.test', password: 'x' }),
    ).resolves.toEqual({ registered: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not let an earlier refresh resurrect a newer token after the newer token is used', async () => {
    const earlierResponse = createDeferred<Response>();
    const laterResponse = createDeferred<Response>();
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockReturnValueOnce(earlierResponse.promise)
      .mockReturnValueOnce(laterResponse.promise)
      .mockResolvedValueOnce(jsonResponse({ data: { authenticated: true } }));
    const api = createIdentityAuthApi({ fetch: fetchMock });

    const earlierRefresh = api.csrf();
    const laterRefresh = api.csrf();
    laterResponse.resolve(jsonResponse({ data: { csrfToken: 'later' } }));
    const laterToken = await laterRefresh;

    await expect(
      api.login({ csrfToken: laterToken, email: 'student@example.test', password: 'x' }),
    ).resolves.toEqual({ authenticated: true });

    earlierResponse.resolve(jsonResponse({ data: { csrfToken: 'earlier' } }));
    const earlierToken = await earlierRefresh;
    await expect(
      api.register({ csrfToken: earlierToken, email: 'student@example.test', password: 'x' }),
    ).rejects.toMatchObject({ kind: 'bad_request', status: null });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('clears a rejected invalid pre-auth token and neither replays nor silently retries its mutation', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'invalid session' }, 401));
    const api = createIdentityAuthApi({ fetch: fetchMock });
    const input = { csrfToken: await api.csrf(), email: 'a@b.test', password: 'x' };

    await expect(api.login(input)).rejects.toMatchObject({
      status: 401,
      problemCode: undefined,
      detail: 'invalid session',
    });
    await expect(api.login(input)).rejects.toMatchObject({ kind: 'bad_request', status: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['successful', 200, { data: { authenticated: true } }],
    ['terminal 401', 401, { detail: 'invalid session' }],
    ['terminal 403', 403, { detail: 'invalid CSRF token', code: 'CSRF_INVALID' }],
  ] as const)(
    'clears an installed token after a failed refresh and %s mutation',
    async (outcome, status, body) => {
      const mutationResponse = createDeferred<Response>();
      const fetchMock = vi
        .fn<FetchArguments, FetchResult>()
        .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
        .mockReturnValueOnce(mutationResponse.promise)
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockResolvedValueOnce(jsonResponse({ data: { registered: true } }, 201));
      const api = createIdentityAuthApi({ fetch: fetchMock });
      const input = { csrfToken: await api.csrf(), email: 'a@b.test', password: 'x' };

      const mutation = api.login(input);
      await expect(api.csrf()).rejects.toMatchObject({ kind: 'offline', status: null });
      mutationResponse.resolve(jsonResponse(body, status));

      if (outcome === 'successful') {
        await expect(mutation).resolves.toEqual({ authenticated: true });
      } else {
        await expect(mutation).rejects.toMatchObject({ status });
      }
      await expect(api.register(input)).rejects.toMatchObject({
        kind: 'bad_request',
        status: null,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    [403, 'CSRF_INVALID', undefined],
    [409, 'email_already_registered', undefined],
    [429, 'registration_rate_limited', 9],
    [503, 'password_work_busy', 1],
  ] as const)(
    'keeps identity problem fields for status %s',
    async (status, code, retryAfterSeconds) => {
      const fetchMock = vi
        .fn<FetchArguments, FetchResult>()
        .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
        .mockResolvedValueOnce(
          jsonResponse(
            { detail: 'Published failure', code },
            status,
            retryAfterSeconds === undefined
              ? undefined
              : { 'Retry-After': String(retryAfterSeconds) },
          ),
        );
      const api = createIdentityAuthApi({ fetch: fetchMock });
      const input = { csrfToken: await api.csrf(), email: 'a@b.test', password: 'x' };

      await expect(api.register(input)).rejects.toMatchObject({
        status,
        problemCode: code,
        retryAfterSeconds,
        detail: 'Published failure',
      });
    },
  );

  it('does not coalesce concurrent credential-bearing mutations through a secret-derived key', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
      .mockImplementation(() => Promise.resolve(jsonResponse({ data: { registered: true } }, 201)));
    const api = createIdentityAuthApi({ fetch: fetchMock });
    const input = { csrfToken: await api.csrf(), email: 'a@b.test', password: 'x' };

    await expect(Promise.all([api.register(input), api.register(input)])).resolves.toEqual([
      { registered: true },
      { registered: true },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('forwards abort signals and does not retry or dedupe credential-bearing mutations', async () => {
    const controller = new AbortController();
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'csrf' } }))
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
      .mockResolvedValueOnce(jsonResponse({ data: { csrfToken: 'again' } }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'unavailable' }, 503));
    const api = createIdentityAuthApi({ fetch: fetchMock });
    const input = { csrfToken: await api.csrf(), email: 'a@b.test', password: 'x' };

    await expect(api.register(input, controller.signal)).rejects.toMatchObject({ kind: 'aborted' });
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBe(controller.signal);
    const retryInput = { ...input, csrfToken: await api.csrf() };
    await expect(api.register(retryInput)).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
