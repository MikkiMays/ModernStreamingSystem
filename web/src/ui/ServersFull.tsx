import { Hourglass, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FullWait } from '../core/servers-full';
import { Button, Dialog } from './kit';
import { useFullRetry } from './useFullRetry';
import './servers-full.css';

interface RetryProps {
  wait: FullWait;
  /** Попытка идёт: отсчёта нет, кнопка занята. */
  busy: boolean;
  onRetry: () => void;
}

/** «0:28» — отсчёт до попытки. */
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * Кнопка «Попробовать сейчас» и строка под ней — когда попробуем сами. Общая для окна предвхода, страницы гостя и Mini
 * App: пока она на экране, попытки идут, убрали её — прекратились.
 */
export function FullRetry({ wait, busy, onRetry }: RetryProps) {
  const { t } = useTranslation();
  const left = useFullRetry(wait, busy, onRetry);
  return (
    <div className="servers-full">
      <Button variant="primary" size="lg" full icon={<RotateCcw />} loading={busy} onClick={onRetry}>
        {t(($) => $.serversFull.retry)}
      </Button>
      {/* Без живой области: секунды вслух не читаются, о самой попытке говорит занятая кнопка. */}
      <p className="servers-full__next">
        {busy ? t(($) => $.serversFull.trying) : t(($) => $.serversFull.next, { time: clock(left) })}
      </p>
    </div>
  );
}

/**
 * «Все серверы сейчас заняты» поверх предвхода (Р-167): имя, название встречи и превью остаются под окном как были.
 * Закрыть — перестать ждать и вернуться к форме.
 */
export function ServersFull({
  wait,
  busy,
  onRetry,
  onClose,
}: Omit<RetryProps, 'wait'> & { wait: FullWait | null; onClose: () => void }) {
  const { t } = useTranslation();
  if (!wait) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      size="md"
      icon={<Hourglass size={20} />}
      title={t(($) => $.serversFull.title)}
      description={t(($) => $.serversFull.body)}
      closeLabel={t(($) => $.serversFull.stop)}
    >
      <FullRetry wait={wait} busy={busy} onRetry={onRetry} />
    </Dialog>
  );
}
