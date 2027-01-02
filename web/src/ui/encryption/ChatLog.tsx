import { Lock } from 'lucide-react';
import { Fragment, memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatRow, ChatView } from '../../core/chat-view';
import type { Meeting } from '../../core/meeting';
import { verifies } from '../../core/meeting-encryption';
import { MessageMeta, MessageText } from '../ChatMessage';
import { Button } from '../kit';
import { page } from '../lazy-part';
import { useStore, useStoreValue } from '../primitives';
import { linesOf, startOf } from './chat-lines';
import { useKeptPlace } from './kept-place';
import { Phrase } from './names';
import { SealedFile } from './SealedFile';
import { UnverifiedMark } from './TileNote';

/** Столько последних строк рисуется сразу и столько прибавляется сверху: сотня разом держала бы страницу дольше 50 мс. */
const SHOWN = 30;
/** Сказанное раньше — уже не новость: диктору его не читают. */
const NEWS_MS = 15_000;

/** Связка ещё не поднялась. */
const NOTHING: ChatView = { rows: [], earlier: 'none', before: null };

type Copy = (text: string) => void;

/** Переписка шифрованной встречи (`meeting.chat`). `sent` растёт с каждым отправленным: своё человек хочет увидеть. */
export function ChatLog({
  meeting,
  sent,
  ended,
  files,
  door,
  onCopy,
}: {
  meeting: Meeting;
  sent: number;
  ended: boolean;
  /** Отправляют ли здесь файлы. */
  files: boolean;
  /** Человек за дверью: файлов ему уже не скачать. */
  door: boolean;
  onCopy: Copy;
}) {
  const { t } = useTranslation();
  const view = useStore(meeting.chat) ?? NOTHING;
  const checks = useStoreValue(meeting.encryption, (state) => !!state && verifies(state));
  /** С какой строки показано: её время. `null` — последние {@link SHOWN}. */
  const [top, setTop] = useState<number | null>(null);
  const [opened] = useState(() => meeting.serverNow());
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { note, toEnd } = useKeptPlace(box, list);
  useEffect(() => {
    if (sent) toEnd();
  }, [sent, toEnd]);

  const { rows, before } = view;
  const from = startOf(rows, top, SHOWN);
  const reveal = useCallback(() => setTop(rows[Math.max(0, from - SHOWN)]!.at), [rows, from]);
  // Над показанным всегда есть ещё экран: и пока человек поднимается, и когда экран высок, а сообщения коротки.
  const rise = useCallback(() => {
    const now = box.current;
    if (now && from > 0 && now.scrollTop < now.clientHeight) reveal();
  }, [reveal, from]);
  useEffect(() => {
    // Отдельной задачей: сначала человек видит первые строки.
    const later = setTimeout(rise);
    return () => clearTimeout(later);
  }, [rise]);
  const earlier = () => {
    // Всё прочитанное уже на экране, и страница, за которой пошли, встанет туда же.
    setTop(-Infinity);
    void meeting.earlier();
  };
  const past = from > 0 ? 'more' : view.earlier;
  const empty = !rows.length && past === 'none';

  return (
    <div
      className="messages sealed-log"
      ref={box}
      tabIndex={-1}
      onScroll={() => {
        note();
        rise();
      }}
      aria-label={t(($) => $.sidebar.log)}
      role="log"
      aria-live="polite"
    >
      <Past
        state={past}
        onPress={from > 0 ? reveal : earlier}
        onGone={() => box.current?.focus({ preventScroll: true })}
      />
      {before && from === 0 && (
        <p className="sealed-log__note" aria-live="off">
          {before.why === 'code'
            ? t(($) => $.encryption.chat.before.code, { count: before.count })
            : t(($) => $.encryption.chat.before.nobody)}
        </p>
      )}
      {empty && (
        <div className="chat-empty encryption-chat-off" aria-live="off">
          <Lock size={24} aria-hidden="true" />
          <strong>
            {files ? t(($) => $.encryption.chat.empty.withFiles) : t(($) => $.encryption.chat.empty.title)}
          </strong>
          {/* После конца обещать, что будет в конце, поздно. */}
          {!ended && <p>{t(($) => $.encryption.chat.empty.text)}</p>}
        </div>
      )}
      <div ref={list}>
        {linesOf(rows, from).map((line) =>
          line.kind === 'lost' ? (
            <p className="sealed-log__note" aria-live="off" key={`lost ${line.id}`}>
              {t(($) => $.encryption.chat.unreadable, { count: line.count })}
            </p>
          ) : (
            <Row
              key={line.row.id}
              row={line.row}
              checks={checks}
              opened={opened}
              meeting={meeting}
              door={door}
              onCopy={onCopy}
            />
          ),
        )}
      </div>
    </div>
  );
}

/**
 * «Показать раньше» и чем это кончилось. Кнопка одна на всё время: нажавший с клавиатуры остаётся на ней, а не теряет
 * место, пока страница едет. Прежнего больше нет — курсор переходит в саму переписку (`onGone`).
 */
function Past({
  state,
  onPress,
  onGone,
}: {
  state: ChatView['earlier'];
  onPress: () => void;
  onGone: () => void;
}) {
  const { t } = useTranslation();
  const button = useRef<HTMLButtonElement>(null);
  const held = useRef(false);
  const gone = useRef(onGone);
  useEffect(() => {
    gone.current = onGone;
  });
  const shown = state !== 'none';
  useEffect(() => {
    if (!shown && held.current) gone.current();
    held.current = false;
  }, [shown]);
  if (!shown) return null;
  const loading = state === 'loading';
  return (
    <div className="sealed-log__past" aria-live="off">
      <Button
        ref={button}
        size="sm"
        variant="quiet"
        aria-disabled={loading || undefined}
        onClick={loading ? undefined : onPress}
        onFocus={() => void (held.current = true)}
        onBlur={() => void (held.current = false)}
      >
        {loading
          ? t(($) => $.encryption.chat.loading)
          : state === 'failed'
            ? t(($) => $.encryption.chat.retry)
            : t(($) => $.encryption.chat.earlier)}
      </Button>
    </div>
  );
}

/**
 * Строка переписки. Не изменилась она — не перерисовывается: связка отдаёт тот же предмет.
 *
 * Диктору сообщение читается один раз — когда открылось, и только если это новость: не было здесь при открытии панели и
 * сказано только что. Открывшееся встаёт новым узлом: о новых узлах области диктор говорит, а перемену слов в прежнем
 * может и пропустить.
 */
const Row = memo(function Row({
  row,
  checks,
  opened,
  meeting,
  door,
  onCopy,
}: {
  row: ChatRow;
  /** Есть ли чем проверить, кто как вошёл. */
  checks: boolean;
  /** Когда открыли панель. */
  opened: number;
  meeting: Pick<Meeting, 'serverNow' | 'saves' | 'save'>;
  door: boolean;
  onCopy: Copy;
}) {
  const { t } = useTranslation();
  const [past] = useState(() => row.at < opened || meeting.serverNow() - row.at > NEWS_MS);
  const name = row.name ?? t(($) => $.encryption.name.empty);
  if (row.kind === 'gap')
    return (
      <p className="sealed-log__note" aria-live={past ? 'off' : undefined}>
        <Phrase
          text={(slots) => t(($) => $.encryption.chat.gap, { ...slots, count: row.count })}
          parts={{ name: { name } }}
        />
      </p>
    );
  const { own, linked, at, body } = row;
  return (
    <div
      className={own ? 'message own' : 'message'}
      aria-live={past || body.state === 'opening' ? 'off' : undefined}
    >
      <Fragment key={body.state}>
        <MessageMeta name={<bdi>{name}</bdi>} at={at}>
          {checks && !own && linked === false && <UnverifiedMark />}
        </MessageMeta>
        {body.state === 'text' ? (
          <MessageText text={body.text} onCopy={onCopy} />
        ) : body.state === 'file' ? (
          <SealedFile meeting={meeting} id={row.id} body={body} door={door} />
        ) : (
          <Quiet
            action={
              body.state === 'newer' && (
                <Button size="sm" onClick={() => page.reload()}>
                  {t(($) => $.encryption.chat.update)}
                </Button>
              )
            }
          >
            {body.state === 'newer' ? t(($) => $.encryption.chat.newer) : t(($) => $.encryption.chat.opening)}
          </Quiet>
        )}
      </Fragment>
    </div>
  );
});

/** Пузырь без текста: его ещё нет или эта страница его не покажет. */
function Quiet({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="message-body sealed-log__quiet">
      <p>{children}</p>
      {action}
    </div>
  );
}
