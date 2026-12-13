import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { snapshotFor } from './snapshot.js';

type Snapshot = NonNullable<ReturnType<typeof snapshotFor>>;
const numbers = new Intl.NumberFormat('ru-RU');
function rubles(minor: string): string {
  const value = BigInt(minor);
  const coins = value % 100n;
  return numbers.format(value / 100n) + (coins ? ',' + String(coins).padStart(2, '0') : '') + ' ₽';
}

function photoPath(value: string, origin: string): string {
  const url = new URL(value);
  return url.origin === origin && !url.pathname.startsWith('//') ? url.pathname + url.search : value;
}

export function todayPage(snapshot: Snapshot | null, now: number, path: string, origin: string): string {
  const offers = snapshot?.offers ?? [];
  const status = h('section', { className: 'today-status', id: 'today-unavailable', hidden: !!snapshot, 'aria-live': 'polite' },
    h('h2', null, 'Витрина временно недоступна'),
    h('p', null, 'Обновите страницу, чтобы проверить наличие.'),
    h('a', { className: 'today-action', href: path }, 'Обновить витрину'));
  const time = snapshot && new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC',
  }).format(new Date(snapshot.capturedAt));
  const cards = offers.length
    ? h('ul', { className: 'today-list', 'aria-label': 'Готовые букеты' }, offers.map(offer =>
        h('li', { className: 'today-card', key: offer.offerId },
          h('h2', null, offer.title),
          offer.sizeLabel && h('p', { className: 'today-size' }, 'Размер ', offer.sizeLabel),
          offer.price && h('p', { className: 'today-price' }, rubles(offer.price.minor)),
          h('details', null,
            h('summary', null, 'Фото букета'),
            h('img', { src: photoPath(offer.photoUrl, origin), alt: offer.title, loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' })))))
    : h('section', { className: 'today-status' }, h('h2', null, 'Готовых букетов пока нет'));
  const published = snapshot && h('template', {
    id: 'today-snapshot', 'data-ttl-ms': Math.max(0, Date.parse(snapshot.expiresAt) - now),
  }, h('p', { className: 'today-time' }, 'Наличие проверено ', h('time', { dateTime: snapshot.capturedAt }, time + ' UTC')),
  cards);
  return '<!doctype html>' + renderToStaticMarkup(h('html', { lang: 'ru' },
    h('head', null, h('meta', { charSet: 'utf-8' }),
      h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('title', null, 'Букеты сегодня · SMFB'),
      h('link', { rel: 'stylesheet', href: '/app/shell.css' }),
      h('link', { rel: 'stylesheet', href: '/public/today.css' }),
      snapshot && h('script', { src: '/public/today.js', defer: true })),
    h('body', null, h('main', { className: 'today-main' },
      h('h1', null, 'Букеты сегодня'),
      status, h('div', { id: 'today-offers' }), published,
      snapshot && h('noscript', null, h('p', null, 'Включите JavaScript, чтобы проверить наличие.'))))));
}
