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

/**
 * Вопрос перед «Убрать из аккаунта» с последствием; безопасный ответ «Оставить» — под фокусом.
 *
 * `ejects` — эта вкладка вошла в эту встречу из аккаунта (звезда в шапке встречи; на главной — `removingEjects`):
 * «вы сразу из неё выйдете» и «Убрать и выйти». Без него — пункт меню на главной (задача 11): сидеть в ней из аккаунта
 * можно на другом устройстве или в соседней вкладке — текст говорит и об этом, а кнопка — просто «Убрать».
 * `name` — название встречи в заголовке, как у «Убрать из избранного?». `both` — «Убрать из избранного» у встречи
 * обеих полок (круг правок 1): она уходит и с полки устройства, и из аккаунта (решение 23) — заголовок «Убрать «…» из
 * избранного?», текст — об обеих полках. Вкладка входила в неё из аккаунта (`ejects`) — текст I1 и «Убрать и выйти».
 */
export function RemoveFromAccountDialog({
  open,
  onOpenChange,
  onConfirm,
  busy = false,
  ejects = true,
  both = false,
  name,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  busy?: boolean;
  ejects?: boolean;
  both?: boolean;
  name?: string;
}) {
  const { t } = useTranslation();
  const keep = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={
        name === undefined
          ? t(($) => $.account.remove.title)
          : both
            ? t(($) => $.favorites.nav.removeTitle, { name })
            : t(($) => $.account.remove.titleNamed, { name })
      }
      description={
        ejects
          ? t(($) => $.account.remove.body)
          : both
            ? t(($) => $.account.remove.bodyBoth)
            : t(($) => $.account.remove.bodyAny)
      }
      size="sm"
      className="account-dialog"
      initialFocus={keep}
      footer={
        <>
          <Button ref={keep} disabled={busy} onClick={() => onOpenChange(false)}>
            {t(($) => $.account.remove.keep)}
          </Button>
          <Button variant="danger" loading={busy} onClick={onConfirm}>
            {ejects ? t(($) => $.account.remove.confirm) : t(($) => $.account.remove.confirmPlain)}
          </Button>
        </>
      }
    />
  );
}
