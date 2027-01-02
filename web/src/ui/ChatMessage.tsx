import { Copy } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FriendlyError, failureText } from '../core/failure';
import { locale } from '../i18n';
import { ChatText } from './abuse/ChatText';
import { IconButton } from './kit';

/** Языков на странице единицы, а строк в переписке — сотни: собирать формат к каждой было бы заметно. */
const clocks = new Map<string, Intl.DateTimeFormat>();
function clockOf(language: string): Intl.DateTimeFormat {
  const known = clocks.get(language);
  if (known) return known;
  const clock = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit' });
  clocks.set(language, clock);
  return clock;
}

/** Кто и когда — над пузырём; `children` — знак после имени. */
export function MessageMeta({ name, at, children }: { name: ReactNode; at: number; children?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="message-meta">
      <strong>{name}</strong>
      {children}
      <time dateTime={new Date(at).toISOString()}>{clockOf(locale(t)).format(at)}</time>
    </div>
  );
}

/** Текст сообщения в пузыре и «Скопировать» рядом. */
export function MessageText({ text, onCopy }: { text: string; onCopy: (text: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="message-body">
      <p>
        <ChatText text={text} />
      </p>
      <IconButton
        size="sm"
        label={t(($) => $.sidebar.copy)}
        className="message-copy"
        onClick={() => onCopy(text)}
      >
        <Copy size={16} />
      </IconButton>
    </div>
  );
}

/** «Скопировать сообщение»: `copied` — что сказать под полем, пока это новость; отказ — словами в `onError`. */
export function useCopyMessage(onError: (text: string) => void) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = useCallback(
    async (text: string) => {
      onError('');
      try {
        if (!navigator.clipboard?.writeText)
          throw new FriendlyError(
            t(($) => $.sidebar.noClipboard),
            'unsupported',
          );
        await navigator.clipboard.writeText(text);
        setCopied(t(($) => $.sidebar.copied));
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(''), 2200);
      } catch (e) {
        setCopied('');
        onError(
          failureText(
            e,
            'chat',
            t(($) => $.sidebar.copyFailed),
          ),
        );
      }
    },
    [t, onError],
  );
  return { copy, copied };
}
