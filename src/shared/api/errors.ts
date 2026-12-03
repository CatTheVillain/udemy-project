export type ApiErrorKind =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'validation'
  | 'server'
  | 'offline'
  | 'aborted'
  | 'invalid_response'
  | 'http';

export interface ApiValidationIssue {
  location: ReadonlyArray<string | number>;
  message: string;
  type: string;
}

export interface ApiErrorInit {
  kind: ApiErrorKind;
  message: string;
  status: number | null;
  detail?: unknown;
  issues?: readonly ApiValidationIssue[];
  problemCode?: string;
  retryAfterSeconds?: number;
  cause?: unknown;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;
  readonly detail: unknown;
  readonly issues: readonly ApiValidationIssue[];
  readonly problemCode: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly originalCause: unknown;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = 'ApiError';
    this.kind = init.kind;
    this.status = init.status;
    this.detail = init.detail;
    this.issues = init.issues ?? [];
    this.problemCode = init.problemCode;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.originalCause = init.cause;
  }
}

interface FastApiIssueLike {
  loc?: unknown;
  msg?: unknown;
  type?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toValidationIssues(detail: unknown): readonly ApiValidationIssue[] {
  if (!Array.isArray(detail)) {
    return [];
  }

  return detail.flatMap((candidate: FastApiIssueLike) => {
    if (
      !isRecord(candidate) ||
      !Array.isArray(candidate.loc) ||
      typeof candidate.msg !== 'string'
    ) {
      return [];
    }

    const location = candidate.loc.filter(
      (segment): segment is string | number =>
        typeof segment === 'string' || typeof segment === 'number',
    );

    return [
      {
        location,
        message: candidate.msg,
        type: typeof candidate.type === 'string' ? candidate.type : 'validation_error',
      },
    ];
  });
}

function detailMessage(detail: unknown, fallback: string): string {
  if (typeof detail === 'string' && detail.trim() !== '') {
    return detail;
  }

  const issues = toValidationIssues(detail);
  if (issues.length > 0) {
    return issues.map((issue) => issue.message).join('; ');
  }

  return fallback;
}

function kindForStatus(status: number): ApiErrorKind {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 422:
      return 'validation';
    case 500:
      return 'server';
    default:
      return 'http';
  }
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const LONG_WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

function indexOf<const T extends readonly string[]>(values: T, value: string): number {
  return values.indexOf(value);
}

function timestampForHttpDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  weekday: number,
): number | undefined {
  if (
    !Number.isInteger(year) ||
    year < 0 ||
    month < 0 ||
    month > 11 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }

  const date = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCDay() !== weekday
  ) {
    return undefined;
  }
  return date.getTime();
}

function timestampForHttpDateCalendar(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  if (
    !Number.isInteger(year) ||
    year < 0 ||
    month < 0 ||
    month > 11 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }

  const date = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return date.getTime();
}

function parseHttpDate(value: string, now: number): number | undefined {
  const imf =
    /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
      value,
    );
  if (imf) {
    return timestampForHttpDate(
      Number(imf[4]),
      indexOf(MONTHS, imf[3]),
      Number(imf[2]),
      Number(imf[5]),
      Number(imf[6]),
      Number(imf[7]),
      indexOf(SHORT_WEEKDAYS, imf[1]),
    );
  }

  const obsolete =
    /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
      value,
    );
  if (obsolete) {
    let year = 2000 + Number(obsolete[4]);
    const candidate = timestampForHttpDateCalendar(
      year,
      indexOf(MONTHS, obsolete[3]),
      Number(obsolete[2]),
      Number(obsolete[5]),
      Number(obsolete[6]),
      Number(obsolete[7]),
    );
    if (candidate === undefined) return undefined;
    if (candidate - now > 50 * 365.2425 * 24 * 60 * 60 * 1000) year -= 100;
    return timestampForHttpDate(
      year,
      indexOf(MONTHS, obsolete[3]),
      Number(obsolete[2]),
      Number(obsolete[5]),
      Number(obsolete[6]),
      Number(obsolete[7]),
      indexOf(LONG_WEEKDAYS, obsolete[1]),
    );
  }

  const asctime =
    /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ((?:\d{2}| \d)) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(
      value,
    );
  if (asctime) {
    return timestampForHttpDate(
      Number(asctime[7]),
      indexOf(MONTHS, asctime[2]),
      Number(asctime[3]),
      Number(asctime[4]),
      Number(asctime[5]),
      Number(asctime[6]),
      indexOf(SHORT_WEEKDAYS, asctime[1]),
    );
  }

  return undefined;
}

function retryAfterSeconds(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }

  const timestamp = parseHttpDate(value, now);
  return timestamp === undefined ? undefined : Math.max(0, Math.ceil((timestamp - now) / 1000));
}

export async function normalizeHttpError(response: Response, now = Date.now()): Promise<ApiError> {
  let payload: unknown;

  try {
    payload = await response.clone().json();
  } catch {
    try {
      payload = await response.clone().text();
    } catch {
      payload = undefined;
    }
  }

  const detail = isRecord(payload) && 'detail' in payload ? payload.detail : payload;
  const issues = response.status === 422 ? toValidationIssues(detail) : [];
  const problemCode =
    isRecord(payload) && typeof payload.code === 'string' ? payload.code : undefined;

  return new ApiError({
    kind: kindForStatus(response.status),
    status: response.status,
    detail,
    issues,
    problemCode,
    retryAfterSeconds: retryAfterSeconds(response.headers.get('Retry-After'), now),
    message: detailMessage(
      detail,
      response.statusText || `Request failed with status ${response.status}`,
    ),
  });
}

export function normalizeTransportError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }

  if (
    typeof DOMException !== 'undefined' &&
    error instanceof DOMException &&
    error.name === 'AbortError'
  ) {
    return new ApiError({
      kind: 'aborted',
      status: null,
      message: 'Request was cancelled',
      cause: error,
    });
  }

  return new ApiError({
    kind: 'offline',
    status: null,
    message: 'Unable to reach the server',
    cause: error,
  });
}
