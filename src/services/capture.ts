import { useIssueStore } from '../stores/issueStore';
import { createSafeStackFrame } from './seeder';
import type { DeviceContext, ErrorEventInput, ErrorLevel, StackFrame } from '../types';

/**
 * Automatic runtime error capture (BUG-001).
 *
 * Installs `window` `error` and `unhandledrejection` listeners that map real
 * application errors — synchronous throws, event-handler throws, `setTimeout`
 * and `requestAnimationFrame` throws, and unhandled promise rejections — into
 * the same `ingestEvent()` pipeline used by the simulator and the seeder, so
 * captured telemetry is fingerprinted, redacted and persisted identically.
 */

const SDK = { name: 'vue-sentry-tracker', version: '1.0.0' } as const;

/** Strips the origin from a stack-frame location, keeping the path. */
function toSourcePath(location: string): string {
  try {
    return new URL(location).pathname;
  } catch {
    return location;
  }
}

/** Bundled application code counts as in-app; vendored code does not. */
function isInAppPath(path: string): boolean {
  return path !== '<anonymous>' && !path.includes('/node_modules/');
}

/**
 * Parses a V8 stack string into frames ordered caller-first, matching the
 * convention of the seeded scenarios (the stack viewer reverses for display
 * and the fingerprinter treats the last in-app frame as the target).
 */
export function parseStackFrames(stack: string | undefined): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];

  for (const line of stack.split('\n')) {
    const match = /^\s*at\s+(?:(.*?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;

    const rawFunction = match[1] ?? '';
    const filename = toSourcePath(match[2]);
    const fn = rawFunction.replace(/^(?:async\s+|new\s+)/, '') || '<anonymous>';

    frames.push(
      createSafeStackFrame({
        filename,
        function: fn,
        lineno: Number(match[3]),
        colno: Number(match[4]),
        in_app: isInAppPath(filename),
        pre_context: [],
        context_line: '',
        post_context: [],
        vars: {}
      })
    );
  }

  return frames.reverse();
}

/** Best-effort stringification that never throws from inside a handler. */
function safeMessage(value: unknown, fallback: string): string {
  if (value instanceof Error && value.message) return value.message;
  if (typeof value === 'string' && value) return value;
  try {
    const text = String(value);
    return text && text !== '[object Object]' ? text : fallback;
  } catch {
    return fallback;
  }
}

/** Derives the culprit from the innermost in-app frame, like the seeder does. */
function culpritFromFrames(frames: StackFrame[]): string {
  const inApp = frames.filter((frame) => frame.in_app);
  const target = inApp.length > 0 ? inApp[inApp.length - 1] : frames[frames.length - 1];
  return target ? `${target.filename} in ${target.function}` : 'unknown location';
}

function currentDevice(): DeviceContext {
  const ua = navigator.userAgent;

  let browser = 'Unknown';
  let browserVersion = '0';
  const browserMatch =
    /Firefox\/(\d+(?:\.\d+)?)/.exec(ua) ??
    /Edg\/(\d+(?:\.\d+)?)/.exec(ua) ??
    /Chrome\/(\d+(?:\.\d+)?)/.exec(ua) ??
    /Version\/(\d+(?:\.\d+)?).*Safari/.exec(ua);
  if (browserMatch) {
    browserVersion = browserMatch[1];
    if (/Firefox\//.test(ua)) browser = 'Firefox';
    else if (/Edg\//.test(ua)) browser = 'Edge';
    else if (/Chrome\//.test(ua)) browser = 'Chrome';
    else if (/Safari\//.test(ua)) browser = 'Safari';
  }

  let os = 'Unknown';
  let osVersion = '0';
  const osMatch =
    /Windows NT (\d+\.\d+)/.exec(ua) ??
    /Android (\d+(?:\.\d+)?)/.exec(ua) ??
    /(?:iPhone )?OS (\d+[._]\d+)/.exec(ua) ??
    /Mac OS X (\d+[._]\d+)/.exec(ua);
  if (osMatch) {
    osVersion = osMatch[1].replace('_', '.');
    if (/Windows/.test(ua)) os = 'Windows';
    else if (/Android/.test(ua)) os = 'Android';
    else if (/iPhone|iPad/.test(ua)) os = 'iOS';
    else if (/Mac/.test(ua)) os = 'macOS';
  }

  return {
    browser,
    browser_version: browserVersion,
    os,
    os_version: osVersion,
    viewport: `${window.innerWidth}x${window.innerHeight}`
  };
}

/** Assembles the ingestion payload for one captured runtime error. */
function assembleEvent(
  type: string,
  message: string,
  frames: StackFrame[],
  level: ErrorLevel = 'error'
): ErrorEventInput {
  return {
    project_id: 'default',
    platform: 'javascript',
    level,
    message,
    culprit: culpritFromFrames(frames),
    exception: { type, value: message, stacktrace: { frames } },
    breadcrumbs: [],
    tags: { environment: 'production', transport: 'runtime' },
    device: currentDevice(),
    sdk: { ...SDK }
  };
}

/** Maps an Error instance (or fallback message) onto an ingestion payload. */
export function capturedEventFromError(error: unknown, fallbackMessage: string): ErrorEventInput {
  if (error instanceof Error) {
    const message = safeMessage(error, fallbackMessage);
    return assembleEvent(error.name || 'Error', message, parseStackFrames(error.stack));
  }
  return assembleEvent('Error', safeMessage(error, fallbackMessage), []);
}

/**
 * Installs the runtime capture listeners. Returns a disposer that removes
 * every listener so the instrumentation can be torn down cleanly.
 */
export function installErrorCapture(): () => void {
  const issueStore = useIssueStore();

  const ingest = (input: ErrorEventInput): void => {
    try {
      // Never rethrow from a listener: an error raised here would re-enter
      // the window error handler and loop.
      void issueStore.ingestEvent(input).catch((error) => {
        console.error('[tracker] failed to ingest captured error', error);
      });
    } catch (error) {
      console.error('[tracker] failed to ingest captured error', error);
    }
  };

  const onError = (event: ErrorEvent): void => {
    if (event.error !== undefined && event.error !== null) {
      ingest(capturedEventFromError(event.error, event.message || 'Uncaught error'));
      return;
    }
    // Cross-origin "Script error." style events carry no Error instance:
    // fall back to the reported location as a single stack frame.
    const filename = event.filename ? toSourcePath(event.filename) : '<anonymous>';
    const frames = event.filename
      ? [
          createSafeStackFrame({
            filename,
            function: '<anonymous>',
            lineno: event.lineno,
            colno: event.colno,
            in_app: isInAppPath(filename),
            pre_context: [],
            context_line: '',
            post_context: [],
            vars: {}
          })
        ]
      : [];
    ingest(assembleEvent('Error', event.message || 'Uncaught error', frames));
  };

  const onRejection = (event: PromiseRejectionEvent): void => {
    const reason: unknown = event.reason;
    if (reason instanceof Error) {
      ingest(capturedEventFromError(reason, 'Unhandled promise rejection'));
      return;
    }
    ingest(
      assembleEvent(
        'UnhandledRejection',
        safeMessage(reason, 'Unhandled promise rejection'),
        []
      )
    );
  };

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}
