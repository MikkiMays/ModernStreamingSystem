/**
 * Когда пробовать вернуть медиа на хороший путь: перезапуск ICE на живом соединении.
 *
 * ЗАЧЕМ (27.10.2026). Жалоба: «с мобильного интернета 8–10 кадров; перешёл на Wi-Fi — лучше не
 * стало, перезашёл во встречу — сразу 720p60». Воспроизведено зондом `scripts/path-probe.mjs`:
 * пропал UDP — медиа ушло на TCP, UDP вернулся — медиа так и осталось на TCP, навсегда. Причин две,
 * обе проверены опытом A/B на отдельном LiveKit:
 *
 * - сервер после обрыва ICE ставил участнику «только TCP» (`allow_tcp_fallback`) до конца сессии, и
 *   ни ICE restart, ни resume путь не возвращали — это выключено в `scripts/configure.mjs`;
 * - без такой метки браузер сам с TCP не уходит: выбранная пара живёт, пока жива, — сколько бы
 *   UDP ни было доступно. Возвращает только ICE restart: в новом раунде UDP выигрывает по приоритету.
 *
 * Поэтому, пока путь упорядоченный (TCP/TLS), ICE перезапускается: через 20 с, 40, 80 и 160 с — четыре
 * попытки, около пяти минут на эпизод. Тот же повод — отдача, которую давно душит канал: телефон,
 * подключившийся к Wi-Fi, держит прежнее соединение на сотовой сети, пока оно живо, и новый раунд ICE
 * пересаживает его на Wi-Fi. Тут первая попытка — через 45 с: узкий канал чаще просто узкий.
 * На TCP попытка — сначала проба UDP (`udp-probe.ts`): перезапуск на закрытом UDP роняет видео на минуты.
 *
 * iPhone (27.10.2026, cordcam): «мобильный интернет, 720p60, ~5 кадров; включил Wi-Fi — ничего».
 * Safari не называет причину тесноты (`qualityLimitationReason`, WebKit bug 261266), и признак
 * «канал душит» там не загорался никогда — сторож молчал. Теперь без названной причины признак — сама
 * частота (`starvedUplink`). И событие «сменилась сеть» Safari не даёт, а Wi-Fi включают в «Пункте
 * управления», не уходя со страницы: пока путь плохой (`troubled`), раз в 15 с сверяются свои сетевые
 * адреса (`local-networks.ts`) — появилась новая сеть, значит, `wake`.
 *
 * ПОЧЕМУ НЕ БЕСКОНЕЧНО. Не вышло за четыре попытки — UDP здесь закрыт или лучшего пути просто нет, и
 * пробовать до конца десятичасовой встречи — это сотня перезапусков впустую. Дальше планировщик молчит,
 * пока не случится событие, после которого путь мог стать другим (`wake`): браузер сказал о смене сети
 * (Chrome на Android), человек вернулся на страницу (на iPhone Wi-Fi включают в «Пункте управления» или
 * «Настройках» — Safari при этом уходит в фон), SDK переподключился. Тогда — новая серия, и первая
 * попытка сразу, если путь всё ещё плохой.
 *
 * ПРОБУЖДЕНИЕ НЕ СНИМАЕТ ПРЕДЕЛ (05.12.2026). Каждое `wake` обнуляло счётчик и давало попытку сразу, а
 * сессия зовёт `wake` после каждого (пере)подключения и на каждую подтверждённую смену сети: перезапуск
 * ICE и resume подгоняли друг друга без конца, в обход `MAX_ATTEMPTS`. Теперь новую серию начинает только
 * внешнее событие — сменились сети (`network`), вернулись на страницу (`visible`): путь и правда мог стать
 * другим. Раньше `WAKE_GAP_MS` после прошлой попытки (любой) оно попытку не даёт и счётчик не обнуляет, а
 * ждёт, и первый плохой замер после интервала начинает серию заново. Переподключение SDK (`reconnect`)
 * серию заново не начинает никогда: оно бывает следствием нашей же попытки (перезапуск ICE → resume →
 * `connected`), и сколько длится resume — 5 с или 40, — заранее не знать, так что любой порог по времени
 * оставлял бы цикл без конца. Внутри интервала после попытки переподключение отбрасывается вовсе; позже
 * (или если попыток ещё не было — после настоящего обрыва) оно лишь приближает очередную попытку той же
 * серии, и только пока предел не исчерпан. Без внешнего события — не больше `MAX_ATTEMPTS` перезапусков
 * на эпизод; эпизод, как и прежде, кончает минута хорошего пути. И общее правило для обоих родов: попытка,
 * приближенная любым пробуждением, — не раньше `WAKE_GAP_MS` после прошлой выданной, а любая выданная
 * попытка гасит ждущее переподключение: смена сети и следом resume не дают двух перезапусков подряд.
 *
 * БЕЗ СИГНАЛА ПЛАНИРОВЩИКА НЕ СПРАШИВАЮТ (05.12.2026). Пока встреча держится на живом пути без сигнала
 * (`session.ts`, `signalLost`), замеры сюда не приходят: перезапуск ICE по закрытому сигналу не согласовать,
 * и выданная попытка сгорала — одна из `MAX_ATTEMPTS` на эпизод, вместе с ждавшим пробуждением. Счётчик,
 * расписание и пробуждения переживают удержание как есть; вернулся сигнал — серия идёт дальше.
 *
 * На хорошем пути планировщик не делает ничего: замер — два готовых признака из статистики, которую
 * сессия и так читает раз в две секунды.
 *
 * Перезапуск ICE идёт по живому сигнальному сокету и не трогает дорожки: медиа идёт по старой паре,
 * пока новая не выбрана. Это не resume (`reconnect-plan.ts`), который закрывает сигнал, — в узком
 * канале тот хуже бездействия (R119).
 */
export interface PathSignals {
  /** ICE в `connected`: переподключение после обрыва — дело SDK, а не этого планировщика. */
  connected: boolean;
  /** Путь упорядоченный — TCP или TLS (`LinkState.ordered`). */
  ordered: boolean;
  /** Отдачу видео ограничивает канал, и это не разгон после публикации. */
  starved: boolean;
}

/** Что из плашки отдачи (`OutboundVideo`) нужно, чтобы решить, душит ли отдачу канал. */
export interface UplinkSample {
  /** `qualityLimitationReason`; `unknown` — браузер её не называет (Safari). */
  limitation: string;
  fps: number;
  targetFps: number;
  /** Сколько кадров даёт сама камера; не знаем — `undefined`. */
  sourceFps?: number;
  settling: boolean;
  dormant: boolean;
}

/**
 * Отдачу душит канал. Chrome и Firefox называют причину сами. Safari — нет, и там признак — частота:
 * меньше половины ожидаемой, а ожидаемая — выставленная, но не больше, чем даёт камера (камера на 30
 * при выставленных 60 — это не канал). Ноль кадров — камера на паузе, а не теснота.
 */
export function starvedUplink(sample: UplinkSample | null): boolean {
  if (!sample || sample.settling) return false;
  if (sample.limitation !== 'unknown') return sample.limitation === 'bandwidth';
  if (sample.dormant || sample.fps <= 0) return false;
  const expected = Math.min(sample.targetFps, sample.sourceFps || sample.targetFps);
  return sample.fps < expected / 2;
}

export const ORDERED_RETRY_MS = 20_000;
export const STARVED_RETRY_MS = 45_000;
/** Попыток на эпизод: 20 + 40 + 80 + 160 с — около пяти минут, дальше — только по событию. */
export const MAX_ATTEMPTS = 4;
/**
 * Сколько пути нужно быть хорошим, чтобы эпизод кончился. Признак «канал душит» мигает от замера к
 * замеру, и без этой минуты каждый просвет начинал бы серию заново — то есть попытки без конца.
 */
export const EPISODE_END_MS = 60_000;
/** Пробуждение даёт попытку не раньше, чем через столько после прошлой попытки. */
export const WAKE_GAP_MS = 20_000;
/**
 * Откуда пробуждение: у устройства сменились сети (`network`), человек вернулся на страницу (`visible`),
 * SDK переподключился (`reconnect`).
 */
export type WakeSource = 'network' | 'visible' | 'reconnect';

export class PathRetry {
  private badSince: number | null = null;
  private goodSince: number | null = null;
  private attempts = 0;
  private nextAt = 0;
  /** Когда планировщик последний раз дал попытку (любую — по событию или по расписанию). */
  private lastAttemptAt: number | null = null;
  /** Было внешнее событие, после которого путь мог стать другим: следующий плохой замер — новая серия. */
  private woken = false;
  /** SDK переподключился не вслед за нашей попыткой: следующий плохой замер — очередная попытка серии. */
  private reconnected = false;

  /** Очередной замер пути. @returns `true` — пора перезапустить ICE. */
  observe(signals: PathSignals, now: number): boolean {
    if (!signals.connected) return false;
    if (!signals.ordered && !signals.starved) {
      this.woken = false;
      this.reconnected = false;
      this.goodSince ??= now;
      // Минута хорошего пути заканчивает эпизод: следующий плохой начнёт серию заново.
      if (now - this.goodSince >= EPISODE_END_MS) {
        this.badSince = null;
        this.attempts = 0;
        this.nextAt = 0;
      }
      return false;
    }
    this.goodSince = null;
    this.badSince ??= now;
    if (this.woken) {
      // Пробуждение вскоре после попытки ждёт конца интервала и не обнуляет счётчик.
      if (this.tooSoon(now)) return false;
      this.woken = false;
      this.attempts = 0;
      return this.attempt(signals, now);
    }
    if (this.reconnected) {
      // Переподключение лишь приближает очередную попытку — в счёт той же серии, сверх предела ничего.
      if (this.tooSoon(now)) return false;
      this.reconnected = false;
      if (this.attempts < MAX_ATTEMPTS) return this.attempt(signals, now);
    }
    const wait = signals.ordered ? ORDERED_RETRY_MS : STARVED_RETRY_MS;
    if (this.attempts >= MAX_ATTEMPTS || now - this.badSince < wait || now < this.nextAt) return false;
    return this.attempt(signals, now);
  }

  /** Путь сейчас плохой или был плохим меньше минуты назад: стоит следить, не появилась ли другая сеть. */
  get troubled() {
    return this.badSince !== null;
  }

  /**
   * Сменилась сеть, вернулись на страницу, SDK переподключился — путь мог стать другим. Переподключение
   * вскоре после нашей же попытки — её следствие, а не новость: отбрасывается; позже — только приближает
   * очередную попытку серии. Новую серию начинает лишь внешнее событие.
   */
  wake(source: WakeSource, now: number) {
    if (source !== 'reconnect') {
      this.woken = true;
      return;
    }
    if (this.tooSoon(now)) return;
    this.reconnected = true;
  }

  /** Попытка по пробуждению — не раньше `WAKE_GAP_MS` после прошлой, какой бы та ни была. */
  private tooSoon(now: number) {
    return this.lastAttemptAt !== null && now - this.lastAttemptAt < WAKE_GAP_MS;
  }

  private attempt(signals: PathSignals, now: number) {
    const wait = signals.ordered ? ORDERED_RETRY_MS : STARVED_RETRY_MS;
    this.attempts++;
    this.lastAttemptAt = now;
    // Ждавшее переподключение этой попыткой и отвечено; внешнее событие ждёт своего (новая серия).
    this.reconnected = false;
    this.nextAt = now + wait * 2 ** this.attempts;
    return true;
  }
}

/** Чем кончилась попытка сторожа пути: путь наладился, остался плохим — или её отменила проба UDP. */
export type RetryOutcome = 'recovered' | 'unchanged' | 'skipped';

/** Сколько после перезапуска ICE ждать вердикта: новая пара выбирается за секунды, дольше — уже не от него. */
export const RETRY_VERDICT_MS = 20_000;

/**
 * Попытки сторожа пути и их исход — в сводку приёма и итог звонка (М2, расследование замираний 20.12.2026).
 *
 * ЗАЧЕМ. Сторож перезапускает ICE, пока путь упорядоченный или отдачу душит канал, но никто не считал, сколько
 * раз и помогло ли. Отсюда и неотвеченный вопрос расследования: не уходит ли перезапуск на закрытый UDP там, где
 * оператор пропускает порт пробы (3478), но не медиапорты. Исход `unchanged` на упорядоченном пути — ответ.
 *
 * Здесь только счёт: `started` — ICE перезапущен, `skipped` — проба UDP сказала «закрыт» и перезапуска не было,
 * `observe` — очередной замер пути (плохой — упорядоченный или душит канал).
 */
export class RetryLog {
  private pendingSince: number | null = null;
  private outcomes: RetryOutcome[] = [];

  skipped() {
    this.outcomes.push('skipped');
  }

  started(now: number) {
    // Прежняя попытка вердикта не дождалась, а путь всё ещё просит новую — значит, не помогла.
    if (this.pendingSince !== null) this.outcomes.push('unchanged');
    this.pendingSince = now;
  }

  observe(bad: boolean, now: number) {
    if (this.pendingSince === null) return;
    if (!bad) this.outcomes.push('recovered');
    else if (now - this.pendingSince >= RETRY_VERDICT_MS) this.outcomes.push('unchanged');
    else return;
    this.pendingSince = null;
  }

  /** Исходы с прошлого вызова. */
  take(): RetryOutcome[] {
    const taken = this.outcomes;
    this.outcomes = [];
    return taken;
  }
}
