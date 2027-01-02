import type { Admission, Capabilities } from '../api/types';
import { t } from '../i18n';
import type { LayerClass } from '../media/capabilities';
import { layerClassOf } from '../media/layer-class';
import { clientKind, declareCaps, settleCaps } from './client-kind';
import type { Meeting } from './meeting';
import { Store } from './store';
import { noteError } from './support';

/*
  Договор встречи со связкой шифрования: что интерфейс читает, что встреча и приложение дают связке и что связка —
  встрече. Из `e2ee/` здесь нет ни значения, ни типа — открытой встрече шифрование не стоит ни байта, а интерфейс не
  зависит от того, как устроены ключи. Дверей туда две, обе — динамический импорт: связка — только шифрованной встрече,
  проверка умения — только когда сервер такие встречи предлагает.
*/

/** Что интерфейс знает о шифровании встречи (`design/e2ee-ui.md` §2). `null` в хранилище — встреча открытая. */
export interface EncryptionState {
  phase: 'starting' | 'running' | 'rejoining' | 'failed' | 'ended';
  failure: 'unsupported' | 'locked' | 'card-rejected' | null;
  hasLink: boolean;
  telegram: boolean;
  view: EncryptionView | null;
  peer(id: string): { name: string; linked: boolean } | null;
  elders: ReadonlySet<string>;
  approve(id: string): void;
  rejoin(): void;
}
/** Поля `View` модуля состояния, которые читает интерфейс: та же форма, свой тип — продукт не зависит от `e2ee/`. */
export interface EncryptionView {
  phase: 'idle' | 'running' | 'ended' | 'failed';
  publish: boolean;
  send: { built: number; active: number; run: number } | null;
  hold: boolean;
  rcp: string[];
  ask: string[];
  tiles: { member: string; tile: 'ok' | 'waiting' | 'no-key' | 'reconnect' }[];
  overall: 'ok' | 'waiting' | 'no-key';
  warnings: {
    sender: string;
    hid: string;
    name: string | null;
    reason: 'departed' | 'unknown' | 'outside';
    /** Вышедший, чей уход само устройство видело меньше минуты назад. Это слово связки, а не модуля. */
    recent?: true;
  }[];
  warningsMore: number;
  overflow: boolean;
}

/** Есть ли у устройства чем проверить других: без секрета «не проверен» — свойство встречи, а не событие. */
export const verifies = ({ hasLink, telegram }: Pick<EncryptionState, 'hasLink' | 'telegram'>) =>
  hasLink && !telegram;

/** Что приложение даёт связке. */
export interface EncryptionHost {
  /** Вернуться новой строкой: разобрать эту встречу и войти заново. Зовётся не больше раза на встречу. */
  rejoin(meeting: Meeting): void;
}
/** Что связка даёт встрече. */
export interface MeetingKeys {
  /** Человек впустил эту строку: ключ ей можно дать. Зовёт только его действие. */
  approve(member: string): void;
}

/** Шифрованная ли встреча — по снимку пропуска. */
export function encrypted(admission: Pick<Admission, 'snapshot'>): boolean {
  return typeof admission.snapshot?.e2ee === 'number';
}

/** Есть ли у шифрованной встречи чат: режим ей назвало ядро, создавая (Р-202), и за встречу он не меняется. */
export const withChat = ({ snapshot }: Pick<Admission, 'snapshot'>): boolean => (snapshot?.e2ee ?? 0) >= 2;

/** Сколько ждать связку: столько же сеанс медиа ждёт слоя. Дольше — соединение застряло, и ждать дальше нечего. */
const LOAD_MS = 30_000;

/**
 * Подключить шифрование к только что созданной встрече. Не отклоняется: не вышло — встреча уже кончается словами. До
 * возврата `meeting.start()` не звать.
 */
export async function encryptMeeting(meeting: Meeting, host: EncryptionHost): Promise<void> {
  let loaded = false;
  const loading = import('../e2ee/meeting').then(({ attach }) => {
    loaded = true;
    return attach(meeting, host);
  });
  // До первого ожидания: кто бы ни запустил встречу раньше срока, соединиться открыто она уже не сможет.
  meeting.media.encryption = () => loading.then(({ media }) => media);
  let late: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    late = setTimeout(() => reject(new DOMException('encryption has not loaded', 'TimeoutError')), LOAD_MS);
  });
  try {
    await (
      await Promise.race([loading, limit])
    ).ready;
  } catch {
    // Файла связки нет — чаще всего вкладка открыта до выкатки: помогает перезагрузка, и слова просят о ней.
    noteError(loaded ? 'E2EE_START attach' : 'E2EE_START import');
    meeting.encryptionFailed(loaded ? 'start' : 'load');
  } finally {
    clearTimeout(late);
  }
}

const DEV_FLAG = 'cord:dev:e2ee';
/**
 * Служебный флаг разработчика: служебные сведения шифрованной встречи (`window.__cordE2ee`) и умение там, где вживую ещё
 * не проверяли (Р-197). Встреч он не создаёт: их создаёт кнопка «Шифрованная встреча» на главной (Р-210).
 */
export const devEncryption = () => localStorage.getItem(DEV_FLAG) === '1';
/** Его ставят и на `/e2ee-check`: у телефона консоли нет. */
export function setDevEncryption(on: boolean): void {
  if (on) localStorage.setItem(DEV_FLAG, '1');
  else localStorage.removeItem(DEV_FLAG);
}

/** Вид встречи без имён, отпечатков и функций: участники — номерами строк. */
export interface EncryptionDebugState {
  phase: EncryptionState['phase'];
  failure: EncryptionState['failure'];
  hasLink: boolean;
  telegram: boolean;
  elders: string[];
  view:
    | (Omit<EncryptionView, 'warnings'> & {
        warnings: Pick<EncryptionView['warnings'][number], 'sender' | 'reason'>[];
      })
    | null;
}
/** Служебные сведения идущей шифрованной встречи — разработчику и сценарию в браузере. */
export interface EncryptionDebug {
  state(): EncryptionDebugState | null;
  /** Счётчики сеанса ключей, транспорта и слоя медиа: `часть.имя` — число. */
  metrics(): Promise<Record<string, number>>;
  approve(member: string): void;
  rejoin(): void;
}
/** Без флага и вне шифрованной встречи их нет. */
export const encryptionDebug = (): EncryptionDebug | null =>
  (window as { __cordE2ee?: EncryptionDebug }).__cordE2ee ?? null;

// --- умение ------------------------------------------------------------------------------------------------------

const OFFERS = ['off', 'optin', 'default'] as const;
type Offer = (typeof OFFERS)[number];
/** Предлагает ли сервер новые шифрованные встречи. Он не сказал или сказал незнакомое — `off`; начатые идут и тогда. */
export const encryptionOffered = new Store<Offer>('off');
/**
 * Будет ли чат в новой шифрованной встрече (Р-204) — тому, кто её создаёт. Сервер называет чат отдельно от самих встреч:
 * обещать его можно, только когда он предлагает и то и другое.
 */
export const chatOffered = new Store(false);

/** Файлы в чате шифрованной встречи словами сервера (Р-208). Имени файла он не видит, и `block` держит страница. */
export interface FileRules {
  offered: boolean;
  /** Предел одного файла — о шифртексте. */
  max: number;
  executable: 'warn' | 'block' | 'allow';
}
/** `null` — сервер о себе ещё не сказал. */
export const fileRules = new Store<FileRules | null>(null);

/**
 * Прошлый ответ сервера о шифрованных встречах — с устройства. По нему главная решает с первого кадра, рисовать ли плиту
 * «Шифрованная встреча» (Р-210). БОЛЬШЕ ОН НЕ РЕШАЕТ НИЧЕГО: что создаётся и куда входят, говорят только живой ответ
 * ({@link encryptionOffered}) и пропуск, — сервер с тех пор мог передумать. `null` — здесь он ещё не отвечал.
 */
const OFFER_KEY = 'cord:e2ee:offer';
export function rememberedOffer(): Offer | null {
  try {
    const kept = localStorage.getItem(OFFER_KEY);
    return OFFERS.find((offer) => offer === kept) ?? null;
  } catch {
    return null;
  }
}
function rememberOffer(offer: Offer): void {
  try {
    localStorage.setItem(OFFER_KEY, offer);
  } catch {
    /* Хранилище закрыто или полно: главная в следующий раз подождёт ответа. */
  }
}

/**
 * Где шифрованные встречи проверены вживую (Р-197) и с какой версии (Р-211). Класс не судит, умеет ли браузер, — это решает
 * запуск; он говорит, где уже смотрели. Новый — после живой проверки: строка здесь и строка в решениях.
 *
 * Ниже этих версий кадр не называет свой кодек, и слой медиа его не берёт: картинки нет ни в одну сторону, а запуск этого
 * не видит. Видели: Chromium 125 называет, 120, 116 и 109 — нет, между 120 и 125 не смотрели; Firefox 155 называет, 142 —
 * нет. Прочитано: Firefox называет со 151 — по описанию выпусков.
 */
export const CHECKED: Partial<Record<LayerClass, number>> = { chromium: 125, firefox: 151 };
/**
 * Чем класс называет свою версию. У Edge, Opera и Яндекс Браузера это версия Chromium под ними: она и решает, а свой счёт у
 * них другой.
 */
const VERSION: Partial<Record<LayerClass, RegExp>> = { chromium: /Chrome\/(\d+)/, firefox: /Firefox\/(\d+)/ };
/**
 * Что о браузере известно: проверен, проверен, но не такой старый (`old` — поможет обновление), или ещё нет.
 *
 * Класс — из классификатора слоёв камеры, а тому хватает и догадки: незнакомое на компьютере он зовёт Chromium, а
 * телефон, попросивший «версию для ПК», — компьютером. Здесь этого мало: не назвал версию — не проверен. Телефон выдаёт
 * сенсорный экран: Android в этом режиме называет себя Linux. Заодно не пройдёт и ноутбук с Linux и таким экраном — цена
 * первой версии.
 */
export function classStanding(name: LayerClass): 'checked' | 'old' | 'unchecked' {
  const { userAgent, maxTouchPoints } = navigator;
  const from = CHECKED[name];
  const version = VERSION[name]?.exec(userAgent)?.[1];
  if (!from || !version || (/\bLinux\b/.test(userAgent) && maxTouchPoints > 1)) return 'unchecked';
  return Number(version) < from ? 'old' : 'checked';
}
/** Пускать ли сюда шифрованные встречи. */
export const classChecked = (name: LayerClass): boolean => classStanding(name) === 'checked';

/**
 * Чего странице не хватает наверняка — видно сразу, без запроса и без запуска: вид клиента и класс браузера. `null` —
 * отсюда не видно, судит запуск (`e2ee/meeting/capability.ts`): с этого вопроса начинает и он.
 */
export function surelyLacking(): 'kind' | 'class' | null {
  // Приложения и Telegram получают умение своими шагами.
  if (clientKind() !== 'web') return 'kind';
  try {
    // Флаг разработчика не спрашивает только о классе: им и проверяют вживую следующие.
    return classChecked(layerClassOf()) || devEncryption() ? null : 'class';
  } catch {
    return 'class';
  }
}

/** Через сколько проверка, которой помешала сеть, повторяется сама — один раз. */
const AGAIN_MS = 5000;
/** В этих отказах виновата могла быть сеть; остальные — окончательные. `import` — не доехал сам файл проверки. */
const PASSING = ['slow', 'worker', 'import'];

let allowed = false;
/** Шифрованная встреча уже встретилась: ссылкой, запомненной встречей или отказом ядра. */
let expected = false;
let repeated = false;

/**
 * Умеет ли страница вести шифрованную встречу; `unsure` — проверить помешала сеть, `off` — проверять незачем или ещё не
 * начинали.
 */
export const encryptionAbility = new Store<'off' | 'checking' | 'ok' | 'cannot' | 'unsure'>('off');

/** Это основное приложение: умение здесь проверяют и объявляют. Страница гостя и самопроверка этого не зовут. */
export function allowEncryption(): void {
  allowed = true;
  first();
}

/** Что сервер сказал о шифрованных встречах — каждым ответом о себе. */
export function serverEncryption(mode: string | undefined, chat = false): void {
  const offer = mode === 'optin' || mode === 'default' ? mode : 'off';
  encryptionOffered.set(offer);
  rememberOffer(offer);
  chatOffered.set(chat && offer !== 'off');
  first();
}

/** То же о файлах. Молчит об опасных — он из прежних, и запрета у него нет; сказал незнакомое — строже не ошибиться. */
export function serverFiles({
  e2eeFiles = false,
  fileMaxBytes,
  executableAttachments: executable = 'warn',
}: Pick<Capabilities, 'e2eeFiles' | 'fileMaxBytes' | 'executableAttachments'>): void {
  const known = executable === 'warn' || executable === 'allow' ? executable : 'block';
  fileRules.set({ offered: e2eeFiles, max: fileMaxBytes, executable: known });
}

/**
 * Человек пришёл в шифрованную встречу — или ядро в неё только что не впустило. Проверка нужна сейчас, что бы сервер ни
 * предлагал: новых шифрованных он может уже не создавать, а начатая идёт до конца. И ещё раз — если прошлой помешала сеть.
 */
export function expectEncryption(): void {
  expected = true;
  if (capability() === 'unsure') check();
  else first();
}

/** То же — спросить один раз, без подписки ({@link encryptionAbility}). */
export function capability() {
  return encryptionAbility.get();
}

/**
 * Отказ входа — словами для человека. Ядро не впустило без умения шифровать: браузер не умеет или проверка не успела —
 * тогда начата новая, и второе нажатие её дождётся. Прочие отказы — как пришли.
 */
export function entryFailure(error: unknown): unknown {
  if ((error as { code?: unknown } | null)?.code !== 'E2EE_CLIENT_REQUIRED') return error;
  expectEncryption();
  const words =
    capability() === 'cannot' ? t(($) => $.meeting.entry.unsupported) : t(($) => $.meeting.entry.failedAgain);
  return Object.assign(new Error(words), error);
}

function first(): void {
  if (allowed && (expected || encryptionOffered.get() !== 'off') && capability() === 'off') check();
}

/** Запустить проверку. Запросы её не ждут — ждёт только повтор отказанного входа (`settleCaps`), каждую заново. */
function check(): void {
  encryptionAbility.set('checking');
  settleCaps(
    import('../e2ee/meeting/capability')
      .then(({ probe }) => probe())
      .catch(() => ({ ok: false as const, why: 'import' }))
      .then((verdict) => {
        if (verdict.ok) {
          encryptionAbility.set('ok');
          window.removeEventListener('online', again);
          // Второе слово — «и чат запечатает» (Р-202): умения у них одни, и проверка тоже.
          return declareCaps('e2ee1 e2ee2');
        }
        // Приложения получают умение своими шагами, непроверенные классы браузеров — своими (Р-197): это не сбой.
        if (verdict.why !== 'kind' && verdict.why !== 'class') noteError(`E2EE_PROBE ${verdict.why}`);
        encryptionAbility.set(PASSING.includes(verdict.why) ? 'unsure' : 'cannot');
        if (capability() === 'cannot') return window.removeEventListener('online', again);
        window.addEventListener('online', again);
        if (!repeated) setTimeout(again, AGAIN_MS);
        repeated = true;
      }),
  );
}

/** Сеть, возможно, вернулась. Больше одной проверки сразу не идёт. */
function again(): void {
  if (capability() === 'unsure') check();
}
