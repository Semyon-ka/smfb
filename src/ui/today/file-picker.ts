type PickerState = 'current' | 'checking' | 'closed';

// The picker is attached to the document, so hiding the workspace on blur cannot discard its result.
export function createTodayFilePicker(state: () => PickerState, subscribe: (observe: () => void) => () => void,
  recheck: () => boolean, finish: (file: File | null) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/jpeg,image/png,image/webp';
  input.hidden = true;
  input.dataset.todayPhotoPicker = '';
  let selected: File | null = null;
  let closed = false;
  let unsubscribe: (() => void) | undefined;

  function complete(file: File | null) {
    if (closed) return;
    closed = true;
    selected = null;
    unsubscribe?.();
    input.value = '';
    input.remove();
    finish(file);
  }
  function observe() {
    const current = state();
    if (current === 'closed') complete(null);
    else if (current === 'current' && selected) complete(selected);
  }
  return {
    open() {
      if (state() !== 'current') { complete(null); return; }
      unsubscribe = subscribe(observe);
      input.addEventListener('change', () => {
        if (closed) return;
        selected = input.files?.[0] ?? null;
        input.value = '';
        input.remove();
        if (!selected || !recheck()) complete(null);
        else observe();
      }, { once: true });
      input.addEventListener('cancel', () => complete(null), { once: true });
      document.body.append(input);
      try { input.click(); } catch { complete(null); }
    },
    cancel: () => complete(null),
  };
}
