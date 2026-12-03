import { describe, expect, it, vi } from 'vitest';

import {
  createApiClient,
  createMutationAttemptIdentity,
  mutationAttemptKey,
  normalizeHttpError,
} from '../../../src/shared/api';

type FetchArguments = Parameters<typeof fetch>;
type FetchResult = ReturnType<typeof fetch>;
interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

interface TestCartItemResponse {
  readonly id: number;
}

interface TestCartItemRequest {
  readonly course_id: number;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

describe('fetch API client', () => {
  it('keeps opaque mutation attempt keys stable only for explicit identity reuse', () => {
    const first = createMutationAttemptIdentity();
    const second = createMutationAttemptIdentity();

    expect(mutationAttemptKey(first)).toBe(mutationAttemptKey(first));
    expect(mutationAttemptKey(first)).not.toBe(mutationAttemptKey(second));
  });

  it('serializes query/body and attaches a bearer token', async () => {
    const fetchMock = vi.fn<FetchArguments, FetchResult>().mockResolvedValue(
      new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = createApiClient({
      baseUrl: 'https://api.example.test/',
      fetch: fetchMock,
      getAccessToken: () => 'token-value',
    });

    await client.request<TestCartItemResponse, TestCartItemRequest>({
      method: 'POST',
      path: '/cart/items',
      query: { page: 1, omitted: undefined },
      body: { course_id: 7 },
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.test/cart/items?page=1');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ course_id: 7 }));
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token-value');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
  });

  it('suppresses stored and caller-supplied bearers for explicitly public operations', async () => {
    const fetchMock = vi.fn<FetchArguments, FetchResult>().mockResolvedValue(
      new Response(JSON.stringify({ access_token: 'replacement' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = createApiClient({
      fetch: fetchMock,
      getAccessToken: () => 'existing-private-token',
    });

    await client.request({
      method: 'POST',
      path: '/login',
      authPolicy: 'public',
      headers: { Authorization: 'Bearer caller-supplied-token' },
      body: { email: 'a', password: 'b' },
    });

    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization')).toBe(null);
  });

  it('retries a safe GET once for offline and 500 failures', async () => {
    const offlineFetch = vi
      .fn<FetchArguments, FetchResult>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const serverFetch = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'temporary' }), { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(
      createApiClient({ fetch: offlineFetch, sleep }).request({ path: '/courses' }),
    ).resolves.toEqual({ ok: true });
    await expect(
      createApiClient({ fetch: serverFetch, sleep }).request({ path: '/courses' }),
    ).resolves.toEqual({ ok: true });
    expect(offlineFetch).toHaveBeenCalledTimes(2);
    expect(serverFetch).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('never automatically retries a mutation', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValue(new Response(JSON.stringify({ detail: 'server error' }), { status: 500 }));
    const client = createApiClient({
      fetch: fetchMock,
      sleep: vi.fn().mockResolvedValue(undefined),
    });

    await expect(
      client.request({ method: 'POST', path: '/enrollments', body: { course_id: 3 } }),
    ).rejects.toMatchObject({ kind: 'server' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('deduplicates matching in-flight mutations without caching their result', async () => {
    const firstResponse = createDeferred<Response>();
    const secondResponse = createDeferred<Response>();
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockReturnValueOnce(firstResponse.promise)
      .mockReturnValueOnce(secondResponse.promise);
    const client = createApiClient({ fetch: fetchMock });
    const options = {
      method: 'POST' as const,
      path: '/cart/items',
      body: { course_id: 3 },
      dedupeKey: 'add-course-3',
    };

    const first = client.request<TestCartItemResponse>(options);
    const duplicate = client.request<TestCartItemResponse>({
      ...options,
      credentials: 'same-origin',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    firstResponse.resolve(new Response(JSON.stringify({ id: 8 }), { status: 200 }));
    await expect(Promise.all([first, duplicate])).resolves.toEqual([{ id: 8 }, { id: 8 }]);

    const next = client.request<TestCartItemResponse>(options);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    secondResponse.resolve(new Response(JSON.stringify({ id: 9 }), { status: 200 }));
    await expect(next).resolves.toEqual({ id: 9 });
  });

  it('does not coalesce matching in-flight requests when their credential modes differ', async () => {
    const includeResponse = createDeferred<Response>();
    const omitResponse = createDeferred<Response>();
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockReturnValueOnce(includeResponse.promise)
      .mockReturnValueOnce(omitResponse.promise);
    const client = createApiClient({ fetch: fetchMock });
    const options = {
      path: '/session-state',
      authPolicy: 'public' as const,
      dedupeKey: 'session-state',
    };

    const include = client.request<{ scope: string }>({ ...options, credentials: 'include' });
    const omit = client.request<{ scope: string }>({ ...options, credentials: 'omit' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include' });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ credentials: 'omit' });
    includeResponse.resolve(
      new Response(JSON.stringify({ scope: 'cookie-session' }), { status: 200 }),
    );
    omitResponse.resolve(new Response(JSON.stringify({ scope: 'anonymous' }), { status: 200 }));

    await expect(Promise.all([include, omit])).resolves.toEqual([
      { scope: 'cookie-session' },
      { scope: 'anonymous' },
    ]);
  });

  it('notifies the session boundary on 401 and exposes a normalized error', async () => {
    const onUnauthorized = vi.fn();
    const client = createApiClient({
      fetch: vi.fn<FetchArguments, FetchResult>().mockResolvedValue(
        new Response(JSON.stringify({ detail: 'Could not validate credentials' }), {
          status: 401,
        }),
      ),
      onUnauthorized,
    });

    await expect(client.request({ path: '/me' })).rejects.toEqual(
      expect.objectContaining({
        kind: 'unauthorized',
        status: 401,
      }),
    );
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('does not let a failing unauthorized callback replace the API error', async () => {
    const client = createApiClient({
      fetch: vi.fn<FetchArguments, FetchResult>().mockResolvedValue(
        new Response(JSON.stringify({ detail: 'Could not validate credentials' }), {
          status: 401,
        }),
      ),
      onUnauthorized: () => {
        throw new Error('session storage unavailable');
      },
    });

    await expect(client.request({ path: '/me' })).rejects.toMatchObject({
      kind: 'unauthorized',
      message: 'Could not validate credentials',
    });
  });

  it('supports 204 and binary responses', async () => {
    const contentDisposition = "attachment; filename*=UTF-8''lessons%2Flesson%00%20one.pdf";
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(new Blob(['lesson']), {
          status: 200,
          headers: {
            'Content-Type': 'Application/PDF; charset=binary',
            'Content-Disposition': contentDisposition,
          },
        }),
      );
    const client = createApiClient({ fetch: fetchMock });

    await expect(
      client.request<void>({ method: 'DELETE', path: '/cart' }),
    ).resolves.toBeUndefined();
    const binary = await client.request<import('../../../src/shared/api').ApiBinaryResponse>({
      path: '/media/lessons/a.pdf',
      responseType: 'blob',
    });
    expect(await binary.blob.text()).toBe('lesson');
    expect(binary).toMatchObject({
      contentType: 'application/pdf',
      contentDisposition,
      filename: 'lesson one.pdf',
    });
  });

  it('decodes successful JSON from unknown before returning it', async () => {
    const decode = vi.fn((value: unknown) => {
      expect(value).toEqual({ id: 7 });
      return { courseId: (value as TestCartItemResponse).id };
    });
    const client = createApiClient({
      fetch: vi.fn<FetchArguments, FetchResult>().mockResolvedValue(
        new Response(JSON.stringify({ id: 7 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    });

    await expect(
      client.request({
        path: '/courses/7',
        decode,
      }),
    ).resolves.toEqual({ courseId: 7 });
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('discards a response replaced during its body wait before invoking its decoder', async () => {
    const body = createDeferred<unknown>();
    const bodyRead = createDeferred<void>();
    const decode = vi.fn((value: unknown) => value);
    let current = true;
    const client = createApiClient({
      fetch: vi.fn<FetchArguments, FetchResult>().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => {
          bodyRead.resolve(undefined);
          return body.promise;
        },
      } as Response),
      getRequestIdentity: () => 'old-session',
      isRequestIdentityCurrent: () => current,
    });

    const request = client.request({ path: '/courses/7/lessons', decode });
    await bodyRead.promise;
    current = false;
    body.resolve({ items: [{ id: 1 }] });

    await expect(request).rejects.toMatchObject({ kind: 'aborted' });
    expect(decode).not.toHaveBeenCalled();
  });

  it('normalizes successful decoder failures with the HTTP status', async () => {
    const client = createApiClient({
      fetch: vi.fn<FetchArguments, FetchResult>().mockResolvedValue(
        new Response(JSON.stringify({ role: 'owner' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    });

    await expect(
      client.request({
        path: '/me',
        decode: () => {
          throw new TypeError('Invalid profile role');
        },
      }),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      status: 200,
      message: 'Server returned an invalid success response',
    });
  });

  it('passes undefined to a decoder for an empty successful response', async () => {
    const decode = vi.fn((value: unknown) => {
      expect(value).toBeUndefined();
      return 'decoded-empty';
    });
    const client = createApiClient({
      fetch: vi
        .fn<FetchArguments, FetchResult>()
        .mockResolvedValue(new Response(null, { status: 204 })),
    });

    await expect(
      client.request({
        method: 'DELETE',
        path: '/cart',
        decode,
      }),
    ).resolves.toBe('decoded-empty');
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('distinguishes malformed success payloads from offline failures', async () => {
    const client = createApiClient({
      fetch: vi
        .fn<FetchArguments, FetchResult>()
        .mockResolvedValue(new Response('not-json', { status: 200 })),
    });

    await expect(client.request({ path: '/courses' })).rejects.toMatchObject({
      kind: 'invalid_response',
      status: 200,
    });
  });

  it('decodes successful JSON from unknown and normalizes decoder failures', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 7 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'wrong' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createApiClient({ fetch: fetchMock });
    const decode = (value: unknown): TestCartItemResponse => {
      if (
        typeof value !== 'object' ||
        value === null ||
        !('id' in value) ||
        typeof value.id !== 'number'
      ) {
        throw new TypeError('Expected numeric id');
      }
      return { id: value.id };
    };

    await expect(client.request({ path: '/decoded', decode })).resolves.toEqual({ id: 7 });
    await expect(client.request({ path: '/decoded', decode })).rejects.toMatchObject({
      kind: 'invalid_response',
      status: 200,
      message: 'Server returned an invalid success response',
    });
    await expect(client.request({ path: '/decoded', decode })).rejects.toMatchObject({
      kind: 'invalid_response',
      status: 204,
    });
  });

  it('keeps request credentials opt-in while forwarding an explicit cookie request', async () => {
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ legacy: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ cookie: true }), { status: 200 }));
    const client = createApiClient({ fetch: fetchMock });

    await client.request({ path: '/legacy' });
    await client.request({ path: '/cookie', credentials: 'include', authPolicy: 'public' });

    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty('credentials');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ credentials: 'include' });
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('Authorization')).toBe(null);
  });

  it('preserves FormData and AbortSignal when credentials are not explicitly requested', async () => {
    const formData = new FormData();
    formData.append('attachment', new Blob(['lesson']), 'lesson.txt');
    const controller = new AbortController();
    const fetchMock = vi
      .fn<FetchArguments, FetchResult>()
      .mockResolvedValue(new Response(JSON.stringify({ uploaded: true }), { status: 200 }));
    const client = createApiClient({ fetch: fetchMock });

    await client.request({
      method: 'POST',
      path: '/uploads',
      body: formData,
      signal: controller.signal,
    });

    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.body).toBe(formData);
    expect(init?.signal).toBe(controller.signal);
    expect(init).not.toHaveProperty('credentials');
  });

  it('adds RFC9457 code and strictly parsed Retry-After without changing legacy detail fields', async () => {
    const now = Date.UTC(2026, 9, 17, 12, 0, 0);
    const cases = [
      ['007', 7],
      ['Sun, 18 Oct 2026 12:00:01 GMT', 86401],
      ['Sunday, 18-Oct-26 12:00:01 GMT', 86401],
      ['Sun Oct 18 12:00:01 2026', 86401],
      ['Fri, 16 Oct 2026 11:59:59 GMT', 0],
      [null, undefined],
      ['-1', undefined],
      ['1.5', undefined],
      ['1e2', undefined],
      ['99999999999999999999999999999999999999', undefined],
      ['Fri, 31 Feb 2026 12:00:00 GMT', undefined],
      ['tomorrow', undefined],
    ] as const;

    for (const [retryAfter, retryAfterSeconds] of cases) {
      const headers = new Headers();
      if (retryAfter !== null) headers.set('Retry-After', retryAfter);
      const error = await normalizeHttpError(
        new Response(
          JSON.stringify({
            code: 'csrf_bootstrap_rate_limited',
            detail: 'Try again later',
          }),
          { status: 429, headers },
        ),
        now,
      );

      expect(error).toMatchObject({
        status: 429,
        detail: 'Try again later',
        problemCode: 'csrf_bootstrap_rate_limited',
        retryAfterSeconds,
      });
      expect(error.message).toBe('Try again later');
    }

    const asctimeNow = Date.UTC(1994, 10, 6, 8, 49, 36);
    for (const [retryAfter, retryAfterSeconds] of [
      ['Sun Nov  6 08:49:37 1994', 1],
      ['Sun Nov 13 08:49:37 1994', 604801],
      ['Sun Nov 6 08:49:37 1994', undefined],
      ['Sun Nov  06 08:49:37 1994', undefined],
    ] as const) {
      const headers = new Headers({ 'Retry-After': retryAfter });
      const error = await normalizeHttpError(
        new Response(
          JSON.stringify({
            code: 'csrf_bootstrap_rate_limited',
            detail: 'Try again later',
          }),
          { status: 429, headers },
        ),
        asctimeNow,
      );

      expect(error.retryAfterSeconds).toBe(retryAfterSeconds);
    }
  });

  it('rejects non-object or non-string problem codes while retaining legacy and status behavior', async () => {
    for (const payload of [
      'legacy failure',
      { detail: 'legacy detail' },
      { detail: 'numeric code', code: 42 },
      { detail: 'null code', code: null },
    ]) {
      const error = await normalizeHttpError(
        new Response(JSON.stringify(payload), { status: 503 }),
      );
      expect(error).toMatchObject({ status: 503, kind: 'http', problemCode: undefined });
    }
  });
});
