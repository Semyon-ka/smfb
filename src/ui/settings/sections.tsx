import { Button } from '../components/controls.js';

export const settingsSections = [
  { id: 'tariffs', title: 'Открытка и доставка' },
  { id: 'discounts', title: 'Скидки' },
  { id: 'rules', title: 'Состав и комментарии' },
  { id: 'reasons', title: 'Причины действий' },
] as const;
export type SettingsSection = typeof settingsSections[number]['id'];

export function sectionForError(key: string): SettingsSection | null {
  if (key === 'postcardPrice' || key.startsWith('tariffs') || key.endsWith('-amount')) return 'tariffs';
  if (key.startsWith('discounts')) return 'discounts';
  if (key === 'composition' || key.startsWith('cash')) return 'rules';
  if (key.startsWith('reasons')) return 'reasons';
  return null;
}

// Section navigation, not a tablist: every action remains a standard Gravity button.
export function SettingsSections({ value, onChange, errors = {}, disabled = false }: {
  value: SettingsSection; onChange: (value: SettingsSection) => void;
  errors?: Record<string, string>; disabled?: boolean;
}) {
  return <nav className="settings-sections" aria-label="Разделы настроек">
    {settingsSections.map(section => {
      const count = Object.keys(errors).filter(key => sectionForError(key) === section.id).length;
      return <Button key={section.id} tone="quiet" type="button" disabled={disabled}
        aria-current={value === section.id ? 'page' : undefined} onClick={() => onChange(section.id)}>
        {section.title}{count > 0 && <span className="settings-section-errors"> · ошибок: {count}</span>}
      </Button>;
    })}
  </nav>;
}
