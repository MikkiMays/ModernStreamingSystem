import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CircleCheck, RotateCcw, X } from 'lucide-react';
import { ApiError } from '../api/client';
import type { Admission } from '../api/types';
import { retryCatalog } from '../core/cinema/reach';
import { failureText } from '../core/failure';
import { alreadyInMeeting, type ElsewhereMeeting } from '../core/identity';
import type { Meeting } from '../core/meeting';
import { towards, UNKNOWN, type Expectation } from '../core/meeting-mode';
import { serversFull, type FullWait } from '../core/servers-full';
import { readPreferences } from '../core/preferences';
import { TelegramLinkApi } from '../core/telegram-link';
import { wrongMeeting } from '../core/wrong-meeting';
import { t as translate } from '../i18n';
import { Button } from '../ui/kit';
import { lazyPart } from '../ui/lazy-part';
import { BootGate } from '../ui/loader/BootGate';
import { bootPending, FullscreenLoader } from '../ui/loader';
import { MaintenancePage, useMaintenance } from '../ui/MaintenancePage';
import { TelegramApi, type TelegramPlace, type TelegramRole, type TelegramWelcome } from './api';
import { InviteGuest } from './bind/InviteGuest';
import { PickChat } from './bind/Pick';
import { PlaceSheet } from './bind/PlaceSheet';
import { Redeem } from './bind/Redeem';
import { DeviceDoor, deviceCodeOf } from './DeviceDoor';
import { Elsewhere, Full, Refused, Taken } from './Errors';
import { Hub } from './hub/Hub';
import { CreateMeeting, NoMeeting, OpenFromChat } from './Place';
import { Screen, ScreenIcon } from './Screen';
import { isPhone, type TelegramShell } from './sdk';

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

/**
 * Отказы привязки, у которых свой экран (`Refused`): дальше ввод кода не поможет — сеанс кончился, человек больше не
 * админ или не в беседе, места нет. Прочие (код не подошёл, устарел, «слишком часто», служба не ответила) говорит
 * экран ввода под полем.
 */
const BIND_SCREENS = new Set([
  'TG_SESSION',
  'TG_INIT_DATA',
  'TG_NOT_MEMBER',
  'TG_NOT_ADMIN',
  'TG_PLACE_UNKNOWN',
  'TG_PLACE_GONE',
]);

/** Длинный код привязки, с которым Telegram открыл Mini App (`start_param` в `initData`). */
const startParam = (initData: string) => new URLSearchParams(initData).get('start_param');

type Step =
  | { kind: 'opening' }
  | { kind: 'lobby' }
  | { kind: 'hub' }
  | { kind: 'create'; place: TelegramPlace }
  /** «Привязать существующую» (шаг 4б): сканер QR и поле кода. */
  | { kind: 'redeem'; place: TelegramPlace }
  /** Привязка не вышла: у места уже есть встреча — «Открыть её». */
  | { kind: 'taken'; place: TelegramPlace }
  /** Запуск по длинному коду (камера телефона): куда привязать встречу `title`. */
  | { kind: 'pick'; title: string; code: string }
  | { kind: 'empty'; place: TelegramPlace }
  | { kind: 'elsewhere'; other: ElsewhereMeeting; entry: Entry }
  /** Все серверы заняты (Р-167): экран ждёт места и пробует сам; `trying` — попытка идёт. */
  | { kind: 'full'; wait: FullWait; entry: Entry; leave?: string; trying: boolean }
  /**
   * `whole` — отказ всего Mini App, а не места: хаб не открылся или сеанс закончился (новой сессии не выйти и у хаба).
   * «Закрыть» тогда закрывает Mini App, как у двери.
   */
  | { kind: 'refused'; code: string; title?: string; message: string; retry: () => void; whole?: boolean }
  | { kind: 'resume' }
  /** `here` — место встречи и роль в беседе: лист «Встреча беседы» (шаг 4б); нет — место неизвестно. */
  | { kind: 'room'; meeting: Meeting; here: { place: TelegramPlace; role: TelegramRole } | null }
  /** «Удалить мои данные» в профиле хаба удалось: сессий у человека больше нет, остаётся закрыть Mini App. */
  | { kind: 'erased' };

/**
 * Экраны места: открытое из хаба, на них «Закрыть» и «Назад» Telegram ведут в хаб. Сюда же — «Технические работы
 * закончились» (Ruling 27(4)): работы могли застать человека на экране места, и из хаба дорога назад нужна и после них.
 */
const placeScreen = (step: Step) =>
  step.kind === 'create' ||
  step.kind === 'taken' ||
  step.kind === 'pick' ||
  step.kind === 'empty' ||
  step.kind === 'elsewhere' ||
  step.kind === 'resume' ||
  // Пока попытка идёт, уходить некуда: впустят — и встреча откроется поверх хаба.
  (step.kind === 'full' && !step.trying) ||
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
      {shell ? <Door shell={shell} /> : <Outside />}
    </QueryClientProvider>
  );
}

/**
 * Куда ведёт запуск: ссылка кода входа приложения (`startapp=d…`, шаг 6.1) — вопрос о входе приложения, без сессии
 * службы и места; всё прочее — прежний поток места и хаба.
 */
function Door({ shell }: { shell: TelegramShell }) {
  const [code] = useState(() => deviceCodeOf(shell.initData));
  return code ? <DeviceDoor shell={shell} code={code} /> : <MiniApp shell={shell} />;
}

function MiniApp({ shell }: { shell: TelegramShell }) {
  const { t } = useTranslation();
  // Клиент службы — один на страницу: в нём, в памяти, живёт сессия службы.
  const [api] = useState(() => new TelegramApi(shell.initData));
  const [step, setStep] = useState<Step>({ kind: 'opening' });
  // Mini App открыл хаб (шаг 5): экраны места и встреча возвращают в него, а не закрывают Mini App.
  const [hubMode, setHubMode] = useState(false);
  // Лист «Встреча беседы» поверх встречи (шаг 4б): его открывает кнопка в шапке (`TelegramMeeting.place`).
  const [sheet, setSheet] = useState(false);
  // Лист «Пригласить гостя» (шаг 4б, волна 2): из списка людей (`TelegramMeeting.guests`) и из листа «Встреча беседы».
  const [guests, setGuests] = useState(false);
  /** Место последнего ответа места и роль в беседе — у встречи, в которую входят, для листа «Встреча беседы». */
  const where = useRef<{ place: TelegramPlace; role: TelegramRole } | null>(null);
  const remember = useCallback((welcome: TelegramWelcome): TelegramWelcome => {
    if (welcome.place && welcome.role) where.current = { place: welcome.place, role: welcome.role };
    return welcome;
  }, []);
  /** Кнопка «Назад» открытой панели встречи: лист закрылся — она снова её. */
  const panelBack = useRef<(() => void) | null>(null);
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

  /** Спросить место заново ({@link open}). */
  const reopen = useRef(() => {});
  /**
   * Войти пропуском службы во встречу — с выключенными микрофоном и камерой и без профиля устройства. Создание — тот
   * же вход: отказ любого из них — экран отказа, «Повторить» повторяет то же действие.
   *
   * `expect` — чего ждали от службы (Р-194): встречу знает только дверь, которой место её сейчас назвало. Дальше — ждали
   * свободный сервер, выходили из другой встречи, возвращались — беседу могли привязать к другой, и это не подмена.
   */
  const admit = useCallback(
    async (entry: Entry, expect: Expectation, leave?: string, again = false): Promise<void> => {
      try {
        const admission = await entry(leave);
        const wrong = wrongMeeting(admission, expect);
        if (wrong) {
          shell.haptic('error');
          const { title, message } = wrong;
          return setStep({ kind: 'refused', code: '', title, message, retry: () => reopen.current() });
        }
        // Метка «этот вход уже кончился» прежнего входа (`Meeting.end`) не должна закрыть новый с порога.
        sessionStorage.removeItem(`cord:ended:${admission.roomId}`);
        const { Meeting } = await import('../core/meeting');
        const here = where.current;
        const meeting = new Meeting(
          admission,
          { ...readPreferences().devices, micOn: false, cameraOn: false },
          {
            mode: 'telegram',
            rejoin: (away) => api.enter(away),
            // Лист «Встреча беседы» (шаг 4б): кому его показать — решает шапка (админ, создатель встречи). Гостевой
            // пропуск выдаёт любой участник беседы (волна 2) — нужна только сессия места.
            ...(here
              ? {
                  place: { role: here.role, open: () => setSheet(true) },
                  guests: { open: () => setGuests(true) },
                }
              : {}),
          },
        );
        shell.haptic('success');
        shell.confirmClosing(true);
        setSheet(false);
        setGuests(false);
        setStep({ kind: 'room', meeting, here });
      } catch (error) {
        const other = alreadyInMeeting(error);
        if (other) {
          shell.haptic('error');
          setStep({ kind: 'elsewhere', other, entry });
          return;
        }
        const wait = serversFull(error);
        if (wait) {
          // Повтор, которому снова отказали, — тот же экран с новым сроком: телефон ради него не вздрагивает.
          if (!again) shell.haptic('error');
          setStep({ kind: 'full', wait, entry, leave, trying: false });
          return;
        }
        refuse(error, () => {
          setStep({ kind: 'opening' });
          void admit(entry, UNKNOWN, leave);
        });
      }
    },
    [api, shell, refuse],
  );

  /**
   * Место ответило: встреча — вход, админ — создание или привязка, участник — «Встречи пока нет». Без места — хаб или
   * лобби; открыт ссылкой с длинным кодом (камера телефона, шаг 4б) — выбор беседы, а код не подошёл — «Код не
   * подошёл».
   */
  const arrive = useCallback(
    async (welcome: TelegramWelcome): Promise<void> => {
      remember(welcome);
      if (!welcome.place) {
        if (welcome.hub) setHubMode(true);
        const code = startParam(shell.initData);
        if (welcome.hub && welcome.link !== undefined) {
          if (welcome.link && code) setStep({ kind: 'pick', title: welcome.link.title, code });
          else
            refuse(
              new ApiError(
                404,
                'TG_CODE_INVALID',
                translate(($) => $.errors.TG_CODE_INVALID),
                {
                  code: 'TG_CODE_INVALID',
                },
              ),
              () => setStep({ kind: 'hub' }),
            );
          return;
        }
        setStep({ kind: welcome.hub ? 'hub' : 'lobby' });
      } else if (welcome.meeting) await admit((leave) => api.enter(leave), towards(welcome.meeting.roomId));
      else if (welcome.role === 'admin') setStep({ kind: 'create', place: welcome.place });
      else setStep({ kind: 'empty', place: welcome.place });
    },
    [api, admit, refuse, remember, shell],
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

  /**
   * Привязать к месту сессии встречу по коду (шаг 4б) и войти в неё. У места уже есть встреча — «Открыть её»;
   * отказ, после которого код не поможет, — его экран; прочий отказ бросается: его говорит экран ввода.
   */
  const redeem = useCallback(
    async (code: string, via?: 'qr' | 'camera'): Promise<void> => {
      try {
        await api.redeem(code, via);
      } catch (error) {
        const known = error instanceof ApiError ? error.code : '';
        if (known === 'TG_ALREADY_BOUND' && where.current) {
          shell.haptic('error');
          setStep({ kind: 'taken', place: where.current.place });
          return;
        }
        if (BIND_SCREENS.has(known)) {
          refuse(error, () => void open());
          return;
        }
        shell.haptic('error');
        throw error;
      }
      setStep({ kind: 'opening' });
      await admit((leave) => api.enter(leave), UNKNOWN);
    },
    [api, admit, open, refuse, shell],
  );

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
    // Место забыто вместе с его сессией: лист и привязка не возьмут прежнее.
    where.current = null;
    setStep({ kind: 'hub' });
  }, [api, shell]);

  // Экран кода: «Назад» Telegram — к выбору «Создать» или «Привязать существующую».
  const redeemAt = step.kind === 'redeem' ? step.place : null;
  useEffect(() => {
    if (!redeemAt) return;
    shell.back(() => {
      shell.haptic('tap');
      setStep({ kind: 'create', place: redeemAt });
    });
    return () => shell.back(null);
  }, [redeemAt, shell]);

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
    reopen.current = () => void open();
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
    if (rejoin) void admit(rejoin, UNKNOWN);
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
    (panel: (() => void) | null) => {
      panelBack.current = panel;
      shell.back(
        panel
          ? () => {
              shell.haptic('tap');
              panel();
            }
          : null,
      );
    },
    [shell],
  );
  // Открыт лист «Встреча беседы» или «Пригласить гостя» — «Назад» закрывает его; закрылся — снова панель встречи, если
  // она открыта.
  const layered = sheet || guests;
  useEffect(() => {
    if (!layered) return;
    shell.back(() => {
      shell.haptic('tap');
      setSheet(false);
      setGuests(false);
    });
    return () => backTarget(panelBack.current);
  }, [layered, shell, backTarget]);

  const meeting = step.kind === 'room' ? step.meeting : null;
  // Создатель встречи, не админ беседы, видит лист по своему праву — пропуском комнаты (П-Ruling 5).
  const link = useMemo(
    () => (meeting ? new TelegramLinkApi(meeting.admission.roomId, meeting.admission.credential) : null),
    [meeting],
  );
  /**
   * Встречу отвязали (или сменили) из листа: выйти из неё и на экран места — админ увидит «Создать встречу» и
   * «Привязать существующую». Ядро получает уход, как у «Выйти», не дольше `LEAVE_WAIT_MS`. Панели встречи больше
   * нет — закрытие листа не возвращает «Назад» к ней.
   */
  const toPlace = (left: Meeting) => {
    panelBack.current = null;
    setSheet(false);
    setGuests(false);
    shell.confirmClosing(false);
    shell.back(null);
    setStep({ kind: 'opening' });
    const ceiling = new Promise<void>((resolve) => setTimeout(resolve, LEAVE_WAIT_MS));
    void Promise.race([left.leave().catch(() => {}), ceiling]).then(() => {
      left.dispose();
      void open();
    });
  };
  /**
   * «Создать встречу» в другой теме из листа (шаг 4б): сессия того места, затем создание с выходом из этой встречи
   * (`leave` — ядро переведёт в новую одним шагом). Место не открылось — отказ остаётся в листе.
   */
  const createIn = async (from: Meeting, place: string) => {
    remember(await api.openAt(place));
    panelBack.current = null;
    setSheet(false);
    setGuests(false);
    from.dispose();
    shell.confirmClosing(false);
    shell.back(null);
    setStep({ kind: 'opening' });
    await admit((leave) => api.createMeeting(leave), UNKNOWN, from.admission.roomId);
  };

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
          onCreate={() => admit((leave) => api.createMeeting(leave), UNKNOWN)}
          onBind={() => setStep({ kind: 'redeem', place: step.place })}
          onClose={hubMode ? close : undefined}
        />
      );
    case 'redeem':
      return (
        <Redeem
          place={step.place}
          scan={isPhone(shell.platform) ? shell.scanQr : undefined}
          onRedeem={(code, via) => redeem(code, via)}
          onBack={() => setStep({ kind: 'create', place: step.place })}
        />
      );
    case 'taken':
      return (
        <Taken
          place={step.place}
          onOpen={() => {
            setStep({ kind: 'opening' });
            void admit((leave) => api.enter(leave), UNKNOWN);
          }}
          onClose={close}
        />
      );
    case 'pick':
      return (
        <PickChat
          api={api}
          shell={shell}
          title={step.title}
          onOpen={async (place) => remember(await api.openAt(place))}
          onBind={async (place) => {
            if (where.current?.place.id !== place) remember(await api.openAt(place));
            await redeem(step.code, 'camera');
          }}
          onClose={close}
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
            void admit(step.entry, UNKNOWN, step.other.roomId);
          }}
          onClose={close}
        />
      );
    case 'full':
      return (
        <Full
          wait={step.wait}
          busy={step.trying}
          onRetry={() => {
            setStep({ ...step, trying: true });
            void admit(step.entry, UNKNOWN, step.leave, true);
          }}
          onClose={close}
        />
      );
    case 'refused':
      return (
        <Refused
          code={step.code}
          title={step.title}
          message={step.message}
          onRetry={step.retry}
          onReopen={() => void open()}
          onClose={close}
        />
      );
    case 'resume':
      return (
        <Screen art="cheer" title={t(($) => $.maintenance.over)}>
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
          art="wave"
          badge={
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
          {step.here && link && (
            <PlaceSheet
              open={sheet}
              onOpenChange={setSheet}
              api={api}
              link={link}
              role={step.here.role}
              place={step.here.place}
              now={() => step.meeting.serverNow()}
              onUnbound={() => toPlace(step.meeting)}
              onCreateIn={(place) => createIn(step.meeting, place)}
              onInvite={() => {
                setSheet(false);
                setGuests(true);
              }}
            />
          )}
          {/* Своя встреча — свой лист: выданная, ещё не забранная ссылка живёт в нём до конца встречи. */}
          {step.here && (
            <InviteGuest
              key={step.meeting.admission.roomId}
              open={guests}
              onOpenChange={setGuests}
              api={api}
              // Название, каким его видит гость (`passes/look`): тема, иначе беседа.
              title={step.here.place.topicName ?? step.here.place.chatTitle}
              role={step.here.role}
              now={() => step.meeting.serverNow()}
            />
          )}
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
    <Screen art="point" title={t(($) => $.telegram.outside.title)} body={t(($) => $.telegram.outside.body)}>
      <a className="ui-button ui-button--primary ui-button--lg" href="/">
        {t(($) => $.telegram.outside.home)}
      </a>
    </Screen>
  );
}
