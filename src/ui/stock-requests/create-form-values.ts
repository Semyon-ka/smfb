// Presentation conversion only: an explicitly labelled UTC text field. Preserve unfinished or
// impossible dates verbatim; never infer browser timezone or normalize an invalid calendar date.
export function canonicalDeadline(value: string): boolean {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
export function deadlineDisplay(value: string): string {
  if (!canonicalDeadline(value)) return value;
  const time = value.slice(17,23) === '00.000' ? value.slice(11,16) : value.slice(11,23);
  return `${value.slice(8,10)}.${value.slice(5,7)}.${value.slice(0,4)} ${time}`;
}
export function deadlineInput(value: string): string {
  const match = /^(\d\d)\.(\d\d)\.(\d{4}) (\d\d):(\d\d)(?::(\d\d)(?:\.(\d{3}))?)?$/.exec(value);
  if (!match) return value;
  const iso = `${match[3]}-${match[2]}-${match[1]}T${match[4]}:${match[5]}:${match[6] ?? '00'}.${match[7] ?? '000'}Z`;
  return canonicalDeadline(iso) ? iso : value;
}
