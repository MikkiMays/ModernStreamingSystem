import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { text } from '../i18n/admin/ru';
import type { Environment, EnvironmentState } from './api';

const t = text.env;

/**
 * Переключатель среды пульта (20.12.2026): «Прод · cord.online» и «Дев · callcord.ru» — две клетки с именем и сайтом,
 * радиогруппа Base UI (один стоп Tab, стрелки). Выбранный «Дев» — цвет стенда, как знак пульта и кромка шапки в нём;
 * у невыбранной среды, где что-то горит, — точка её состояния: на стенде видно, что упал продукт.
 */
export function EnvironmentSwitch({
  value,
  onChange,
  available,
  states,
  variant,
}: {
  value: Environment;
  onChange: (next: Environment) => void;
  available: Environment[];
  states?: Partial<Record<Environment, Pick<EnvironmentState, 'level' | 'reason'>>>;
  /** `rail` — в графитовом рельсе; `row` — строкой под шапкой телефона. */
  variant: 'rail' | 'row';
}) {
  if (available.length < 2) return null;
  return (
    <RadioGroup<Environment>
      className="admin-env"
      data-variant={variant}
      value={value}
      onValueChange={onChange}
      aria-label={t.label}
    >
      {available.map((environment) => {
        // Своя среда говорит о себе на экранах; точка — только у другой, чтобы её беда была видна отсюда.
        const state = environment === value ? undefined : states?.[environment];
        const alarm = state && state.level !== 'ok' ? { level: state.level, reason: state.reason } : null;
        return (
          <Radio.Root
            key={environment}
            value={environment}
            className="admin-env__option"
            data-env={environment}
            title={[t.about[environment], alarm && `${t.state[alarm.level]}: ${alarm.reason ?? ''}`]
              .filter(Boolean)
              .join('. ')}
          >
            <span className="admin-env__name">
              {t.names[environment]}
              {alarm && (
                <span className="admin-env__alarm" data-level={alarm.level}>
                  <span className="sr-only">, {t.state[alarm.level]}</span>
                </span>
              )}
            </span>
            <span className="admin-env__site">{t.sites[environment]}</span>
          </Radio.Root>
        );
      })}
    </RadioGroup>
  );
}

/** Метка среды словами: в шапке раздела и первой строкой диалога подтверждения — «Дев callcord.ru». */
export function EnvironmentTag({ environment }: { environment: Environment }) {
  return (
    <span className="admin-envtag" data-env={environment} title={t.about[environment]}>
      <strong>{t.names[environment]}</strong>
      <span>{t.sites[environment]}</span>
    </span>
  );
}
