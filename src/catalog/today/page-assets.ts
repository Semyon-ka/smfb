export const todayCss = `
.today-main { width: min(100%, 1080px); margin: auto; padding: 32px 24px; }
.today-main h1 { font-size: clamp(24px, 3vw, 32px); font-weight: 600; }
.today-time, .today-size { color: var(--ink-secondary); }
.today-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 248px), 1fr));
  align-items: start; gap: 20px; padding: 0; margin: 20px 0 0; list-style: none; }
.today-card, .today-status { background: var(--paper); border: 1px solid var(--line); border-radius: var(--panel-radius); padding: 20px; }
.today-status { margin-top: 20px; }
.today-main h2 { font-size: 18px; margin: 0; overflow-wrap: anywhere; }
.today-card p { margin: 8px 0; overflow-wrap: anywhere; }
.today-price { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
.today-card details { margin-top: 12px; }
.today-card summary, .today-action { min-height: var(--control-height); padding: 12px 0; color: var(--blue); cursor: pointer; }
.today-action { display: inline-flex; align-items: center; }
.today-card img { display: block; width: 100%; aspect-ratio: 4/3; object-fit: contain;
  border-radius: var(--control-radius); background: var(--paper-muted); }
@media (max-width: 599px) {
  .today-main { padding: 20px 16px; }
  .today-list { grid-template-columns: 1fr; gap: 12px; }
  .today-card, .today-status { padding: 16px; }
}
`;

export const todayScript = `
(() => {
  const snapshot = document.querySelector('#today-snapshot');
  const offers = document.querySelector('#today-offers');
  const unavailable = document.querySelector('#today-unavailable');
  const ttl = Number(snapshot.dataset.ttlMs);
  function expire() {
    offers.replaceChildren();
    unavailable.hidden = false;
  }
  function fresh() {
    return navigator.onLine && performance.now() < ttl;
  }
  function check() {
    if (!fresh()) expire();
  }
  if (!fresh()) { expire(); return; }
  offers.append(snapshot.content);
  snapshot.remove();
  setTimeout(expire, Math.min(ttl - performance.now(), 2147483647));
  addEventListener('offline', expire);
  addEventListener('pagehide', expire);
  addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
    else check();
  });
  document.addEventListener('visibilitychange', check);
})();
`;
