import { Send } from 'lucide-react';
import { useLayoutEffect, useRef, type ClipboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { Store } from '../core/store';
import { composerHeight } from './chat';
import { IconButton } from './kit';
import { useStore } from './primitives';

/**
 * Поле сообщения — одно на открытый и шифрованный чат: набор, Enter, рост по строкам и «Отправить». Куда уходит текст и
 * есть ли у поля скрепка (`children`), решает чат.
 *
 * Поле растёт по строкам до шести, а скрепка и «Отправить» стоят на линии его последней строки (T02). Высоту считает
 * `composerHeight` по настоящей высоте текста: CSS `field-sizing` умеет пока не каждый браузер.
 */
export function Composer({
  draft,
  writable,
  ended,
  sending,
  laden = false,
  field,
  autoComplete,
  onSend,
  onEdit,
  onPaste,
  children,
}: {
  /** Недописанное хранит встреча, а не панель: закрытая панель его не уносит (`Meeting.draft`). */
  draft: Store<string>;
  writable: boolean;
  ended: boolean;
  sending: boolean;
  /** Отправлять есть что и без текста: над полем ждут вложения. */
  laden?: boolean;
  /** Само поле — тому, кто вернёт в него курсор. */
  field?: RefObject<HTMLTextAreaElement | null>;
  /** `off` — набранное браузер не записывает и после перезагрузки не вернёт. */
  autoComplete?: 'off';
  onSend: () => void;
  onEdit: () => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const text = useStore(draft);
  const own = useRef<HTMLTextAreaElement>(null);
  const input = field ?? own;
  useLayoutEffect(() => {
    const area = input.current;
    if (!area) return;
    const style = getComputedStyle(area);
    const line = parseFloat(style.lineHeight) || 20;
    const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    area.style.height = 'auto';
    const { height, scrolls } = composerHeight(area.scrollHeight, line, padding);
    area.style.height = `${height}px`;
    area.style.overflowY = scrolls ? 'auto' : 'hidden';
  }, [text, input]);
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        onSend();
      }}
    >
      {children}
      <textarea
        ref={input}
        className="composer__input"
        aria-label={t(($) => $.sidebar.message)}
        placeholder={ended ? t(($) => $.sidebar.ended) : t(($) => $.sidebar.placeholder)}
        rows={1}
        autoComplete={autoComplete}
        maxLength={4000}
        value={text}
        disabled={!writable}
        onChange={(e) => {
          draft.set(e.target.value);
          onEdit();
        }}
        onPaste={onPaste}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <IconButton
        label={t(($) => $.sidebar.send)}
        type="submit"
        className="composer__send"
        disabled={(!text.trim() && !laden) || sending || !writable}
      >
        <Send size={20} />
      </IconButton>
    </form>
  );
}
