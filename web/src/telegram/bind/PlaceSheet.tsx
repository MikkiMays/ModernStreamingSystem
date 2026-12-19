import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Check,
  Hash,
  LoaderCircle,
  Pin,
  PinOff,
  Replace,
  RotateCw,
  Ticket,
  TriangleAlert,
  Unlink,
} from 'lucide-react';
import { ApiError } from '../../api/client';
import { failureText } from '../../core/failure';
import type { TelegramLinkApi, TelegramLinkStatus } from '../../core/telegram-link';
import { Button, Drawer } from '../../ui/kit';
import type { TelegramApi, TelegramPlace, TelegramPlaceMeeting, TelegramRole } from '../api';
import { PlaceSign, placeTitle } from '../Place';
import { boundLine } from './bound';
import { Topics } from './Topics';
import './bind.css';

type Data =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  /** Админ беседы — лист службы места (`GET app/places/current/meeting`). */
  | { kind: 'admin'; sheet: TelegramPlaceMeeting }
  /** Создатель встречи, не админ беседы, — по своему праву, пропуском комнаты (`GET rooms/{id}`, П-Ruling 5). */
  | { kind: 'owner'; status: TelegramLinkStatus };

type Busy = 'door' | 'unbind' | 'replace';

/** Уже отвязали (другой админ, создатель из Cord) — то же, чего и хотели. */
const alreadyUnbound = (error: unknown) => error instanceof ApiError && error.code === 'TG_NO_MEETING';

/**
 * Лист «Встреча беседы» (шаг 4б) — из шапки встречи, открытой местом беседы. Данные — по праву смотрящего
 * (П-Ruling 5):
 * - **админ беседы** — лист службы места: кто и когда привязал, «Темы» (у форума), «Вернуть кнопку в беседу» (рядом —
 *   «Кнопку в беседе удалили», если её удалили), «Сменить встречу» и «Отвязать»; Cord не может закреплять — строка,
 *   что сделать;
 * - **создатель встречи, не админ** — по пропуску комнаты: кто и когда и «Отвязать». Темы, дверь и смена встречи —
 *   ручки админа беседы, ему их нет.
 *
 * Опасное — вторым шагом в самом листе: вопрос с названием беседы или темы, `--danger` — только у подтверждения.
 * Отвязали (или сменили встречу) — `onUnbound`: Mini App выводит из встречи на экран места. «Темы» — второй страницей
 * листа: «Создать встречу» у темы без встречи и «Новая тема со встречей» (`onCreateIn` — место, где её создать).
 * «Больше не входить организатором из Telegram» здесь не предлагается вовсе (Ruling 7).
 *
 * Шаг 4б, волна 2: первой кнопкой — «Пригласить гостя» (`onInvite`): лист закрывается, Mini App открывает лист выдачи
 * пропусков. Пропуск выдаёт любой участник беседы — и админ, и создатель встречи.
 */
export function PlaceSheet({
  open,
  onOpenChange,
  api,
  link,
  role,
  place,
  now,
  onUnbound,
  onCreateIn,
  onInvite,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: Pick<TelegramApi, 'placeMeeting' | 'unbind' | 'restoreDoor' | 'topics' | 'newTopic'>;
  link: Pick<TelegramLinkApi, 'status' | 'unbind'>;
  role: TelegramRole;
  place: TelegramPlace;
  /** Часы встречи (мс эпохи): «13 декабря» — по ним, год — если не нынешний. */
  now: () => number;
  onUnbound: () => void;
  onCreateIn: (place: string) => Promise<void>;
  /** «Пригласить гостя»; нет — кнопки нет. */
  onInvite?: () => void;
}) {
  const { t } = useTranslation();
  const ask = useId();
  const [data, setData] = useState<Data>({ kind: 'loading' });
  const [page, setPage] = useState<'main' | 'topics'>('main');
  const [asking, setAsking] = useState<'unbind' | 'replace' | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState('');
  const [restored, setRestored] = useState(false);

  /** Лист по праву смотрящего; админ, которого разжаловали, — по праву создателя, если оно есть. */
  const load = async (): Promise<Data> => {
    if (role === 'admin')
      try {
        return { kind: 'admin', sheet: await api.placeMeeting() };
      } catch (problem) {
        if (!(problem instanceof ApiError && problem.code === 'TG_NOT_ADMIN')) throw problem;
      }
    return { kind: 'owner', status: await link.status() };
  };
  const reload = () =>
    load().then(setData, (problem: unknown) =>
      setData({ kind: 'failed', message: failureText(problem, 'telegram') }),
    );

  // Открыли лист — состояние заново: дверь могли удалить, встречу — отвязать в Cord.
  useEffect(() => {
    if (!open) return;
    setData({ kind: 'loading' });
    setPage('main');
    setAsking(null);
    setError('');
    setRestored(false);
    void reload();
  }, [open]);

  const run = async (what: Busy, job: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setError('');
    try {
      await job();
    } catch (problem) {
      setError(failureText(problem, 'telegram'));
    } finally {
      setBusy(null);
    }
  };

  const restore = () =>
    run('door', async () => {
      await api.restoreDoor();
      setRestored(true);
      await reload();
    });

  const unbind = (replace: boolean) =>
    run(replace ? 'replace' : 'unbind', async () => {
      try {
        if (data.kind === 'admin') await api.unbind(replace);
        else await link.unbind(data.kind === 'owner' ? (data.status.place?.id ?? place.id) : place.id);
      } catch (problem) {
        if (!alreadyUnbound(problem)) throw problem;
      }
      onUnbound();
    });

  const { name, chat } = placeTitle(t, place);
  // Вопрос называет то, от чего отвязывают: тему — по имени, тему без имени и беседу — названием беседы.
  const where = place.topicName ?? place.chatTitle;
  const question =
    asking === 'replace'
      ? place.topicName
        ? t(($) => $.telegram.sheet.replaceTopic, { name: where })
        : t(($) => $.telegram.sheet.replaceChat, { name: where })
      : place.topicName
        ? t(($) => $.telegram.connect.unbindTopic, { name: where })
        : t(($) => $.telegram.connect.unbindChat, { name: where });

  let body;
  if (page === 'topics')
    body = (
      <>
        <Button
          variant="quiet"
          size="sm"
          icon={<ArrowLeft />}
          className="tg-sheet__back"
          onClick={() => setPage('main')}
        >
          {t(($) => $.telegram.sheet.title)}
        </Button>
        <Topics api={api} mode="manage" onPlace={onCreateIn} />
      </>
    );
  else if (data.kind === 'loading')
    body = (
      <p className="tg-bind-note" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.telegram.connect.loading)}
      </p>
    );
  else if (data.kind === 'failed')
    body = (
      <>
        <p className="tg-bind-note tg-bind-note--error" role="alert">
          {data.message}
        </p>
        <Button
          icon={<RotateCw />}
          onClick={() => {
            setData({ kind: 'loading' });
            void reload();
          }}
        >
          {t(($) => $.telegram.connect.retry)}
        </Button>
      </>
    );
  else if (asking)
    body = (
      <section className="tg-sheet__ask" aria-labelledby={ask}>
        <h3 id={ask}>{question}</h3>
        <p>
          {asking === 'replace'
            ? t(($) => $.telegram.sheet.replaceText)
            : t(($) => $.telegram.connect.unbindText)}
        </p>
        <div className="tg-sheet__pair">
          <Button size="lg" disabled={!!busy} onClick={() => setAsking(null)}>
            {t(($) => $.common.cancel)}
          </Button>
          <Button
            variant="danger"
            size="lg"
            loading={busy === asking}
            onClick={() => void unbind(asking === 'replace')}
          >
            {asking === 'replace' ? t(($) => $.telegram.sheet.replace) : t(($) => $.telegram.connect.unbind)}
          </Button>
        </div>
        {error && (
          <p className="tg-bind-note tg-bind-note--error" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  else {
    const admin = data.kind === 'admin' ? data.sheet : null;
    const bound =
      data.kind === 'admin'
        ? { by: data.sheet.boundBy, at: data.sheet.boundAt, method: data.sheet.method }
        : data.status.bound;
    body = (
      <>
        <div className="tg-sheet__place">
          <PlaceSign place={place} size={48} />
          <span className="tg-sheet__text">
            <b>{name}</b>
            {chat && <small>{chat}</small>}
            {bound && <small className="tg-sheet__by">{boundLine(t, bound, now())}</small>}
          </span>
        </div>
        {admin?.door === 'lost' && (
          <p className="tg-sheet__warn">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>{t(($) => $.telegram.sheet.lost)}</span>
          </p>
        )}
        {admin && !admin.canPin && (
          <p className="tg-sheet__warn">
            <PinOff size={16} aria-hidden="true" />
            <span>{t(($) => $.telegram.sheet.noPin)}</span>
          </p>
        )}
        {restored && (
          <p className="tg-sheet__done" role="status">
            <Check size={16} aria-hidden="true" />
            {t(($) => $.telegram.sheet.restored)}
          </p>
        )}
        <div className="tg-sheet__actions">
          {onInvite && (
            <Button full size="lg" icon={<Ticket />} onClick={onInvite}>
              {t(($) => $.telegram.guests.invite)}
            </Button>
          )}
          {admin?.forum && (
            <Button full size="lg" icon={<Hash />} onClick={() => setPage('topics')}>
              {t(($) => $.telegram.sheet.topics)}
            </Button>
          )}
          {admin && (
            <Button full size="lg" icon={<Pin />} loading={busy === 'door'} onClick={() => void restore()}>
              {t(($) => $.telegram.sheet.restore)}
            </Button>
          )}
          <div className="tg-sheet__pair">
            {admin && (
              <Button size="lg" icon={<Replace />} onClick={() => setAsking('replace')}>
                {t(($) => $.telegram.sheet.replace)}
              </Button>
            )}
            <Button size="lg" icon={<Unlink />} onClick={() => setAsking('unbind')}>
              {t(($) => $.telegram.connect.unbind)}
            </Button>
          </div>
        </div>
        {error && (
          <p className="tg-bind-note tg-bind-note--error" role="alert">
            {error}
          </p>
        )}
      </>
    );
  }

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title={page === 'topics' ? t(($) => $.telegram.sheet.topics) : t(($) => $.telegram.sheet.title)}
      className="tg-sheet"
    >
      {body}
    </Drawer>
  );
}
