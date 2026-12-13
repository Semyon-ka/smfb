export function requestSignal(source: AbortSignal, milliseconds: number): AbortSignal {
  if (source.aborted) return source;
  const timeout = AbortSignal.timeout(milliseconds);
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([source, timeout]);
  const controller = new AbortController();
  const options = { once: true, signal: controller.signal };
  source.addEventListener('abort', () => controller.abort(source.reason), options);
  timeout.addEventListener('abort', () => controller.abort(timeout.reason), options);
  return controller.signal;
}
