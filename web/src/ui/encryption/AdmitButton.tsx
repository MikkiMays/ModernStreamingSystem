import { useTranslation } from 'react-i18next';
import { Button, type ButtonProps } from '../kit';
import type { Moments } from './desk';
import { pressable, type Steady } from './steady';

/** «Впустить» — одна на дверь и панель: пока ответа нет, занята; не вышло — снова нажимается. `steady` — см. `useSteady`. */
export function AdmitButton({
  id,
  name,
  moments,
  steady,
  onAdmit,
  ...props
}: {
  id: string;
  name: string;
  moments: Moments;
  steady: Steady;
  onAdmit: (id: string) => void;
} & Pick<ButtonProps, 'variant' | 'size'>) {
  const { t } = useTranslation();
  const admitting = moments.admitting.has(id);
  return (
    <Button
      {...props}
      loading={admitting}
      aria-label={admitting ? undefined : t(($) => $.encryption.door.admitOf, { name })}
      {...pressable(steady, () => onAdmit(id))}
    >
      {admitting ? t(($) => $.encryption.door.admitting) : t(($) => $.encryption.door.admit)}
    </Button>
  );
}
