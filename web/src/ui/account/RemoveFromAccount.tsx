import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { accountEntryOf } from '../../core/telegram-account';
import { Button, Dialog } from '../kit';
import './account.css';

/**
 * «Убрать из аккаунта» выводит из встречи (I1 итоговой проверки волны А): ядро снимает связь личности с участником
 * (`unlink`), и сеанс, вошедший из аккаунта, уходит из встречи, а его пропуск поворачивается (тест ядра
 * `unlinkSeatedAccountSessionLeaves`). Вкладка, вошедшая в эту встречу из аккаунта (`accountEntryOf`), спрашивает
 * сначала — звезда в шапке встречи и пункт меню строки аккаунта на главной (задача 11).
 */
export function removingEjects(roomId: string): boolean {
  return accountEntryOf(roomId) !== null;
}

/** Вопрос перед «Убрать из аккаунта» с последствием; безопасный ответ «Оставить» — под фокусом. */
export function RemoveFromAccountDialog({
  open,
  onOpenChange,
  onConfirm,
  busy = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const keep = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={t(($) => $.account.remove.title)}
      description={t(($) => $.account.remove.body)}
      size="sm"
      initialFocus={keep}
      footer={
        <>
          <Button ref={keep} disabled={busy} onClick={() => onOpenChange(false)}>
            {t(($) => $.account.remove.keep)}
          </Button>
          <Button variant="danger" loading={busy} onClick={onConfirm}>
            {t(($) => $.account.remove.confirm)}
          </Button>
        </>
      }
    />
  );
}
