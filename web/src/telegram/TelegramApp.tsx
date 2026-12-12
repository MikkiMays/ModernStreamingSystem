import { Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { ApiError } from '../api/client';
import type { Admission } from '../api/types';
import { retryCatalog } from '../core/cinema/reach';
import { failureText } from '../core/failure';
import { alreadyInMeeting, type ElsewhereMeeting } from '../core/identity';
import type { Meeting } from '../core/meeting';
import { readPreferences } from '../core/preferences';
import { Button } from '../ui/kit';
import { lazyPart } from '../ui/lazy-part';
import { BootGate } from '../ui/loader/BootGate';
import { bootPending, FullscreenLoader } from '../ui/loader';
import { MaintenancePage, useMaintenance } from '../ui/MaintenancePage';
import { TelegramApi, type TelegramPlace } from './api';
import { Elsewhere, Refused } from './Errors';
import { CreateMeeting, NoMeeting, OpenFromChat } from './Place';
import { Screen } from './Screen';
import type { TelegramShell } from './sdk';

const MeetingView = lazyPart(() =>
  import('../ui/MeetingView').then((module) => ({ default: module.MeetingView })),
);
const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30000, retry: 1, refetchOnWindowFocus: false } },
});
// Кинозал сам не повторяет ни отказ недоступной площадки, ни вышедший срок (R112), как в приложении.
queryClient.setQueryDefaults(['cinema'], { retry: retryCatalog });

/**
 * Сколько «Выйти» ждёт ответа ядра на уход, прежде чем закрыть Mini App: Telegram закрывает WebView вместе с запросами
 * страницы, и без ожидания человек оставался бы во встрече до обрыва сокета. Дольше держать человека нельзя — запрос
 * ухода всё равно идёт с `keepalive` (`RoomApi.command`).
 */
const LEAVE_WAIT_MS = 1500;

/** Вход во встречу места: служба отвечает пропуском; `leave` — встреча, из которой ядро выведет. */
type Entry = (leave?: string) => Promise<Admission>;

/** Создание встречи: место и название, с которым её просили создать, — к ним возвращает отказ ядра (L8). */
interface Draft {
  place: TelegramPlace;
  title?: string;
}

type Step =
  | { kind: 'opening' }
  | { kind: 'lobby' }
  /** `title` и `error` — после отказа ядра: введённое название и сам отказ под полем. */
  | { kind: 'create'; place: TelegramPlace; title?: string; error?: string }
  | { kind: 'empty'; place: TelegramPlace }
  | { kind: 'elsewhere'; other: ElsewhereMeeting; entry: Entry; draft?: Draft }
  | { kind: 'refused'; code: string; message: string; retry: () => void }
  | { kind: 'resume' }
  | { kind: 'room'; meeting: Meeting };

/**
 * Отказ ядра при создании, который человек исправит сам (L8): 4xx ядра — например, `400 TITLE_INVALID`, — кроме
 * «слишком часто» (429) и «вы уже в другой встрече». С ним — назад к полю с введённым названием, а не «Повторить» с
 * тем же названием по кругу. Отказы службы (`TG_*`) — своими экранами, 429 и 5xx — «Повторить».
 */
function correctable(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    !error.code.startsWith('TG_') &&
    error.code !== 'ALREADY_IN_MEETING' &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  );
}

/**
 * Mini App Telegram (`tg.html`, шаг 3): дверь беседы → `initData` службе → встреча места.
 *
 * Служба проверяет подпись Telegram и членство и отвечает, кто человек, какое место и есть ли у него встреча
 * (`telegram/api.ts`). Есть — сразу вход через службу и встреча на весь экран (`MeetingView`), микрофон и камера
 * выключены (§7.2: разрешение — по первому нажатию). Нет — админ создаёт её в один шаг, участник видит «встречи
 * пока нет». Отказы и «вы уже в другой встрече» — экранами, не алертами.
 *
 * Профиля устройства здесь нет вовсе (`reports.ts`): вход — личностью через службу, «недавних» и избранного у
 * встречи беседы нет, и вернуться в неё после обрыва можно только снова через службу (`TelegramMeeting.rejoin`).
 * Пока идёт первый запрос, на экране статичная загрузка `tg.html`.
 */
export function TelegramApp({ shell }: { shell: TelegramShell | null }) {
  return (
    <QueryClientProvider client={queryClient}>
      {shell ? <MiniApp shell={shell} /> : <Outside />}
    </QueryClientProvider>
  );
}

function MiniApp({ shell }: { shell: TelegramShell }) {
  const { t } = useTranslation();
  // Клиент службы — один на страницу: в нём, в памяти, живёт сессия службы.
  const [api] = useState(() => new TelegramApi(shell.initData));
  const [step, setStep] = useState<Step>({ kind: 'opening' });
  // Тему ведёт Telegram (L2): схему и цвета у корня ставит оболочка, встреча только следует за ней — и когда ночной
  // режим переключили посреди встречи. Выбора темы у встречи беседы нет, `data-theme` Mini App не пишет.
  const theme = useSyncExternalStore(shell.onTheme, shell.theme);
  // Сессия службы продлевается, пока страница открыта (M1): экран места и встреча живут дольше её 12 часов.
  useEffect(() => api.keepFresh(), [api]);

  const refuse = useCallback(
    (error: unknown, retry: () => void) => {
      shell.haptic('error');
      setStep({
        kind: 'refused',
        code: error instanceof ApiError ? error.code : '',
        message: failureText(error, 'telegram'),
        retry,
      });
    },
    [shell],
  );

  /**
   * Войти пропуском службы во встречу — с выключенными микрофоном и камерой и без профиля устройства. `draft` — вход
   * создаёт встречу: отказ ядра, который человек исправит сам, возвращает к полю названия.
   */
  const admit = useCallback(
    async (entry: Entry, leave?: string, draft?: Draft): Promise<void> => {
      try {
        const admission = await entry(leave);
        // Метка «этот вход уже кончился» прежнего входа (`Meeting.end`) не должна закрыть новый с порога.
        sessionStorage.removeItem(`cord:ended:${admission.roomId}`);
        const { Meeting } = await import('../core/meeting');
        const meeting = new Meeting(
          admission,
          { ...readPreferences().devices, micOn: false, cameraOn: false },
          { mode: 'telegram', rejoin: (away) => api.enter(away) },
        );
        shell.haptic('success');
        shell.confirmClosing(true);
        setStep({ kind: 'room', meeting });
      } catch (error) {
        const other = alreadyInMeeting(error);
        if (other) {
          shell.haptic('error');
          setStep({ kind: 'elsewhere', other, entry, draft });
          return;
        }
        if (draft && correctable(error)) {
          shell.haptic('error');
          setStep({ kind: 'create', ...draft, error: failureText(error, 'telegram') });
          return;
        }
        refuse(error, () => {
          setStep({ kind: 'opening' });
          void admit(entry, leave, draft);
        });
      }
    },
    [api, shell, refuse],
  );

  /** Дверь: спросить службу о месте и пойти туда, куда она ведёт. */
  const open = useCallback(async (): Promise<void> => {
    setStep({ kind: 'opening' });
    try {
      const welcome = await api.open();
      if (!welcome.place) setStep({ kind: 'lobby' });
      else if (welcome.meeting) await admit((leave) => api.enter(leave));
      else if (welcome.role === 'admin') setStep({ kind: 'create', place: welcome.place });
      else setStep({ kind: 'empty', place: welcome.place });
    } catch (error) {
      refuse(error, () => void open());
    }
  }, [api, admit, refuse]);

  useEffect(() => {
    void open();
  }, [open]);

  /*
    Работы кончились (R194): во встречу сам не входит — телефон мог лежать на столе весь час. Встреча, которую
    они завершили, остаётся своим экраном конца, остальное предлагает войти.
  */
  const closed = useMaintenance(() => {
    if (step.kind !== 'room') setStep({ kind: 'resume' });
  });

  const close = () => {
    if (step.kind === 'room') step.meeting.dispose();
    shell.confirmClosing(false);
    shell.back(null);
    shell.close();
  };
  /** «Выйти» из встречи: закрыть Mini App, когда ядро приняло уход, но не позже чем через `LEAVE_WAIT_MS`. */
  const leave = (left: Promise<void>) => {
    // Вопрос при закрытии снят сразу: свайп во время ожидания не спросит «уйти?» у того, кто уже уходит.
    shell.confirmClosing(false);
    shell.back(null);
    const ceiling = new Promise<void>((resolve) => setTimeout(resolve, LEAVE_WAIT_MS));
    void Promise.race([left.catch(() => {}), ceiling]).then(close);
  };
  /** Вернуться после конца встречи (обрыв дольше окна восстановления, вывели, закрыли) — снова через службу. */
  const comeback = (meeting: Meeting) => {
    const rejoin = meeting.context?.rejoin;
    meeting.dispose();
    shell.confirmClosing(false);
    shell.back(null);
    setStep({ kind: 'opening' });
    if (rejoin) void admit(rejoin);
    else void open();
  };
  /** Кнопка «Назад» Telegram закрывает открытую панель встречи; без панели её нет. */
  const backTarget = useCallback(
    (panel: (() => void) | null) =>
      shell.back(
        panel
          ? () => {
              shell.haptic('tap');
              panel();
            }
          : null,
      ),
    [shell],
  );

  if (closed && step.kind !== 'room')
    return (
      <>
        <MaintenancePage state={closed} />
        <BootGate />
      </>
    );
  switch (step.kind) {
    case 'opening':
      // Первый запрос идёт под статичной загрузкой `tg.html`; дальше — та же сцена загрузки, уже из React.
      return bootPending() ? null : <FullscreenLoader ready={false} label={t(($) => $.telegram.entering)} />;
    case 'lobby':
      return <OpenFromChat onClose={close} />;
    case 'create':
      return (
        <CreateMeeting
          place={step.place}
          title={step.title}
          error={step.error}
          onCreate={(title) =>
            admit((leave) => api.createMeeting(title, leave), undefined, { place: step.place, title })
          }
        />
      );
    case 'empty':
      return <NoMeeting place={step.place} onRefresh={() => void open()} onClose={close} />;
    case 'elsewhere':
      return (
        <Elsewhere
          title={step.other.title}
          onMove={() => {
            setStep({ kind: 'opening' });
            void admit(step.entry, step.other.roomId, step.draft);
          }}
          onClose={close}
        />
      );
    case 'refused':
      return (
        <Refused
          code={step.code}
          message={step.message}
          onRetry={step.retry}
          onReopen={() => void open()}
          onClose={close}
        />
      );
    case 'resume':
      return (
        <Screen title={t(($) => $.maintenance.over)}>
          <Button variant="primary" size="lg" icon={<RotateCcw />} onClick={() => void open()}>
            {t(($) => $.telegram.actions.enter)}
          </Button>
        </Screen>
      );
    case 'room':
      return (
        <Suspense fallback={null}>
          <MeetingView
            meeting={step.meeting}
            onHome={close}
            onLeave={leave}
            onReturn={() => comeback(step.meeting)}
            theme={theme}
            onBackTarget={backTarget}
          />
          {closed && <MaintenancePage state={closed} />}
          <BootGate />
        </Suspense>
      );
  }
}

/** Страница открыта не из Telegram: объяснить, откуда она открывается, и дать дорогу в Cord. */
function Outside() {
  const { t } = useTranslation();
  return (
    <Screen title={t(($) => $.telegram.outside.title)} body={t(($) => $.telegram.outside.body)}>
      <a className="ui-button ui-button--primary ui-button--lg" href="/">
        {t(($) => $.telegram.outside.home)}
      </a>
    </Screen>
  );
}
