import { useEffect, useState } from 'react';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { Button as GravityButton, Select as GravitySelect, ThemeProvider } from '@gravity-ui/uikit';
import './controls.css';

export function UiProvider({ children }: { children: ReactNode }) {
  return <ThemeProvider theme="light" lang="ru">{children}</ThemeProvider>;
}

type ButtonProps = Omit<ComponentPropsWithRef<'button'>, 'style'> & {
  tone?: 'primary' | 'secondary' | 'quiet';
  selected?: boolean;
};

// Keep native submit/disabled/ref semantics. No link/polymorphic variant for actions.
export function Button({ tone = 'primary', className = '', type = 'button', disabled = false, ref = null, ...props }: ButtonProps) {
  return <GravityButton {...props} ref={ref} disabled={disabled} type={type} size="xl" view="normal"
    className={`cm-button cm-button--${tone} ${className}`} />;
}

type SelectProps = {
  id: string;
  value: string;
  options: { value: string; label: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  'aria-describedby'?: string | undefined;
};

// A bounded single-choice control, not a business form or a listbox implementation.
// Gravity owns positioning, dismissal, active descendant, quick search and focus return.
export function Select({ id, value, options, onChange, disabled = false, invalid = false, 'aria-describedby': description }: SelectProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  return <GravitySelect id={id} {...(description ? { 'aria-describedby': description } : {})}
    className="cm-select" controlClassName="cm-select-control"
    popupClassName="cm-select-popup" size="xl" width="max" popupWidth="fit"
    value={[value]} options={options.map(option => ({ value: option.value, content: option.label, text: option.label,
      ...(option.disabled === undefined ? {} : { disabled: option.disabled }) }))}
    disabled={disabled} {...(invalid ? { validationState: 'invalid' as const } : {})}
    open={!disabled && open} onOpenChange={next => setOpen(!disabled && next)}
    onUpdate={next => { if (!disabled && next.length === 1) onChange(next[0]!); }}
    getOptionHeight={() => 48} virtualizationThreshold={Number.POSITIVE_INFINITY} />;
}
