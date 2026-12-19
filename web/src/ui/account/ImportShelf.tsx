import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import { accountApi, rememberImport, sessionGone } from '../../core/telegram-account';
import { Button, Dialog, useToast } from '../kit';
import { ACCOUNT_QUERY, signOutLocally } from '../useTelegramAccount';
import './account.css';

/**
 * Вопрос о переносе полки устройства (spec §7.12) — один раз на устройство, после первого входа, если на нём есть
 * избранное: «Добавить» — копия в аккаунт (на устройстве встречи остаются), «Оставить только здесь» — ни одного
 * запроса. Фокус по умолчанию — на «Оставить только здесь»: на чужом компьютере это безопасный ответ (сверка, §5 п. 11:
 * «Добавить» отдаёт аккаунту встречи хозяина устройства навсегда). Закрыть окно — тот же ответ «оставить»; ответ
 * помнит устройство (`cord:tg-import:v1`), «Выйти» его не снимает.
 *
 * `title` — заголовок окна: сразу после входа это приветствие «Вы вошли как …» (вопрос идёт следом за ним, одним
 * сообщением); без него — «Избранное этого устройства».
 */
export function ImportShelf({
  count,
  title,
  question,
  open,
  onDone,
}: {
  count: number;
  title?: string;
  /** Свой вопрос — пункт «Добавить встречи устройства в аккаунт…» называет то, что правда добавится. */
  question?: string;
  open: boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useQueryClient();
  const keep = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const stay = () => {
    rememberImport('kept');
    onDone();
  };
  const add = async () => {
    setError('');
    setBusy(true);
    try {
      const { added } = await accountApi.importDevice();
      rememberImport('added');
      // Всё уже в аккаунте (или не переносится: встреча закрыта беседой, связана с другим аккаунтом) — не «Добавлено: 0».
      toast.add(
        added > 0
          ? { title: t(($) => $.account.import.added, { count: added }), type: 'success' }
          : { title: t(($) => $.account.import.none) },
      );
      void client.invalidateQueries({ queryKey: ACCOUNT_QUERY });
      onDone();
    } catch (problem) {
      if (sessionGone(problem)) {
        // Сессии уже нет (вышли в соседней вкладке, данные удалены в Mini App) — вопрос снимается, ответа нет.
        signOutLocally(client);
        onDone();
        return;
      }
      setError(failureText(problem, 'telegram'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) stay();
      }}
      title={title ?? t(($) => $.account.import.title)}
      description={question ?? t(($) => $.account.import.question, { count })}
      size="sm"
      initialFocus={keep}
      footer={
        <>
          <Button ref={keep} disabled={busy} onClick={stay}>
            {t(($) => $.account.import.keep)}
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void add()}>
            {t(($) => $.account.import.add)}
          </Button>
          {error && (
            <p className="setting-note account-dialog__error" data-tone="danger" role="alert">
              {error}
            </p>
          )}
        </>
      }
    >
      <p className="account-dialog__note">{t(($) => $.account.import.note)}</p>
    </Dialog>
  );
}
