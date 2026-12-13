import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
type Anchor = Readonly<{ key: string; offset: number }>;
const estimate = 120, overscan = 10, windowSize = 60;

// Variable-height messages use measured rows and two inert spacers. All scroll writes concern
// this reading surface; focus, the document and the composer remain under user control.
export function ChatHistory<T>({ messages, keyOf, viewport, remember, children, label, outgoing = false, visible }: {
  messages: readonly T[]; keyOf: (message: T) => string; viewport: Anchor | null; remember: (anchor: Anchor) => void;
  children: (message: T) => ReactNode; label: string; outgoing?: boolean; visible?: (messages: readonly T[]) => void;
}) {
  const surface = useRef<HTMLDivElement>(null), before = useRef<HTMLLIElement>(null), after = useRef<HTMLLIElement>(null);
  const heights = useRef(new Map<string, number>()), anchor = useRef(viewport), previous = useRef(messages);
  const observation = useRef(visible); observation.current = visible;
  const anchorIndex = anchor.current ? messages.findIndex(m => keyOf(m) === anchor.current!.key) : -1;
  // Mount the saved row before measuring/capturing. A missing key starts at the first verified row.
  const [windowStart, setWindowStart] = useState(() => Math.max(0, anchorIndex - overscan));
  const changed = previous.current !== messages;
  const start = changed && anchorIndex >= 0 ? Math.max(0, anchorIndex - overscan) : Math.min(windowStart, Math.max(0, messages.length - 1));
  const end = Math.min(messages.length, start + windowSize);
  function offsets() {
    const result = [0];
    for (const message of messages) result.push(result.at(-1)! + (heights.current.get(keyOf(message)) ?? estimate));
    return result;
  }
  function capture() {
    const root = surface.current; if (!root) return;
    const top = root.getBoundingClientRect().top;
    const row = [...root.querySelectorAll<HTMLElement>('[data-chat-row]')].find(node => {
      const rect = node.getBoundingClientRect(); return rect.bottom > top && rect.top < top + root.clientHeight;
    });
    if (!row) return false;
    anchor.current = { key: row.dataset.chatRow!, offset: row.getBoundingClientRect().top - top };
    remember(anchor.current);
    return true;
  }
  function onScroll() {
    const root = surface.current;
    if (!root?.isConnected || !root.clientHeight || root.closest('[inert],[hidden],[aria-hidden="true"]')) return;
    const visibility = root.ownerDocument.defaultView!.getComputedStyle(root).visibility;
    if (visibility === 'hidden' || visibility === 'collapse') return;
    const prefix = offsets();
    const index = messages.findIndex((_, n) => prefix[n + 1]! > root.scrollTop);
    const target = index < 0 ? messages.length - 1 : index;
    if (!capture()) {
      // A scrollbar jump can land in a spacer. Restore that position when its rows mount.
      const message = messages[target];
      anchor.current = message === undefined ? null : { key: keyOf(message), offset: prefix[target]! - root.scrollTop };
    }
    setWindowStart(Math.max(0, target - overscan));
  }
  useLayoutEffect(() => {
    const root = surface.current!; let active = true;
    previous.current = messages;
    if (windowStart !== start) setWindowStart(start);
    function measure() {
      if (!active) return;
      const rows = [...root.querySelectorAll<HTMLElement>('[data-chat-row]')];
      for (const row of rows) {
        const height = row.getBoundingClientRect().height;
        if (height > 0) heights.current.set(row.dataset.chatRow!, height + 8);
      }
      // Forget evicted message measurements together with the bounded producer window.
      const keys = new Set(messages.map(keyOf));
      for (const key of heights.current.keys()) if (!keys.has(key)) heights.current.delete(key);
      const prefix = offsets();
      before.current!.style.height = prefix[start] + 'px';
      after.current!.style.height = (prefix[messages.length]! - prefix[end]!) + 'px';
      const saved = anchor.current, row = saved && rows.find(node => node.dataset.chatRow === saved.key);
      if (row) root.scrollTop += row.getBoundingClientRect().top - root.getBoundingClientRect().top - saved!.offset;
      capture();
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    root.querySelectorAll('[data-chat-row]').forEach(row => observer.observe(row));
    return () => { active = false; observer.disconnect(); };
  }, [messages, start, end]);
  useLayoutEffect(() => {
    if (outgoing || !observation.current) return;
    const root = surface.current!, doc = root.ownerDocument, win = doc.defaultView!;
    let active = true, first = 0, second = 0;
    const observe = () => {
      if (!active || !root.isConnected || doc.visibilityState !== 'visible' || !doc.hasFocus() || !doc.elementFromPoint) return;
      // Gravity's modal focus manager hides the background only after its opening transition.
      // The modal overlay contains the dialog throughout both transitions.
      if ([...doc.querySelectorAll<HTMLElement>('.g-modal [role="dialog"],[aria-modal="true"][role="dialog"],[aria-modal="true"][role="alertdialog"]')].some(modal => {
        if (modal.contains(root)) return false;
        for (let node: HTMLElement | null = modal; node; node = node.parentElement) {
          const style = win.getComputedStyle(node);
          if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        }
        return true;
      })) return;
      const bounds = root.getBoundingClientRect();
      let top = Math.max(0,bounds.top + root.clientTop), bottom = Math.min(win.innerHeight,bounds.top + root.clientTop + root.clientHeight);
      let left = Math.max(0,bounds.left + root.clientLeft), right = Math.min(win.innerWidth,bounds.left + root.clientLeft + root.clientWidth);
      for (let node: HTMLElement | null = root; node; node = node.parentElement) {
        if (node.hidden || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return;
        const style = win.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity || 1) === 0) return;
        if (node !== root) {
          const rect = node.getBoundingClientRect();
          if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { top = Math.max(top,rect.top+node.clientTop); bottom = Math.min(bottom,rect.top+node.clientTop+node.clientHeight); }
          if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { left = Math.max(left,rect.left+node.clientLeft); right = Math.min(right,rect.left+node.clientLeft+node.clientWidth); }
        }
      }
      if (bottom <= top || right <= left) return;
      const exposed = (node: HTMLElement) => {
        if (node.hidden || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
        const style = win.getComputedStyle(node);
        return style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity || 1) > 0;
      };
      const intersect = (rect: DOMRect) => {
        const rowTop = Math.max(top, rect.top), rowBottom = Math.min(bottom, rect.bottom);
        const rowLeft = Math.max(left, rect.left), rowRight = Math.min(right, rect.right);
        if (rowBottom <= rowTop || rowRight <= rowLeft) return null;
        return { x: (rowLeft + rowRight) / 2, y: (rowTop + rowBottom) / 2 };
      };
      const contentVisible = (node: HTMLElement) => {
        const point = intersect(node.getBoundingClientRect());
        if (!point || !exposed(node)) return false;
        const hitContent = ({ x, y }: { x: number; y: number }) => node.contains(doc.elementFromPoint(x, y));
        if (node.dataset.chatContent !== 'text') return hitContent(point);
        // The paragraph's box includes its empty lines and unused width.
        const text = node.firstChild;
        if (!(text instanceof win.Text)) return false;
        const range = doc.createRange();
        const words = Array.from(text.data.matchAll(/\S+/gu));
        const rects = (first: number, last: number) => {
          const end = words[last]!;
          range.setStart(text, words[first]!.index);
          range.setEnd(text, end.index + end[0].length);
          return Array.from(range.getClientRects());
        };
        // Skip offscreen blocks with one Range measurement per block.
        const blockSize = 64;
        for (let first = 0; first < words.length; first += blockSize) {
          const end = Math.min(first + blockSize, words.length);
          if (words.length > blockSize && !rects(first, end - 1).some(intersect)) continue;
          for (let i = first; i < end; i++) {
            for (const rect of rects(i, i)) {
              const textPoint = intersect(rect);
              if (textPoint && hitContent(textPoint)) return true;
            }
          }
        }
        return false;
      };
      // Reading the timestamp or a clipped bubble edge is not reading the message.
      const keys = new Set([...root.querySelectorAll<HTMLElement>('[data-chat-row]')]
        .filter(row => exposed(row) && [...row.querySelectorAll<HTMLElement>('[data-chat-content]')].some(contentVisible))
        .map(row => row.dataset.chatRow));
      const shown = messages.filter(message => keys.has(keyOf(message)));
      if (shown.length && active) observation.current?.(shown);
    };
    // A layout effect/overscan is not an observation. Wait across a paint, then measure the
    // actual foreground scrollport. Tall messages need positive intersection, not 100% visibility.
    const schedule = () => {
      if (first || second) return;
      first = win.requestAnimationFrame(() => { first = 0; second = win.requestAnimationFrame(() => { second = 0; observe(); }); });
    };
    const resize = new ResizeObserver(schedule); resize.observe(root);
    root.querySelectorAll('[data-chat-row]').forEach(row => resize.observe(row));
    // A modal may close without window focus/scroll/resize. Resume after its real DOM boundary.
    const mutations = new MutationObserver(schedule);
    mutations.observe(doc.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['role', 'aria-modal', 'hidden', 'aria-hidden', 'inert', 'data-floating-ui-status', 'class', 'style', 'open'] });
    win.addEventListener('scroll',schedule,true); win.addEventListener('resize',schedule); win.addEventListener('focus',schedule);
    doc.addEventListener('visibilitychange',schedule); doc.addEventListener('transitionend',schedule,true); schedule();
    return () => { active = false; win.cancelAnimationFrame(first); win.cancelAnimationFrame(second); resize.disconnect(); mutations.disconnect();
      win.removeEventListener('scroll',schedule,true); win.removeEventListener('resize',schedule); win.removeEventListener('focus',schedule);
      doc.removeEventListener('visibilitychange',schedule); doc.removeEventListener('transitionend',schedule,true); };
  }, [messages, start, end, outgoing]);
  return <div className="chats-history-viewport" ref={surface} onScroll={onScroll} tabIndex={0} aria-label={label}>
    <ol className="chats-messages chats-virtual-messages" aria-label="Сохранённая история">
      <li ref={before} className="chats-history-spacer" aria-hidden="true"/>
      {messages.slice(start, end).map(message => <li className={'chats-message' + (outgoing ? ' chats-message--outgoing' : '')} key={keyOf(message)}
        data-chat-row={keyOf(message)}>{children(message)}</li>)}
      <li ref={after} className="chats-history-spacer" aria-hidden="true"/>
    </ol>
  </div>;
}
