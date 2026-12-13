import { Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CircleCheck, RotateCcw, X } from 'lucide-react';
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
import { TelegramApi, type TelegramPlace, type TelegramWelcome } from './api';
import { Elsewhere, Refused } from './Errors';
import { Hub } from './hub/Hub';
import { CreateMeeting, NoMeeting, OpenFromChat } from './Place';
import { Screen, ScreenIcon } from './Screen';
import type { TelegramShell } from './sdk';

const MeetingView = lazyPart(() =>
  import('../ui/MeetingView').then((module) => ({ default: module.MeetingView })),
);
/** Запросы Mini App — свои на каждый запуск (в Telegram он один на страницу): хаб и встреча не делят кэш с прежним. */
function telegramQueries(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000, retry: 1, refetchOnWindowFocus: false } },
  });
  // Кинозал сам не повторяет ни отказ недоступной площадки, ни вышедший срок (R112), как в приложении.
  client.setQueryDefaults(['cinema'], { retry: retryCatalog });
  return client;
}

/**
 * Сколько «Выйти» ждёт ответа ядра на уход, прежде чем закрыть Mini App: Telegram закрывает WebView вместе с запросами
 * страницы, и без ожидания человек оставался бы во встрече до обрыва сокета. Дольше держать человека нельзя — запрос
 * ухода всё равно идёт с `keepalive` (`RoomApi.command`).
 */
const LEAVE_WAIT_MS = 1500;

/** Вход во встречу места: служба отвечает пропуском; `leave` — встреча, из которой ядро выведет. */
type Entry = (leave?: string) => Promise<Admission>;

type Step =
  | { kind: 'opening' }
  | { kind: 'lobby' }
  | { kind: 'hub' }
  | { kind: 'create'; place: TelegramPlace }
  | { kind: 'empty'; place: TelegramPlace }
  | { kind: 'elsewhere'; other: ElsewhereMeeting; entry: Entry }
  /**
   * `whole` — отказ всего Mini App, а не места: хаб не открылся или сеанс закончился (новой сессии не выйти и у хаба).
   * «Закрыть» тогда закрывает Mini App, как у двери.
   */
  | { kind: 'refused'; code: string; message: string; retry: () => void; whole?: boolean }
  | { kind: 'resume' }
  | { kind: 'room'; meeting: Meeting }
  /** «Удалить мои данные» в профиле хаба удалось: сессий у человека больше нет, остаётся закрыть Mini App. */
  | { kind: 'erased' };

/**
 * Экраны места: открытое из хаба, на них «Закрыть» и «Назад» Telegram ведут в хаб. Сюда же — «Технические работы
 * закончились» (Ruling 27(4)): работы могли застать человека на экране места, и из хаба дорога назад нужна и после них.
 */
const placeScreen = (step: Step) =>
  step.kind === 'create' ||
  step.kind === 'empty' ||
  step.kind === 'elsewhere' ||
  step.kind === 'resume' ||
  (step.kind === 'refused' && !step.whole);

/**
 * Mini App Telegram (`tg.html`, шаг 3): дверь беседы → `initData` службе → встреча места. Открыт из лички бота и
 * человеку открыт хаб (шаг 5, `welcome.hub`) — хаб (`hub/Hub.tsx`): место из него открывается той же развилкой, что
 * дверь, а «Закрыть», «Выйти» и «Назад» Telegram на экранах места возвращают в хаб, не закрывая Mini App.
 *
 * Служба проверяет подпись Telegram и членство и отвечает, кто человек, какое место и есть ли у него встреча
 * (`telegram/api.ts`). Есть — сразу вход через службу и встреча на весь экран (`MeetingView`), микрофон и камера
 * выключены (§7.2: разрешение — по первому нажатию). Нет — админ создаёт её одной кнопкой (название — беседы или
 * темы, его ставит служба), участник видит «встречи пока нет». Отказы, в том числе отказ создания, и «вы уже в
 * другой встрече» — экранами, не алертами.
 *
 * Профиля устройства здесь нет вовсе (`reports.ts`): вход — личностью через службу, «недавних» и избранного у
 * встречи беседы нет, и вернуться в неё после обрыва можно только снова через службу (`TelegramMeeting.rejoin`).
 * Пока идёт первый запрос, на экране статичная загрузка `tg.html`.
 */
export function TelegramApp({ shell }: { shell: TelegramShell | null }) {
  const [queryClient] = useState(telegramQueries);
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
  // Mini App открыл хаб (шаг 5): экраны места и встреча возвращают в него, а не закрывают Mini App.
  const [hubMode, setHubMode] = useState(false);
  // Тему ведёт Telegram (L2): схему и цвета у корня ставит оболочка, встреча только следует за ней — и когда ночной
  // режим переключили посреди встречи. Выбора темы у встречи беседы нет, `data-theme` Mini App не пишет.
  const theme = useSyncExternalStore(shell.onTheme, shell.theme);
  // Сессия службы продлевается, пока страница открыта (M1): экран места и встреча живут дольше её 12 часов.
  useEffect(() => api.keepFresh(), [api]);

  const refuse = useCallback(
    (error: unknown, retry: () => void, hub = false) => {
      shell.haptic('error');
      const code = error instanceof ApiError ? error.code : '';
      setStep({
        kind: 'refused',
        code,
        message: failureText(error, 'telegram'),
        retry,
        whole: hub || code === 'TG_SESSION' || code === 'TG_INIT_DATA',
      });
    },
    [shell],
  );

  /**
   * Войти пропуском службы во встречу — с выключенными микрофоном и камерой и без профиля устройства. Создание — тот
   * же вход: отказ любого из них — экран отказа, «Повторить» повторяет то же действие.
   */
  const admit = useCallback(
    async (entry: Entry, leave?: string): Promise<void> => {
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
          setStep({ kind: 'elsewhere', other, entry });
          return;
        }
        refuse(error, () => {
          setStep({ kind: 'opening' });
          void admit(entry, leave);
        });
      }
    },
    [api, shell, refuse],
  );

  /** Место ответило: встреча — вход, админ — создание, участник — «Встречи пока нет». Без места — хаб или лобби. */
  const arrive = useCallback(
    async (welcome: TelegramWelcome): Promise<void> => {
      if (!welcome.place) {
        if (welcome.hub) setHubMode(true);
        setStep({ kind: welcome.hub ? 'hub' : 'lobby' });
      } else if (welcome.meeting) await admit((leave) => api.enter(leave));
      else if (welcome.role === 'admin') setStep({ kind: 'create', place: welcome.place });
      else setStep({ kind: 'empty', place: welcome.place });
    },
    [api, admit],
  );

  /** Дверь: спросить службу о месте и пойти туда, куда она ведёт. */
  const open = useCallback(async (): Promise<void> => {
    setStep({ kind: 'opening' });
    try {
      await arrive(await api.open());
    } catch (error) {
      refuse(error, () => void open());
    }
  }, [api, arrive, refuse]);

  /** Хаб: открыть место (`app/place {place}` по сессии хаба) — дальше та же развилка, что у двери. */
  const openPlace = useCallback(
    async (place: string): Promise<void> => {
      setStep({ kind: 'opening' });
      try {
        await arrive(await api.openAt(place));
      } catch (error) {
        refuse(error, () => void openPlace(place));
      }
    },
    [api, arrive, refuse],
  );

  /** Назад в хаб: вопрос при закрытии снят, кнопки «Назад» нет, сессия места забыта. */
  const home = useCallback(() => {
    shell.confirmClosing(false);
    shell.back(null);
    api.leavePlace();
    setStep({ kind: 'hub' });
  }, [api, shell]);

  // На экранах места, открытого из хаба, кнопка «Назад» Telegram ведёт в хаб; в самом хабе её нет — вкладки равны.
  const backHome = hubMode && placeScreen(step);
  useEffect(() => {
    if (!backHome) return;
    shell.back(() => {
      shell.haptic('tap');
      home();
    });
    return () => shell.back(null);
  }, [backHome, home, shell]);

  useEffect(() => {
    void open();
  }, [open]);

  /*
    Работы кончились (R194): во встречу сам не входит — телефон мог лежать на столе весь час. Встреча, которую
    они завершили, остаётся своим экраном конца, остальное предлагает войти.
  */
  const closed = useMaintenance(() => {
    // Хаб после работ продолжает опрос сам — ему кнопка «Войти во встречу» не нужна. После «Удалить мои данные» входить
    // некому: сессии отозваны, и итог остаётся на экране.
    if (step.kind !== 'room' && step.kind !== 'hub' && step.kind !== 'erased') setStep({ kind: 'resume' });
  });

  /**
   * «Закрыть»: закрыть Mini App. Открыт хаб — экран места и встреча возвращают в него (встреча освобождена); отказ
   * всего Mini App (хаб не открылся, сеанс закончился) закрывает Mini App, как у двери.
   */
  const close = () => {
    if (step.kind === 'room') step.meeting.dispose();
    if (hubMode && !(step.kind === 'refused' && step.whole)) return home();
    shell.confirmClosing(false);
    shell.back(null);
    shell.close();
  };
  /**
   * «Выйти» из встречи: закрыть Mini App (из хаба — вернуться в него), когда ядро приняло уход, но не позже чем через
   * `LEAVE_WAIT_MS`.
   */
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
  /** Данные стёрты: Mini App закрывается совсем — хаба у человека больше нет, его сессия отозвана. */
  const closeErased = () => {
    shell.confirmClosing(false);
    shell.back(null);
    shell.close();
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
    case 'hub':
      return (
        <Hub
          api={api}
          shell={shell}
          onOpenPlace={(place) => void openPlace(place)}
          onFailed={(error, retry) =>
            refuse(
              error,
              () => {
                retry();
                setStep({ kind: 'hub' });
              },
              true,
            )
          }
          onErased={() => {
            shell.haptic('success');
            setStep({ kind: 'erased' });
          }}
        />
      );
    case 'create':
      return (
        <CreateMeeting
          place={step.place}
          onCreate={() => admit((leave) => api.createMeeting(leave))}
          onClose={hubMode ? close : undefined}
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
            void admit(step.entry, step.other.roomId);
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
          {/* Место было открыто из хаба — назад в хаб, как с прочих экранов места; у двери беседы — как было. */}
          {hubMode && (
            <Button size="lg" icon={<X />} onClick={close}>
              {t(($) => $.common.close)}
            </Button>
          )}
        </Screen>
      );
    case 'erased':
      return (
        <Screen
          mark={
            <ScreenIcon>
              <CircleCheck size={24} />
            </ScreenIcon>
          }
          title={t(($) => $.telegram.hub.profile.erase.done.title)}
          body={t(($) => $.telegram.hub.profile.erase.done.body)}
        >
          <Button variant="primary" size="lg" icon={<X />} onClick={closeErased}>
            {t(($) => $.common.close)}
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
