/**
 * Картинка не замирает, когда во встречу входят (Р-206).
 *
 * ЧТО БЫЛО. На каждой новой секции видео — вошёл человек с камерой, кто-то начал показ — у каждого, кто сам отправляет
 * видео, разом вставали все чужие картинки: на 0,3–0,5 с у VP9, 0,8 с у AV1, секунду у H.264. Звук шёл.
 *
 * ПОЧЕМУ. `x-google-start-bitrate` — подсказка, с какой скорости начать отправку. LiveKit пишет её в секцию своей камеры
 * и равняет по ней остальные (`PCTransport.ts`, `conformBundledCodecFmtp`), но только что добавленную секцию приёма за
 * свою не узнаёт: номера у неё ещё нет (`placeholderMidsFromTransceivers`). Равняется всё по ней, и подсказка из секций
 * приёма пропадает, а со следующим описанием возвращается. Для приёма она ничего не значит, но Chromium видит новые
 * параметры кодека и заводит каждый принимаемый поток заново — а новый декодер ждёт ключевого кадра.
 *
 * ЧТО ДЕЛАЕТ. Оставляет подсказку только там, где браузер её читает, — в секции, по которой мы отправляем: и в своём
 * описании, и в ответе SFU. В секциях приёма её нет никогда, и меняться нечему. Больше в описании не меняется ни байта, а
 * само оно уходит в SFU таким, каким его сделал SDK. Кодеки, слои и битрейты прежние.
 *
 * ЕСЛИ ОШИБЛИСЬ. Незнакомое описание, исключение, не Chromium, другая версия SDK — браузеру уходит то, что пришло, и
 * встреча идёт, как шла до правки. В журнале — одна строка на страницу, без самого описания: в нём адреса.
 *
 * ЕСЛИ ОТКАЗАЛ БРАУЗЕР. С правкой у одного номера кодека в связке две записи: с подсказкой и без. Chromium за этим следит:
 * пока только пишет в свой журнал, но умеет и отказать (`WebRTC-SdpBundlePayloadTypeCollisionCheck`), а включить это Chrome
 * может без выпуска. Тогда прежнее описание уходит тем же вызовом, и больше эта страница описаний не правит
 * ({@link giveUp}). Своего второго захода SDK мало: он отдаёт сырой ответ SFU, а в нём подсказка тоже только у нашей
 * отправки. Под той же проверкой SDK не держится и без правки — журнал, `backlog/journal/2026-12-28-entry-freeze.md`.
 *
 * ШИФРОВАНИЕ. Те же два вызова перехватывает охрана (`e2ee/media/guard.ts`). Порядок закреплён: охрана снаружи, правка под
 * ней, у самого браузера, — кто бы ни пришёл первым ({@link seatStartHint}). Обещание охраны от правки не зависит.
 *
 * Убрать, когда LiveKit перестанет менять подсказку в секциях приёма; как это узнать — `sdk-internals.test.ts`.
 */

/** Версия LiveKit, на которой правка проверена вживую. Другая — правка не включается. */
export const CHECKED_SDK = '2.26.3';

const NAME = 'x-google-start-bitrate';
const HINT = new RegExp(`^${NAME}=\\d+$`);

/** Чьё описание: своё или SFU. */
export type Side = 'local' | 'remote';
/** С каким направлением секция — наша отправка: в чужом описании оно названо с той стороны. */
const SENT: Record<Side, readonly string[]> = {
  local: ['sendonly', 'sendrecv'],
  remote: ['recvonly', 'sendrecv'],
};

/** Описание не той формы, что проверена. В сообщении — только название причины. */
export class Unfamiliar extends Error {}

/** Описание, где подсказка осталась только в секциях нашей отправки. Нечего менять — та же строка. */
export function hintWhereSent(sdp: string, side: Side): string {
  if (!sdp.includes(NAME)) return sdp;
  return sdp
    .split(/^(?=m=)/m)
    .map((section) => {
      if (!section.includes(NAME)) return section;
      if (!section.startsWith('m=video ')) throw new Unfamiliar('hint outside of video');
      const directions = section.match(/^a=(?:sendrecv|sendonly|recvonly|inactive)\r?$/gm) ?? [];
      if (directions.length !== 1) throw new Unfamiliar('direction');
      const next = withoutHint(section);
      return SENT[side].includes(directions[0]!.trim().slice(2)) ? section : next;
    })
    .join('');
}

/** Концы строк — вместе со строками: чьи были, такими и останутся. */
function withoutHint(section: string): string {
  return section
    .split(/(?<=\n)/)
    .map((line) => {
      if (!line.includes(NAME)) return line;
      const [, start, params, end] = /^(a=fmtp:\d+ )(.+?)(\r?\n?)$/.exec(line) ?? [];
      const rest = params?.split(';').filter((one) => !HINT.test(one));
      if (!rest || rest.some((one) => one.includes(NAME))) throw new Unfamiliar('hint format');
      return rest.length ? `${start}${rest.join(';')}${end}` : '';
    })
    .join('');
}

let on = false;
/** Браузер отказал правленому: до перезагрузки страницы описания больше не правятся. */
let refused = false;
let warned = false;
function note(reason: string) {
  if (!warned) console.warn(`[cord] start bitrate hint is left as it is: ${reason}`);
  warned = true;
}

function edited(description: unknown, side: Side): unknown {
  try {
    const { type, sdp } = (description ?? {}) as { type?: unknown; sdp?: unknown };
    if (typeof sdp !== 'string') return description;
    const next = hintWhereSent(sdp, side);
    return next === sdp ? description : { type, sdp: next };
  } catch (error) {
    // Чужое сообщение в журнал не идёт: в нём могло бы оказаться и описание.
    note(error instanceof Unfamiliar ? error.message : 'error');
    return description;
  }
}

function giveUp() {
  if (!refused)
    console.warn('[cord] start bitrate hint: the browser refused the edit, the page goes on without it');
  refused = true;
  on = false;
}

/** Метка на прототипе: перехват уже стоит. */
const SEATED = Symbol('cord.start-hint');
type Method = (this: RTCPeerConnection, ...args: unknown[]) => Promise<void>;
type Prototype = Record<'setLocalDescription' | 'setRemoteDescription', Method> & { [SEATED]?: boolean };

/**
 * Занять место у самого браузера; описаний до {@link installStartHint} не трогает. Зовут двое: правка — для себя, и охрана
 * шифрования — перед своими перехватами, чтобы встать снаружи и тогда, когда она на странице первая.
 *
 * @returns стоит ли перехват
 */
export function seatStartHint(): boolean {
  if (typeof RTCPeerConnection !== 'function') return false;
  const prototype = RTCPeerConnection.prototype as unknown as Prototype;
  if (prototype[SEATED]) return true;
  try {
    for (const [name, side] of [
      ['setLocalDescription', 'local'],
      ['setRemoteDescription', 'remote'],
    ] as const) {
      const native = prototype[name];
      prototype[name] = function (...args) {
        // Один довод — и только. Без него `setLocalDescription()` составляет описание сам. А прежняя форма, с обратными
        // вызовами, об отказе говорит им: второй попытки там не сделать, поэтому и правки нет. SDK ею не пользуется.
        const next = on && args.length === 1 ? edited(args[0], side) : args[0];
        if (next === args[0]) return native.apply(this, args);
        return native.call(this, next).catch(() =>
          native.apply(this, args).then(
            (value) => {
              giveUp();
              return value;
            },
            (error: unknown) => {
              // `InvalidStateError` — о соединении: закрыто или занято. О правке это не говорит ничего.
              if ((error as Error | undefined)?.name !== 'InvalidStateError') giveUp();
              throw error;
            },
          ),
        );
      };
    }
    prototype[SEATED] = true;
    return true;
  } catch {
    note('the browser keeps its methods');
    return false;
  }
}

/**
 * Включить правку — до первого соединения LiveKit. Проверена она в Chromium и на одной версии SDK, только там и работает;
 * Chrome на iPhone — WebKit, и `Chrome/` в его имени нет.
 *
 * @param sdk версия LiveKit, с которой собрана страница
 * @returns включена ли
 */
export function installStartHint(sdk: string): boolean {
  if (refused) return false;
  if (typeof RTCPeerConnection !== 'function' || !/Chrome\/\d/.test(navigator.userAgent)) return (on = false);
  if (sdk !== CHECKED_SDK) note(`livekit-client ${sdk} is not checked`);
  return (on = sdk === CHECKED_SDK && seatStartHint());
}
