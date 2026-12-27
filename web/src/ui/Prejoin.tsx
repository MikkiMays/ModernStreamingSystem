import { ArrowLeft, Mic, MicOff, Video, VideoOff, LoaderCircle, Settings2, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { nodeCountry, nodeProbe } from '../media/node-probe';
import { manualNode, nodeForCreate, setManualNode } from '../core/node-choice';
import { Flag } from './kit/Flag';
import { locale } from '../i18n';
import { prepareHuman, publicApi, RoomApi } from '../api/client';
import type { Admission } from '../api/types';
import type { DeviceChoice } from '../media/session';
import { linkDispute, type Destination } from '../core/invitation';
import { Avatar, Logo, useStore } from './primitives';
import { clearCreateTitle, readCreateTitle } from '../core/recent-meetings';
import { readPreferences, savePreferences } from '../core/preferences';
import { autoJoins } from '../core/auto-join';
import { favoriteApi } from '../core/favorites';
import { accountApi } from '../core/telegram-account';
import { AudioFields, QualityFields } from './Settings';
import { SettingGroup, SettingRow } from './settings/Row';
import { audioCapture } from '../media/audio';
import { alreadyInMeeting, type ElsewhereMeeting } from '../core/identity';
import { markJoinAdmitted, markJoinStart, notePermission, notePrejoin } from '../core/insight';
import { beginInviteCopy, inviteLink } from '../core/invite-copy';
import { freshLinkSecret } from '../core/link-fragment';
import { encryptionAbility, encryptionOffered, entryFailure } from '../core/meeting-encryption';
import { createChoice, rememberCreateChoice } from '../core/encryption-choice';
import { modeRefusal, NEW, noteLinkSecret, noteName } from '../core/meeting-mode';
import { HelpButton } from './support/HelpButton';
import { MeetingElsewhere } from './MeetingElsewhere';
import { ServersFull } from './ServersFull';
import { EncryptionSwitch } from './encryption/EncryptionSwitch';
import { EntryLabel } from './encryption/EntryLabel';
import { LinkQuestion } from './encryption/LinkQuestion';
import { Button, Dialog, Field, IconButton, Input, Popover, Segmented, Switch } from './kit';
import { BackgroundPicker, useBackgroundSupport } from './BackgroundPicker';
import { useBackgroundPreview } from './useBackgroundPreview';
import { previewConstraints, touchFirst } from '../media/profiles';
import './prejoin.css';
import { failureText, FriendlyError } from '../core/failure';
import { serversFull, type FullWait } from '../core/servers-full';

/** Просили шифрованную встречу, а её нет: не начата никакая. Повторить есть смысл. */
class NotCreated extends FriendlyError {}

export function Prejoin({
  destination,
  onBack,
  onJoin,
  onElsewhere,
}: {
  destination: Destination | null;
  onBack: () => void;
  onJoin: (
    admission: Admission,
    choices: DeviceChoice & {
      micOn: boolean;
      cameraOn: boolean;
      microphoneTrack?: MediaStreamTrack;
      /** Спросили, брать ли секрет ссылки (Р-199): взял человек его или нет. Не спрашивали — поля нет. */
      withLink?: boolean;
    },
  ) => void;
  /**
   * «Перейти туда» (T52): открыть встречу, где этот профиль уже есть. `false` — из этой вкладки
   * туда дороги нет (встреча идёт в другой вкладке или окне).
   */
  onElsewhere?: (meeting: ElsewhereMeeting) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(localStorage.getItem('cord:name') ?? '');
  /** Курсор в поле имени — только пока имени нет; дальше его ставит сам человек (слово владельца, 23.12.2026). */
  const [askName] = useState(!name.trim());
  // «Создать снова» из недавних (R148) приносит прежнее название — один раз, на этот показ.
  const [title, setTitle] = useState(() => readCreateTitle() ?? t(($) => $.prejoin.defaultTitle));
  useEffect(() => clearCreateTitle(), []);
  // Воронка аналитики (R210): дошёл до предвхода — один раз на сессию.
  useEffect(() => notePrejoin(), []);
  const [settings, setSettings] = useState(false);
  const [approvalRequired, setApprovalRequired] = useState(false);
  const [integrationsAllowed, setIntegrationsAllowed] = useState(true);
  const offer = useStore(encryptionOffered);
  const ability = useStore(encryptionAbility);
  /** Переключатель шифрования, если его трогали на этом показе; нет — прошлый выбор или предложение сервера. */
  const [choice, setChoice] = useState<boolean | null>(null);
  const encrypting = offer !== 'off' && ability !== 'cannot' && (choice ?? createChoice(offer));
  /** Как переключатель стоял, когда человек нажал «Начать»: повторы из окон «заняты» и «вы уже во встрече» — о том же. */
  const asked = useRef(false);
  /** Каким переключатель был, пока сервер шифрование предлагал: он мог погаснуть у человека на глазах — включённым. */
  const wanted = useRef(false);
  useEffect(() => {
    if (offer !== 'off') wanted.current = encrypting;
  }, [offer, encrypting]);
  /** О чём ссылка спорит с памятью устройства (Р-199). Память меняет и соседняя вкладка. */
  const [dispute, setDispute] = useState(() => linkDispute(destination));
  useEffect(() => {
    const look = () => setDispute(linkDispute(destination));
    // Экран входа могли направить в другую встречу, не закрывая.
    look();
    window.addEventListener('storage', look);
    return () => window.removeEventListener('storage', look);
  }, [destination]);
  /** Что человек ответил о секрете ссылки: повторы из окон «заняты» и «вы уже во встрече» — о том же. */
  const withLink = useRef<boolean | undefined>(undefined);
  const question = useRef<HTMLDivElement>(null);
  const [autoJoining, setAutoJoining] = useState(() => autoJoins(destination));
  const automaticStarted = useRef(false);
  const [preferences, setPreferences] = useState(readPreferences);
  const manual = useStore(manualNode);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [choices, setChoices] = useState<DeviceChoice>(() => readPreferences().devices);
  const [camera, setCamera] = useState(false);
  const [mic, setMic] = useState(false);
  /** Дорожка камеры превью — для фона (R186): выбранный фон виден здесь же, до входа. */
  const [videoTrack, setVideoTrack] = useState<MediaStreamTrack | null>(null);
  const backgrounds = useBackgroundSupport();
  const processed = useBackgroundPreview(videoTrack, preferences.background);
  const [error, setError] = useState('');
  /** Ошибка — о том, что шифрованной встречи сервер не создал: рядом с ней — «Попробовать ещё раз». */
  const [notCreated, setNotCreated] = useState(false);
  /** Отказ камеры или микрофона: строка под превью и «Помощь» с ответом на этот вопрос рядом. */
  /** Отказ камеры или микрофона на превью — фразой о самом устройстве (R180); пусто — отказа нет. */
  const [deviceError, setDeviceError] = useState('');
  const [busy, setBusy] = useState(false);
  // Ядро не пустило: этот профиль уже во встрече `elsewhere` (T52). Человек выбирает в окне.
  const [elsewhere, setElsewhere] = useState<ElsewhereMeeting | null>(null);
  const [elsewhereNote, setElsewhereNote] = useState('');
  const [going, setGoing] = useState(false);
  /** Все серверы заняты (Р-167): окно ждёт места и пробует само; `leave` — вход был с выходом из той встречи. */
  const [full, setFull] = useState<{ wait: FullWait; leave?: string } | null>(null);
  const [deviceBusy, setDeviceBusy] = useState(false);
  const accessId = useId();
  const preview = useRef<HTMLVideoElement>(null);
  const cameraUsed = useRef(false);
  /** Камеру выбрали в списке руками — включение берёт её, а не фронтальную (как в настройках). */
  const cameraPicked = useRef(false);
  const stream = useRef(new MediaStream());
  const commandId = useRef(crypto.randomUUID());
  const mounted = useRef(true);
  const refreshDevices = () => {
    void navigator.mediaDevices
      ?.enumerateDevices()
      .then(setDevices)
      .catch(() => {});
  };
  // Что показывает превью: обработанную дорожку, когда фон выбран и готов, иначе сам захват.
  useEffect(() => {
    const element = preview.current;
    if (!element || !camera) return;
    element.srcObject = processed ? new MediaStream([processed]) : stream.current;
    void element.play().catch(() => {});
  }, [camera, processed]);
  useEffect(() => {
    mounted.current = true;
    void import('../media/session');
    refreshDevices();
    const media = stream.current;
    navigator.mediaDevices?.addEventListener('devicechange', refreshDevices);
    return () => {
      mounted.current = false;
      media.getTracks().forEach((t) => t.stop());
      navigator.mediaDevices?.removeEventListener('devicechange', refreshDevices);
    };
  }, []);
  useEffect(() => {
    // Задача «не бот» решается в фоне, пока человек смотрит в камеру и вводит имя (E11-B).
    if (!destination) prepareHuman('create');
    else if (destination.kind === 'code') prepareHuman('code');
  }, [destination]);
  /*
    Просили шифрованную встречу, а её нет. Слова об этом — в конце формы: на телефоне это ниже экрана, под липкой кнопкой,
    и нажатие выглядело бы пустым. Остальным отказам порядок прежний.
  */
  const why = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error && !destination && asked.current) why.current?.scrollIntoView?.({ block: 'center' });
  }, [error, destination]);
  /** Вход из аккаунта во встречу беседы (шаг 6): имя — из Telegram, поле имени закрыто. */
  const nameFromTelegram = destination?.kind === 'account' && 'place' in destination.target;
  /** Имени нет — вход заперт. У встречи беседы имя — из Telegram: пустое имя устройства ей не помеха. */
  const unnamed = !nameFromTelegram && !name.trim();
  /**
   * Вход туда, куда человек собрался. Одна дверь на форму и на автовход: `leave` — встреча, из
   * которой ядро выведет в том же шаге, когда человек выбрал «Выйти оттуда и войти сюда» (T52).
   * Вход из аккаунта Telegram (шаг 6) — через службу, с целью; имя встречи беседы служба берёт из Telegram. Набранное
   * человеком запоминается страницей: в шифрованной встрече его подпишет устройство (Р-194).
   */
  const admit = async (displayName: string, leave?: string) => {
    const admission = await (destination?.kind === 'account'
      ? accountApi.enter(destination.target, nameFromTelegram ? '' : displayName, commandId.current, leave)
      : admitDirect(displayName, leave));
    noteName(admission.roomId, nameFromTelegram ? null : displayName);
    return admission;
  };
  /** Вход прямо в ядро: избранное, недавняя встреча, код, приглашение или новая встреча. */
  const admitDirect = (displayName: string, leave?: string) =>
    destination?.kind === 'favorite'
      ? favoriteApi.join(destination.favorite.roomId, displayName, commandId.current, leave)
      : destination?.kind === 'recent'
        ? new RoomApi(destination.admission).rejoin(displayName, commandId.current, leave)
        : destination?.kind === 'code'
          ? publicApi.joinCode(
              { commandId: commandId.current, code: destination.code, name: displayName },
              leave,
            )
          : destination?.kind === 'invite'
            ? publicApi.join(
                destination.roomId,
                { commandId: commandId.current, invite: destination.invite, name: displayName },
                leave,
              )
            : // Узел медиа — ручной выбор из настроек или замер пути с этого устройства (R195, R200):
              // результат обычно уже есть; идущий замер ждём не дольше бюджета, чтобы не задерживать вход.
              nodeForCreate().then(({ preferredNode, measurements, manual }) => {
                const data = {
                  commandId: commandId.current,
                  title: title.trim(),
                  name: displayName,
                  approvalRequired,
                  integrationsAllowed,
                  ...(preferredNode
                    ? { preferredNode, measurements, ...(manual ? { manual: true } : {}) }
                    : {}),
                };
                return asked.current
                  ? createEncrypted(data, leave)
                  : publicApi
                      .create(outspoken() ? { ...data, e2ee: false } : data, leave)
                      .then((admission) => brandNew(admission, null));
              });
  /**
   * Переключатель есть и слушается: об открытой встрече говорят вслух. Молчание сервер читает по своему режиму, а он мог
   * смениться на `default`, пока страница открыта, — вышла бы зашифрованная, и без секрета в ссылке.
   */
  const outspoken = () => encryptionOffered.get() !== 'off' && encryptionAbility.get() !== 'cannot';
  /**
   * Новая шифрованная встреча (Р-194) — по переключателю. Секрет её ссылки рождается здесь и с устройства не уходит. Сервер
   * вместо неё создал открытую — та закрыта, и человек знает, что встреча не начата.
   *
   * Переключатель был включён, а к запросу погас (сервер передумал, проверка сказала «не умеет») — открытая встреча вместо
   * шифрованной не создаётся: о ней не просили. Сервер передумал — об этом сказано, и следующее нажатие создаёт открытую.
   */
  const createEncrypted = async (data: Parameters<typeof publicApi.create>[0], leave?: string) => {
    if (encryptionOffered.get() === 'off') {
      wanted.current = false;
      // Открытая — другая встреча для сервера, чем та, о которой просили раньше.
      commandId.current = crypto.randomUUID();
      throw new FriendlyError(t(($) => $.meeting.entry.withdrawn));
    }
    if (encryptionAbility.get() === 'cannot') throw new FriendlyError(t(($) => $.prejoin.encryption.cannot));
    const secret = freshLinkSecret();
    const admission = await publicApi.create({ ...data, e2ee: true }, leave).catch((e: unknown) => {
      throw withoutAbility(e);
    });
    noteLinkSecret(brandNew(admission, 'created').roomId, secret);
    return admission;
  };
  /**
   * Создана ли она — та, о которой просили (`must` — шифрованная). Открытую вместо шифрованной закрывают: её создали
   * только что, и в ней никого. А знакомая этому устройству встреча новой быть не может (Р-196), и в ней могут быть люди:
   * из неё выходят.
   */
  const brandNew = (admission: Admission, must: 'created' | null) => {
    const refusal = modeRefusal(admission, { ...NEW, encrypted: must });
    // Открытую, о которой ссылка на этой странице говорила иначе, встретит общая сверка входа (`App`).
    if (!refusal || refusal === 'link') return admission;
    if (refusal === 'created')
      void new RoomApi(admission).command({ commandId: crypto.randomUUID(), type: 'close' }).catch(() => {});
    else abandon(admission);
    // Прежняя команда уже исполнена — той самой встречей: вторая попытка — другая.
    commandId.current = crypto.randomUUID();
    throw must
      ? new NotCreated(t(($) => $.meeting.entry.notCreated))
      : new FriendlyError(t(($) => $.failure.places.join));
  };
  /**
   * Ядро не увидело умения шифровать и не создало ничего. Слова входа («Эта встреча зашифрована…») — о чужой встрече, а
   * здесь её начинали: страница не умеет — сказано, откуда можно, не успела проверить — можно повторить.
   */
  const withoutAbility = (e: unknown) => {
    const said = entryFailure(e);
    if (said === e) return e;
    return encryptionAbility.get() === 'cannot'
      ? new FriendlyError(t(($) => $.prejoin.encryption.cannot))
      : new NotCreated(t(($) => $.meeting.entry.failedAgain));
  };
  /**
   * Отказ входа: «вы уже во встрече» — окно выбора, «все серверы заняты» — окно, которое ждёт места, всё
   * остальное — строка ошибки в форме.
   */
  const refused = (e: unknown, leave?: string) => {
    const other = alreadyInMeeting(e);
    const wait = serversFull(e);
    setElsewhere(other);
    setElsewhereNote('');
    setFull(wait && { wait, leave });
    setNotCreated(e instanceof NotCreated);
    if (!other && !wait) setError(failureText(entryFailure(e), 'join'));
  };
  /** Впустили, а человек уже ушёл с предвхода: место отдаётся сразу. */
  const abandon = (admission: Admission) =>
    void new RoomApi(admission).command({ commandId: crypto.randomUUID(), type: 'leave' }).catch(() => {});
  useEffect(() => {
    if (!autoJoining || automaticStarted.current) return;
    automaticStarted.current = true;
    const displayName = name.trim() || t(($) => $.prejoin.defaultName);
    void admit(displayName)
      .then((admission) => {
        if (!mounted.current) return abandon(admission);
        // Имя встречи беседы — из Telegram: своё имя устройства оно не трогает.
        if (!nameFromTelegram) savePreferences({ name: displayName });
        // Автоподключение пропускает предвход и входит с включённым микрофоном (владелец, R173: «логику
        // авто включения микрофона при автоподключении оставить»; об этом — «?» у переключателя). Камера —
        // выключена, как при любом входе (R161).
        onJoin(admission, { ...choices, micOn: true, cameraOn: false });
      })
      .catch((e) => {
        if (mounted.current) {
          refused(e);
          setAutoJoining(false);
        }
      });
    // Вход один на показ (`automaticStarted`): `admit` новой отрисовки его не повторит.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoJoining, destination, name, choices, onJoin, t]);
  if (autoJoining)
    return (
      <main className="loading-room">
        <LoaderCircle className="spin" size={32} />
        <p role="status">{t(($) => $.prejoin.autoJoining)}</p>
        <button className="button secondary" onClick={onBack}>
          {t(($) => $.prejoin.cancel)}
        </button>
      </main>
    );
  /**
   * «Начать встречу», «Войти» и «Попробовать ещё раз» — то, что сейчас на экране. `take` — войти, взяв секрет ссылки; о нём
   * спрашивали — решение есть у обеих кнопок.
   */
  const start = (take = false) => {
    if (!busy) {
      asked.current = encrypting || (offer === 'off' && wanted.current);
      withLink.current = dispute === 'asks' ? take : undefined;
    }
    void submit();
  };
  /** Память устройства стала другой, а на экране прежнее: то, что нажали, — уже не о том. Сначала показать новое. */
  const outdated = () => {
    const now = linkDispute(destination);
    if (now === dispute) return false;
    flushSync(() => {
      setDispute(now);
      setElsewhere(null);
      setFull(null);
    });
    question.current?.scrollIntoView?.({ block: 'center' });
    question.current?.focus({ preventScroll: true });
    return true;
  };
  /** Войти; `leave` — после «Выйти оттуда и войти сюда». Имя из автовхода — то же запасное. */
  const submit = async (leave?: string) => {
    if (busy || outdated()) return;
    setBusy(true);
    setError('');
    setDeviceError('');
    /*
      Новая встреча (R142): ссылка на неё — в буфер сразу. Запись в буфер начинается здесь, в самом
      нажатии «Начать встречу», а ссылку подставит ответ сервера (`core/invite-copy.ts`); тост
      «Ссылка на встречу скопирована» покажет уже открывшаяся встреча.
    */
    const settle = destination ? null : beginInviteCopy();
    markJoinStart();
    try {
      const admission = await admit(name.trim() || t(($) => $.prejoin.defaultName), leave);
      if (!mounted.current) {
        // Ждали места, а человек ушёл на главную: во встречу он больше не собирается.
        settle?.(null);
        return abandon(admission);
      }
      markJoinAdmitted();
      settle?.(inviteLink(admission));
      if (destination?.kind === 'recent') admission.inviteUrl = destination.admission.inviteUrl;
      // Имя — тоже общая настройка (R146): через savePreferences, чтобы его узнала оболочка.
      savePreferences({ name: name.trim(), devices: choices });
      // Включённый здесь микрофон уходит во встречу как есть (R160): второй захват — второе окно
      // разрешения там, где браузер спрашивает на каждый, и щелчок гарнитуры Bluetooth, которая
      // переключает режим, когда захват кончается и начинается снова.
      const microphone = mic
        ? stream.current.getAudioTracks().find((t) => t.readyState === 'live')
        : undefined;
      if (microphone) stream.current.removeTrack(microphone);
      stream.current.getTracks().forEach((t) => t.stop());
      setElsewhere(null);
      setFull(null);
      onJoin(admission, {
        ...{ ...choices, micOn: mic, cameraOn: camera, microphoneTrack: microphone },
        ...(withLink.current === undefined ? {} : { withLink: withLink.current }),
      });
    } catch (e) {
      settle?.(null);
      if (mounted.current) refused(e, leave);
    } finally {
      setBusy(false);
    }
  };
  /**
   * «Перейти туда»: в ту встречу — из соседней вкладки, прежнего входа или избранного (`App`). Нет
   * дороги — в этом браузере встреча не открыта: место держит закрытая вкладка или другое окно
   * без связи с этой страницей, и остаётся второй выбор — выйти оттуда и войти сюда.
   */
  const goElsewhere = async () => {
    if (!elsewhere) return;
    setGoing(true);
    try {
      if (!(await onElsewhere?.(elsewhere)) && mounted.current)
        setElsewhereNote(t(($) => $.prejoin.elsewhereUnreachable));
    } catch (e) {
      if (mounted.current) setElsewhereNote(failureText(e, 'join'));
    } finally {
      if (mounted.current) setGoing(false);
    }
  };
  const toggle = async (kind: 'audio' | 'video') => {
    if (deviceBusy) return;
    setDeviceBusy(true);
    setDeviceError('');
    const enabled = kind === 'audio' ? mic : camera;
    try {
      if (enabled) {
        stream.current
          .getTracks()
          .filter((t) => t.kind === kind)
          .forEach((t) => {
            t.stop();
            stream.current.removeTrack(t);
          });
      } else {
        // Первое включение на телефоне — фронтальная, как и во встрече (`MediaSession.toggle`).
        const front = kind === 'video' && touchFirst() && !cameraUsed.current && !cameraPicked.current;
        const acquired = await navigator.mediaDevices.getUserMedia(
          kind === 'video'
            ? {
                video: {
                  ...(front ? { facingMode: 'user' } : { deviceId: choices.camera || undefined }),
                  // Под выбранное качество: превью показывает тот кадр, с которым камера войдёт во встречу.
                  ...previewConstraints(preferences.camera),
                },
              }
            : {
                audio: {
                  ...audioCapture(preferences.audio, choices.microphone),
                },
              },
        );
        notePermission(kind === 'video' ? 'cam' : 'mic', 'granted');
        if (!mounted.current) {
          acquired.getTracks().forEach((t) => t.stop());
          return;
        }
        // Фронтальную просили стороной — какое это устройство, видно только теперь. Его покажет список
        // камер, и с ним же войдём во встречу, а не с запомненной после «перевернуть». Не сказала —
        // «по умолчанию»: встреча тогда сама попросит фронтальную.
        if (front) {
          const shot = acquired.getVideoTracks()[0]?.getSettings().deviceId ?? '';
          setChoices((current) => ({ ...current, camera: shot }));
        }
        acquired.getTracks().forEach((t) => stream.current.addTrack(t));
      }
      if (kind === 'video') {
        setCamera(!enabled);
        setVideoTrack(stream.current.getVideoTracks()[0] ?? null);
        cameraUsed.current = true;
      } else setMic(!enabled);
      if (preview.current) {
        // `srcObject` ставит эффект ниже (сырой захват или обработанный фон): переключение микрофона
        // не должно подменять обработанное превью сырым (ревью R186, A7).
        // Зеркалим себя, а не камеру: у задней зеркала нет, там смотрят на мир.
        // `environment` — единственное, что его отменяет; молчание камеры значит «фронтальная».
        const facing = stream.current.getVideoTracks()[0]?.getSettings().facingMode;
        preview.current.style.transform = facing === 'environment' ? 'none' : 'scaleX(-1)';
        void preview.current.play().catch(() => {});
      }
      refreshDevices();
    } catch (e) {
      // Аналитика (R239): отказ в устройстве — с именем ошибки браузера (запрет, нет устройства, занято).
      const refused = e instanceof DOMException ? e.name : 'Error';
      notePermission(
        kind === 'video' ? 'cam' : 'mic',
        refused === 'NotAllowedError' ? 'denied' : 'error',
        refused,
      );
      setDeviceError(
        failureText(
          e,
          kind === 'video' ? 'camera' : 'microphone',
          t(($) => $.prejoin.deviceFailed),
        ),
      );
    } finally {
      setDeviceBusy(false);
    }
  };
  return (
    <div className="prejoin-page">
      <header className="app-header">
        <Logo />
        <div className="app-header__end">
          <HelpButton faq="camera" />
          <Button variant="quiet" icon={<ArrowLeft size={20} />} onClick={onBack}>
            {t(($) => $.prejoin.home)}
          </Button>
        </div>
      </header>
      {/*
        Две колонки с одной верхней линии (R73, R76): превью слева, форма справа; узко — одна
        колонка, превью сверху. Размеры тянутся плавно от ширины и высоты окна (`prejoin.css`), а
        кнопка входа прилипает к низу окна, если форма всё же выше него.
      */}
      <main className="prejoin-main">
        <section className="prejoin-preview" aria-label={t(($) => $.prejoin.preview)}>
          <div className="preview-stage">
            <video
              ref={preview}
              muted
              autoPlay
              playsInline
              className={camera ? 'preview-video' : 'preview-video hidden'}
              aria-label={t(($) => $.prejoin.preview)}
            />
            {!camera && (
              <div className="preview-avatar">
                <Avatar name={name || t(($) => $.prejoin.you)} src={preferences.avatar || null} large />
                <p>{t(($) => $.prejoin.cameraOff)}</p>
              </div>
            )}
            {/* Метка, микрофон с камерой и шестерёнка — одной строкой по низу превью. */}
            <div className="preview-bar">
              <span className="preview-label">{t(($) => $.prejoin.you)}</span>
              <div className="preview-controls">
                <IconButton
                  tone="stage"
                  size="lg"
                  className="preview-toggle"
                  label={mic ? t(($) => $.prejoin.micOn) : t(($) => $.prejoin.micOff)}
                  pressed={mic}
                  disabled={deviceBusy}
                  onClick={() => void toggle('audio')}
                >
                  {mic ? <Mic /> : <MicOff />}
                </IconButton>
                <IconButton
                  tone="stage"
                  size="lg"
                  className="preview-toggle"
                  label={camera ? t(($) => $.prejoin.cameraOnLabel) : t(($) => $.prejoin.cameraOffLabel)}
                  pressed={camera}
                  disabled={deviceBusy}
                  onClick={() => void toggle('video')}
                >
                  {camera ? <Video /> : <VideoOff />}
                </IconButton>
              </div>
              <div className="preview-tools">
                {/* Фон (R186) — здесь же, у превью, как в Meet и Телемосте: выбор виден сразу на себе. */}
                {backgrounds && backgrounds !== 'none' && (
                  <Popover
                    title={t(($) => $.background.title)}
                    width={320}
                    side="top"
                    trigger={
                      <IconButton
                        tone="stage"
                        size="lg"
                        label={t(($) => $.background.title)}
                        className="preview-settings"
                        // «Нет фона» — не выключенное устройство: `aria-pressed='false'` красил бы значок красным.
                        pressed={preferences.background.kind !== 'none' || undefined}
                      >
                        <Sparkles />
                      </IconButton>
                    }
                  >
                    <BackgroundPicker
                      value={preferences.background}
                      onChange={(background) => setPreferences(savePreferences({ background }))}
                    />
                  </Popover>
                )}
                <IconButton
                  tone="stage"
                  size="lg"
                  label={t(($) => $.prejoin.settingsButton)}
                  className="preview-settings"
                  onClick={() => setSettings(true)}
                >
                  <Settings2 />
                </IconButton>
              </div>
            </div>
          </div>
          {/* Отказ камеры или микрофона — под превью и только после отказа (R74), с ответом рядом (T36). */}
          {deviceError && (
            <div className="prejoin-device-error" role="alert">
              <span>{deviceError}</span>
              <HelpButton faq="camera" look="text" />
            </div>
          )}
        </section>
        <form
          className="prejoin-form"
          onSubmit={(e) => {
            e.preventDefault();
            start();
          }}
        >
          <h1>
            {destination?.kind === 'favorite'
              ? destination.favorite.title
              : destination?.kind === 'recent'
                ? destination.admission.snapshot.title
                : destination?.kind === 'account'
                  ? destination.title
                  : t(($) => $.prejoin.ready)}
          </h1>
          <EntryLabel destination={destination} />
          {nameFromTelegram ? (
            <Field label={t(($) => $.prejoin.name)} description={t(($) => $.prejoin.nameFromTelegram)}>
              <Input id="display-name" value="" disabled />
            </Field>
          ) : (
            <Field label={t(($) => $.prejoin.name)}>
              <Input
                id="display-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  savePreferences({ name: e.target.value.trim() });
                  commandId.current = crypto.randomUUID();
                }}
                maxLength={40}
                placeholder={t(($) => $.prejoin.namePlaceholder)}
                required
                autoFocus={askName}
                autoComplete="nickname"
              />
            </Field>
          )}
          {!destination && (
            <>
              <Field label={t(($) => $.prejoin.title)}>
                <Input
                  id="meeting-name"
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    commandId.current = crypto.randomUUID();
                  }}
                  maxLength={80}
                  required
                  placeholder={t(($) => $.prejoin.titlePlaceholder)}
                />
              </Field>
              {/*
                Что это за встреча — решается здесь, а не за шестерёнкой предпросмотра: «кого
                пускать» — про саму встречу, и спросить надо до того, как она началась. Оба решения
                меняются потом в настройках встречи — там же, сегментом и переключателем (R53, R55).
              */}
              <div className="prejoin-access" role="group" aria-labelledby={accessId}>
                <span className="prejoin-label" id={accessId}>
                  {t(($) => $.prejoin.access)}
                </span>
                <Segmented<'open' | 'approval'>
                  full
                  aria-labelledby={accessId}
                  value={approvalRequired ? 'approval' : 'open'}
                  onValueChange={(next) => {
                    setApprovalRequired(next === 'approval');
                    commandId.current = crypto.randomUUID();
                  }}
                  options={[
                    { value: 'open', label: t(($) => $.prejoin.open) },
                    { value: 'approval', label: t(($) => $.prejoin.approval) },
                  ]}
                />
              </div>
              {/* Да или нет — переключателем, а не галочкой (X4, R55). */}
              <Switch
                className="prejoin-switch"
                checked={integrationsAllowed}
                onCheckedChange={(checked) => {
                  setIntegrationsAllowed(checked);
                  commandId.current = crypto.randomUUID();
                }}
                label={t(($) => $.prejoin.integrations)}
              />
              {offer !== 'off' && (
                <EncryptionSwitch
                  on={encrypting}
                  cannot={ability === 'cannot'}
                  onChange={(on) => {
                    setChoice(on);
                    rememberCreateChoice(on);
                    commandId.current = crypto.randomUUID();
                  }}
                />
              )}
              {/* Узел выбран руками в «Настройки → Сервер» (R200): видно до создания, сброс — в «Авто». */}
              {manual && (
                <p className="prejoin-server" data-testid="prejoin-server">
                  <Flag country={nodeCountry(manual)} />
                  <span>
                    {t(($) => $.prejoin.serverManual, { node: nodeProbe.title(manual, locale(t)) })}
                  </span>
                  <button type="button" className="prejoin-server__reset" onClick={() => setManualNode(null)}>
                    {t(($) => $.prejoin.serverReset)}
                  </button>
                </p>
              )}
            </>
          )}
          {dispute && (
            <LinkQuestion
              ref={question}
              dispute={dispute}
              disabled={busy || unnamed}
              onTake={() => start(true)}
            />
          )}
          {error && (
            <p ref={why} className="form-error" role="alert">
              {error}
            </p>
          )}
          {/* Только пока переключатель включён: иначе «ещё раз» создало бы открытую. */}
          {error && notCreated && encrypting && (
            <Button className="prejoin-again" disabled={busy} onClick={() => start()}>
              {t(($) => $.prejoin.encryption.again)}
            </Button>
          )}
          <div className="prejoin-submit">
            <Button type="submit" variant="primary" size="lg" full loading={busy} disabled={unnamed}>
              {busy
                ? t(($) => $.prejoin.connecting)
                : destination
                  ? t(($) => $.prejoin.join)
                  : t(($) => $.prejoin.start)}
            </Button>
          </div>
        </form>
      </main>
      <MeetingElsewhere
        meeting={elsewhere}
        busy={busy ? 'move' : going ? 'go' : undefined}
        note={elsewhereNote}
        onGo={() => void goElsewhere()}
        onMove={() => elsewhere && void submit(elsewhere.roomId)}
        onClose={() => setElsewhere(null)}
      />
      <ServersFull
        wait={full?.wait ?? null}
        busy={busy}
        onRetry={() => void submit(full?.leave)}
        onClose={() => setFull(null)}
      />
      {/* «Перед разговором» (R72): окно набора; качество — сегментами 720 / 1080 / 1440 и 30 / 60 (R78). */}
      <Dialog
        size="lg"
        open={settings}
        onOpenChange={setSettings}
        title={t(($) => $.prejoin.settings.title)}
        className="prejoin-settings"
      >
        <div className="settings-form">
          <SettingGroup
            title={t(($) => $.prejoin.settings.devices)}
            note={camera || mic ? t(($) => $.prejoin.settings.devicesBusy) : undefined}
          >
            {(['audioinput', 'videoinput', 'audiooutput'] as const).map((kind) => {
              const key = kind === 'audioinput' ? 'microphone' : kind === 'videoinput' ? 'camera' : 'speaker';
              const label = t(($) => $.prejoin.settings.kinds[kind]);
              return (
                <SettingRow
                  key={kind}
                  id={
                    kind === 'audioinput'
                      ? 'mic-device'
                      : kind === 'videoinput'
                        ? 'camera-device'
                        : 'output-device'
                  }
                  label={label}
                  stack
                >
                  <select
                    className="ui-input ui-select setting-select"
                    aria-label={label}
                    value={choices[key] ?? ''}
                    disabled={
                      kind === 'audioinput'
                        ? mic
                        : kind === 'videoinput'
                          ? camera
                          : !('setSinkId' in HTMLMediaElement.prototype)
                    }
                    onChange={(e) => {
                      if (kind === 'videoinput') cameraPicked.current = true;
                      const next = { ...choices, [key]: e.target.value };
                      setChoices(next);
                      savePreferences({ devices: next });
                    }}
                  >
                    <option value="">{t(($) => $.prejoin.settings.default)}</option>
                    {devices
                      .filter((d) => d.kind === kind && d.deviceId)
                      .map((d, i) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label || t(($) => $.prejoin.settings.numbered, { n: i + 1 })}
                        </option>
                      ))}
                  </select>
                </SettingRow>
              );
            })}
          </SettingGroup>
          <AudioFields
            audio={preferences.audio}
            change={(audio) => setPreferences(savePreferences({ audio }))}
          />
          <QualityFields
            kind="camera"
            value={preferences.camera}
            onChange={(p) => {
              setPreferences(savePreferences({ camera: p }));
              // Включённое превью меняет кадр и частоту на лету — тем же захватом, без перезапуска.
              for (const track of stream.current.getVideoTracks())
                void track.applyConstraints(previewConstraints(p)).catch(() => {});
            }}
          />
          <QualityFields
            kind="screen"
            value={preferences.screen}
            onChange={(p) => setPreferences(savePreferences({ screen: p }))}
          />
        </div>
      </Dialog>
    </div>
  );
}
