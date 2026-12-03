import {
  ApiError,
  createApiClient,
  readBoolean,
  readRecord,
  readString,
  type ApiClient,
} from '@shared/api';

export interface IdentityAuthInput {
  readonly email: string;
  readonly password: string;
  readonly csrfToken: string;
}

interface IdentityEmailPasswordRequest {
  readonly email: string;
  readonly password: string;
}

export interface IdentityRegistrationResult {
  readonly registered: true;
}

export interface IdentityLoginResult {
  readonly authenticated: true;
}

export interface IdentityAuthApi {
  csrf(signal?: AbortSignal): Promise<string>;
  register(input: IdentityAuthInput, signal?: AbortSignal): Promise<IdentityRegistrationResult>;
  login(input: IdentityAuthInput, signal?: AbortSignal): Promise<IdentityLoginResult>;
}

export interface CreateIdentityAuthApiOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

function invalidCsrfTokenError(): ApiError {
  return new ApiError({
    kind: 'bad_request',
    status: null,
    message: 'A current CSRF token is required',
  });
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
  context: string,
): Record<string, unknown> {
  const record = readRecord(value, context);
  if (Object.keys(record).length !== keys.length || keys.some((key) => !(key in record))) {
    throw new TypeError(`Invalid response ${context}`);
  }
  return record;
}

function decodeCsrf(value: unknown): string {
  const envelope = exactRecord(value, ['data'], 'CSRF envelope');
  const data = exactRecord(envelope.data, ['csrfToken'], 'CSRF data');
  return readString(data.csrfToken, 'CSRF token');
}

function decodeRegistered(value: unknown): IdentityRegistrationResult {
  const envelope = exactRecord(value, ['data'], 'registration envelope');
  const data = exactRecord(envelope.data, ['registered'], 'registration data');
  if (readBoolean(data.registered, 'registration status') !== true) {
    throw new TypeError('Invalid response registration status');
  }
  return { registered: true };
}

function decodeAuthenticated(value: unknown): IdentityLoginResult {
  const envelope = exactRecord(value, ['data'], 'login envelope');
  const data = exactRecord(envelope.data, ['authenticated'], 'login data');
  if (readBoolean(data.authenticated, 'login status') !== true) {
    throw new TypeError('Invalid response login status');
  }
  return { authenticated: true };
}

function isTerminalCsrfError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError && (error.status === 401 || error.problemCode === 'CSRF_INVALID')
  );
}

export function createIdentityAuthApi(options: CreateIdentityAuthApiOptions = {}): IdentityAuthApi {
  const client: ApiClient = createApiClient({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    maxSafeAttempts: 1,
  });
  let csrfToken: string | undefined;
  let csrfRefreshGeneration = 0;
  let installedCsrfTokenGeneration = 0;

  function requireCurrentToken(input: IdentityAuthInput): number {
    if (csrfToken === undefined || input.csrfToken !== csrfToken) throw invalidCsrfTokenError();
    return installedCsrfTokenGeneration;
  }

  function clearCurrentToken(token: string, generation: number): void {
    if (installedCsrfTokenGeneration === generation && csrfToken === token) csrfToken = undefined;
  }

  async function submit<TResult>(
    path: '/api/v1/auth/register' | '/api/v1/auth/login',
    input: IdentityAuthInput,
    signal: AbortSignal | undefined,
    decode: (value: unknown) => TResult,
  ): Promise<TResult> {
    const generation = requireCurrentToken(input);
    try {
      const result = await client.request<TResult, IdentityEmailPasswordRequest>({
        method: 'POST',
        path,
        body: { email: input.email, password: input.password },
        headers: { 'X-CSRF-Token': input.csrfToken },
        credentials: 'include',
        authPolicy: 'public',
        signal,
        decode,
      });
      clearCurrentToken(input.csrfToken, generation);
      return result;
    } catch (error) {
      if (isTerminalCsrfError(error)) clearCurrentToken(input.csrfToken, generation);
      throw error;
    }
  }

  return {
    async csrf(signal) {
      const generation = csrfRefreshGeneration + 1;
      csrfRefreshGeneration = generation;
      const token = await client.request<string>({
        path: '/api/v1/auth/csrf',
        credentials: 'include',
        authPolicy: 'public',
        signal,
        decode: decodeCsrf,
      });
      if (generation > installedCsrfTokenGeneration) {
        csrfToken = token;
        installedCsrfTokenGeneration = generation;
      }
      return token;
    },
    register: (input, signal) => submit('/api/v1/auth/register', input, signal, decodeRegistered),
    login: (input, signal) => submit('/api/v1/auth/login', input, signal, decodeAuthenticated),
  };
}
