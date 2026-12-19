import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoaderCircle, MessageCircleQuestion, MessagesSquare, SearchX, X } from 'lucide-react';
import { ApiError } from '../../api/client';
import { failureText } from '../../core/failure';
import { Button } from '../../ui/kit';
import type { TelegramApi, TelegramChosen, TelegramWelcome } from '../api';
import { Screen, ScreenIcon } from '../Screen';
import type { TelegramShell } from '../sdk';
import { Topics } from './Topics';
import './bind.css';

/** Как часто спрашивать службу, увидел ли бот выбранную беседу, и сколько всего ждать. */
export const CHOSEN_EVERY_MS = 2_000;
export const CHOSEN_WAIT_MS = 120_000;

type View =
  | { kind: 'ask' }
  | { kind: 'waiting' }
  | { kind: 'topics' }
  /** Клиент не умеет выбирать беседу (старше 9.6, Desktop) или выбор закрыли. */
  | { kind: 'hint' }
  /** Две минуты бот не видел выбранной беседы. */
  | { kind: 'missed' };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Запуск по длинному коду (шаг 4б): камера телефона навелась на QR в Cord, и Telegram открыл Mini App с кодом. Беседы
 * в таком запуске нет — её выбирают здесь: «Выбрать беседу» → бот готовит кнопку `request_chat` (`chooseChat`) →
 * выбор беседы Telegram (`shell.requestChat`) → бот видит беседу (`chosen`, раз в 2 с до 2 минут) → место беседы
 * (`openAt`) → у форума — тема (`Topics`: известные, «Вся беседа», «Новая тема») → `onBind(место)`: привязка
 * способом `camera` и вход.
 *
 * Клиент выбирать беседу не умеет (или выбор закрыли) — запасной путь словами: открыть беседу и нажать «Открыть Cord»
 * там. Отказ службы — под кнопкой, экран остаётся.
 */
export function PickChat({
  api,
  shell,
  title,
  onOpen,
  onBind,
  onClose,
}: {
  api: Pick<TelegramApi, 'chooseChat' | 'chosen' | 'topics' | 'newTopic'>;
  shell: Pick<TelegramShell, 'requestChat' | 'haptic'>;
  /** Название встречи живого кода. */
  title: string;
  /** Открыть место беседы (`app/place {place}`) — Mini App запоминает его как место встречи. */
  onOpen: (place: string) => Promise<TelegramWelcome>;
  /** Привязать встречу кода к месту и войти; отказ, который остаётся здесь, — бросает. */
  onBind: (place: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>({ kind: 'ask' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Ушли с экрана (закрыли, вернулись в хаб) — опрос останавливается.
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  /** Бот увидел беседу: её место, затем тема или сразу привязка. */
  const arrived = async (ready: Extract<TelegramChosen, { state: 'ready' }>) => {
    await onOpen(ready.place);
    if (!alive.current) return;
    if (ready.forum) setView({ kind: 'topics' });
    else await onBind(ready.place);
  };

  /** Ждать, пока бот увидит выбранную беседу: сбой сети или службы — молча до следующего раза. */
  const wait = async (request: number): Promise<void> => {
    const until = Date.now() + CHOSEN_WAIT_MS;
    while (alive.current) {
      let answer: TelegramChosen | null = null;
      try {
        answer = await api.chosen(request);
      } catch (problem) {
        // Сеанс кончился — дальше ждать нечего; прочее — следующий опрос.
        if (problem instanceof ApiError && (problem.code === 'TG_SESSION' || problem.code === 'TG_INIT_DATA'))
          throw problem;
      }
      if (!alive.current) return;
      if (answer?.state === 'ready') return arrived(answer);
      if (Date.now() >= until) {
        shell.haptic('error');
        setView({ kind: 'missed' });
        return;
      }
      await pause(CHOSEN_EVERY_MS);
    }
  };

  const choose = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { button, request } = await api.chooseChat();
      if (!alive.current) return;
      if (!(await shell.requestChat(button))) {
        if (alive.current) setView({ kind: 'hint' });
        return;
      }
      if (!alive.current) return;
      setView({ kind: 'waiting' });
      await wait(request);
    } catch (problem) {
      if (!alive.current) return;
      shell.haptic('error');
      setError(failureText(problem, 'telegram'));
      setView((was) => (was.kind === 'topics' ? was : { kind: 'ask' }));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const question = t(($) => $.telegram.bind.pick.title, { title });
  const close = (
    <Button variant="secondary" size="lg" icon={<X />} onClick={onClose}>
      {t(($) => $.common.close)}
    </Button>
  );
  const failure = error && (
    <p className="tg-bind-note tg-bind-note--error" role="alert">
      {error}
    </p>
  );

  if (view.kind === 'waiting')
    return (
      <Screen
        mark={
          <ScreenIcon>
            <LoaderCircle size={24} className="spin" />
          </ScreenIcon>
        }
        title={t(($) => $.telegram.bind.pick.waiting)}
        body={t(($) => $.telegram.bind.pick.waitingBody)}
      >
        {close}
      </Screen>
    );
  if (view.kind === 'topics')
    return (
      <Screen title={question} body={t(($) => $.telegram.bind.pick.topics)}>
        <Topics api={api} mode="bind" onPlace={onBind} />
        {close}
      </Screen>
    );
  if (view.kind === 'hint' || view.kind === 'missed')
    return (
      <Screen
        mark={
          <ScreenIcon>
            {view.kind === 'hint' ? <MessageCircleQuestion size={24} /> : <SearchX size={24} />}
          </ScreenIcon>
        }
        title={
          view.kind === 'hint' ? t(($) => $.telegram.bind.pick.hint) : t(($) => $.telegram.bind.pick.missed)
        }
        body={
          view.kind === 'hint'
            ? t(($) => $.telegram.bind.pick.hintBody, { bind: t(($) => $.telegram.connect.existing) })
            : t(($) => $.telegram.bind.pick.missedBody)
        }
      >
        <Button
          variant="primary"
          size="lg"
          icon={<MessagesSquare />}
          loading={busy}
          onClick={() => void choose()}
        >
          {t(($) => $.telegram.bind.pick.choose)}
        </Button>
        {failure}
        {close}
      </Screen>
    );
  return (
    <Screen
      mark={
        <ScreenIcon>
          <MessagesSquare size={24} />
        </ScreenIcon>
      }
      title={question}
      body={t(($) => $.telegram.bind.pick.body)}
    >
      <Button
        variant="primary"
        size="lg"
        icon={<MessagesSquare />}
        loading={busy}
        onClick={() => void choose()}
      >
        {t(($) => $.telegram.bind.pick.choose)}
      </Button>
      {failure}
      {close}
    </Screen>
  );
}
