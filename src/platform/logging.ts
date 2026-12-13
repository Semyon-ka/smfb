import { randomUUID } from 'node:crypto';

export const errorCodes = ['VALIDATION_ERROR', 'AUTHENTICATION_REQUIRED', 'FORBIDDEN', 'NOT_FOUND',
  'IDEMPOTENCY_MISMATCH', 'STOCK_COUNT_REVIEW_REQUIRED', 'QUICK_SALE_NOT_READY', 'TEMPORARILY_BUSY', 'INTERNAL_ERROR'] as const;
export type DiagnosticCode = typeof errorCodes[number];
export type DiagnosticSink = (line: string) => void;
export const isErrorCode = (value: unknown): value is DiagnosticCode => typeof value === 'string' && errorCodes.some(code => code === value);
export const isCorrelationId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const events = ['command_applied', 'command_replayed', 'command_conflict', 'command_rejected', 'http_completed'];
const stderr: DiagnosticSink = line => { process.stderr.write(line); };

// Do not traverse input, invoke getters/toJSON, stringify exceptions, or copy arbitrary strings.
function own(value: unknown, key: string): unknown {
  try { return value !== null && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value as unknown : undefined; }
  catch { return undefined; }
}

// Only trusted synchronous sinks. A failed diagnostic write must not undo a committed business fact.
// Callers needing delivery monitoring can use the boolean; this is not the durable business journal.
export function emitDiagnostic(input: unknown, sink: DiagnosticSink = stderr): boolean {
  const event = own(input, 'event'), id = own(input, 'correlationId'), code = own(input, 'code'), status = own(input, 'statusCode');
  const record = {
    at: new Date().toISOString(),
    event: typeof event === 'string' && events.includes(event) ? event : 'diagnostic_rejected',
    correlationId: isCorrelationId(id) ? id : randomUUID(),
    ...(code === undefined ? {} : { code: isErrorCode(code) ? code : 'INTERNAL_ERROR' }),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { statusCode: status } : {}),
  };
  try {
    if (['AsyncFunction', 'AsyncGeneratorFunction'].includes(sink.constructor.name)) return false;
    const result: unknown = sink(JSON.stringify(record) + '\n');
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
      // A misconfigured sync callback may already have created a rejected promise. Observe it, never print it.
      void Promise.resolve(result).catch(() => {});
      return false;
    }
    return true;
  }
  catch { return false; }
}
