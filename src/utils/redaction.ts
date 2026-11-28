import type {
  Breadcrumb,
  ExceptionValue,
  RequestContext,
  StackFrame,
  UserContext
} from '../types';

/**
 * Credential and PII sanitisation.
 *
 * The ingestion pipeline pushes every event through {@link redactEventContent}
 * before persisting, so messages, exceptions, stack frames, breadcrumbs and
 * tags are scrubbed alongside the request context ({@link redactRequest}).
 * Renderers additionally re-scrub the values they display, so records written
 * by older builds are masked at display time as well.
 */
export const REDACTED = '[redacted]';

/** Header names masked wholesale, regardless of the value they carry. */
export const SENSITIVE_HEADERS: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'authentication',
  'cookie',
  'set-cookie',
  'x-api-key',
  'apikey',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-session-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
  'x-client-secret',
  'x-key',
  'x-token',
  'x-session-id',
  'private-token'
];

const SENSITIVE_HEADER_SET = new Set(SENSITIVE_HEADERS);

/** Object/JSON keys whose values are replaced by {@link REDACTED}. */
const SENSITIVE_KEY_PATTERN =
  /(^|[-_])(pass(word|wd)?|secret|token|api[-_]?key|auth(orization)?|credential|private[-_]?key|session|otp|cvv|cvc|card[-_]?number|cardnumber|pan|iban|ssn|tax[-_]?id)($|[-_])/i;

interface TextPattern {
  pattern: RegExp;
  replace: string | ((match: string, ...groups: string[]) => string);
}

const TEXT_PATTERNS: TextPattern[] = [
  { pattern: /\bBearer\s+[\w\-.~+/]+=*/gi, replace: `Bearer ${REDACTED}` },
  { pattern: /\bBasic\s+[\w+/=]{8,}/gi, replace: `Basic ${REDACTED}` },
  { pattern: /\beyJ[\w-]{6,}\.[\w-]+\.[\w-]+/g, replace: REDACTED },
  {
    pattern: /\b(session|sid|sessid|jsessionid)=([^;\s]+)/gi,
    replace: (_match: string, key: string) => `${key}=${REDACTED}`
  },
  {
    pattern: /\b(access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|api[-_]?key|apikey|password|passwd|passphrase|client[-_]?secret|private[-_]?key|secret|token)=([^&\s]+)/gi,
    replace: (_match: string, key: string) => `${key}=${REDACTED}`
  },
  // Provider-issued key material recognised by its own shape.
  { pattern: /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{4,}/g, replace: REDACTED },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: REDACTED },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replace: REDACTED },
  // `token = '…'` / `authorization: "…"` style assignments in free text
  // (stack-frame code lines, messages, breadcrumb text).
  {
    pattern:
      /([A-Za-z_$][\w$]*(?:\.[\w$]+)*)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s,;&)}\]"'`]+)/g,
    replace: (match: string, key: string, separator: string) =>
      isSensitiveKey(key) ? `${key}${separator}${REDACTED}` : match
  }
];

/** Splits `authToken`, `api_key`, `SESSION.ID` into comparable word segments. */
function splitKeySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter((segment) => segment.length > 0);
}

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_SET.has(name.trim().toLowerCase());
}

export function isSensitiveKey(key: string): boolean {
  const trimmed = key.trim();
  if (SENSITIVE_KEY_PATTERN.test(trimmed)) return true;
  // Camel-case and separator noise must not hide a sensitive word segment.
  return splitKeySegments(trimmed).some((segment) => SENSITIVE_KEY_PATTERN.test(segment));
}

/** Masks bearer/basic tokens, JWTs and inline `token=`/`session=` pairs. */
export function redactText(value: string): string {
  let result = value;
  for (const { pattern, replace } of TEXT_PATTERNS) {
    result = typeof replace === 'string'
      ? result.replace(pattern, replace)
      : result.replace(pattern, (...args) => replace(...args));
  }
  return result;
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    redacted[name] = isSensitiveHeaderName(name) ? REDACTED : redactText(String(value));
  }
  return redacted;
}

/** Masks sensitive query string parameters while preserving the URL shape. */
export function redactUrl(url: string): string {
  const withText = redactText(url);
  const separatorIndex = withText.indexOf('?');
  if (separatorIndex === -1) return withText;

  const base = withText.slice(0, separatorIndex);
  const query = withText.slice(separatorIndex + 1);

  const redactedQuery = query
    .split('&')
    .map((pair) => {
      const equalsIndex = pair.indexOf('=');
      const rawKey = equalsIndex === -1 ? pair : pair.slice(0, equalsIndex);
      const value = equalsIndex === -1 ? '' : pair.slice(equalsIndex + 1);
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        key = rawKey;
      }
      return isSensitiveKey(key) ? `${rawKey}=${encodeURIComponent(REDACTED)}` : `${rawKey}=${value}`;
    })
    .join('&');

  return `${base}?${redactedQuery}`;
}

/** Walks an arbitrary JSON-ish value: sensitive keys are masked wholesale. */
export function redactDataValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactDataValue(entry));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      result[key] = isSensitiveKey(key) ? REDACTED : redactDataValue(inner);
    }
    return result;
  }
  if (typeof value === 'string') return redactText(value);
  return value;
}

/** Masks a request body: JSON is walked recursively, anything else text-scanned. */
export function redactBody(body: string | undefined): string | undefined {
  if (body === undefined || body === null || body.length === 0) return body;

  const trimmed = body.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(redactDataValue(JSON.parse(trimmed)), null, 2);
    } catch {
      // Not valid JSON after all - fall through to pattern based redaction.
    }
  }
  return redactText(body);
}

/** Returns a sanitised copy of the request context. */
export function redactRequest(request: RequestContext | undefined): RequestContext | undefined {
  if (!request) return request;

  const queryParams = request.query_params
    ? Object.fromEntries(
        Object.entries(request.query_params).map(([key, value]) => [
          key,
          isSensitiveKey(key) ? REDACTED : redactText(String(value))
        ])
      )
    : request.query_params;

  return {
    url: redactUrl(request.url),
    method: request.method,
    headers: redactHeaders(request.headers ?? {}),
    query_params: queryParams,
    body: redactBody(request.body)
  };
}

/** Masks tag values whose key names a credential, then text-scans the rest. */
export function redactTags(tags: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags ?? {})) {
    safe[redactText(key)] = isSensitiveKey(key) ? REDACTED : redactText(String(value));
  }
  return safe;
}

/** Scrubs frame code lines and local variable captures before persistence. */
export function redactStackFrame(frame: StackFrame): StackFrame {
  return {
    ...frame,
    filename: redactText(frame.filename),
    function: redactText(frame.function),
    pre_context: frame.pre_context.map((line) => redactText(line)),
    context_line: redactText(frame.context_line),
    post_context: frame.post_context.map((line) => redactText(line)),
    vars: redactDataValue(frame.vars ?? {}) as Record<string, unknown>
  };
}

export function redactException(exception: ExceptionValue): ExceptionValue {
  return {
    ...exception,
    type: redactText(exception.type),
    value: redactText(exception.value),
    module: exception.module !== undefined ? redactText(exception.module) : exception.module,
    stacktrace: {
      ...exception.stacktrace,
      frames: exception.stacktrace.frames.map((frame) => redactStackFrame(frame))
    }
  };
}

export function redactBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return {
    ...breadcrumb,
    message: redactText(breadcrumb.message),
    data:
      breadcrumb.data !== undefined
        ? (redactDataValue(breadcrumb.data) as Record<string, unknown>)
        : breadcrumb.data
  };
}

/** Identity fields keep their shape; embedded credentials are still masked. */
export function redactUserContext(user: UserContext): UserContext {
  return {
    ...user,
    id: user.id !== undefined ? redactText(user.id) : user.id,
    email: user.email !== undefined ? redactText(user.email) : user.email,
    username: user.username !== undefined ? redactText(user.username) : user.username,
    ip_address: user.ip_address !== undefined ? redactText(user.ip_address) : user.ip_address
  };
}

/** Shape of an event payload whose free-form content carries credentials. */
interface EventContentLike {
  message?: string;
  culprit?: string;
  exception?: ExceptionValue;
  breadcrumbs?: Breadcrumb[];
  tags?: Record<string, string>;
  user?: UserContext;
  request?: RequestContext;
}

/**
 * Returns a copy of an event payload with every credential-bearing channel
 * scrubbed: message, culprit, exception value, stack frames (code lines and
 * local vars), breadcrumb text/data, tags and the request context. Callers
 * persist only this projection, so raw secrets never reach IndexedDB.
 */
export function redactEventContent<T extends EventContentLike>(event: T): T {
  return {
    ...event,
    ...(event.message !== undefined ? { message: redactText(event.message) } : {}),
    ...(event.culprit !== undefined ? { culprit: redactText(event.culprit) } : {}),
    ...(event.exception !== undefined ? { exception: redactException(event.exception) } : {}),
    ...(event.breadcrumbs !== undefined
      ? { breadcrumbs: event.breadcrumbs.map((entry) => redactBreadcrumb(entry)) }
      : {}),
    ...(event.tags !== undefined ? { tags: redactTags(event.tags) } : {}),
    ...(event.user !== undefined ? { user: redactUserContext(event.user) } : {}),
    ...(event.request !== undefined ? { request: redactRequest(event.request) } : {})
  } as T;
}