import { TriangleAlert } from 'lucide-react';
import { useId, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { LinkDispute } from '../../core/meeting-mode';
import { Button, Card } from '../kit';
import { pressable, useSteady } from './steady';

/**
 * Ссылка меняет то, кому устройство доверяет (Р-199), — над кнопкой входа. Секрет у устройства другой — об этом сказано,
 * выбирать нечего. Секрета нет, хотя во встрече уже были, — вторая кнопка берёт его, а главная входит, как раньше.
 */
export function LinkQuestion({
  dispute,
  disabled,
  onTake,
  ref,
}: {
  dispute: LinkDispute;
  disabled: boolean;
  onTake: () => void;
  /** Сюда уходит фокус, когда нажали одно, а спросить надо о другом. */
  ref?: Ref<HTMLDivElement>;
}) {
  const { t } = useTranslation();
  const words = useId();
  return (
    <Card ref={ref} padding="sm" className="prejoin-link" role="group" aria-labelledby={words} tabIndex={-1}>
      {dispute === 'other' && <TriangleAlert aria-hidden="true" />}
      <p id={words}>{t(($) => $.prejoin.encryption.link[dispute])}</p>
      {dispute === 'asks' && <Take {...{ words, disabled, onTake }} />}
    </Card>
  );
}

/**
 * Берёт секрет ссылки. Вопрос встаёт и в ответ на нажатие «Войти», и второе нажатие двойного щелчка ответило бы на него
 * само: кнопка слушает, только отстояв на месте, — как карточки у двери.
 */
function Take({ words, disabled, onTake }: { words: string; disabled: boolean; onTake: () => void }) {
  const { t } = useTranslation();
  const [button, steady] = useSteady<HTMLButtonElement>(0);
  return (
    <Button ref={button} full disabled={disabled} aria-describedby={words} {...pressable(steady, onTake)}>
      {t(($) => $.prejoin.encryption.link.take)}
    </Button>
  );
}
