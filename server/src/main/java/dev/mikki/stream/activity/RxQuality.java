package dev.mikki.stream.activity;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.DistributionSummary;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.util.List;
import java.util.Set;
import org.springframework.stereotype.Component;

/**
 * Сводки приёма от браузеров раз в десять секунд ({@code POST /api/v1/rooms/{id}/quality}, W1b шаг
 * 4, {@code docs/observability.md} §4): что слышит человек на самом деле — заглушка NetEq, её
 * события, потери и запас буфера по классу дорожки.
 *
 * <p>ЗАЧЕМ. Куратор меряет путь через SFU на самой машине, итог звонка ({@link ClientQuality})
 * приходит один раз в конце. Между ними — пустота: «музыка лагает» нельзя было увидеть графиком,
 * пока разговор идёт. Сводка раз в 10 с — те же числа, что решают запас буфера у клиента ({@code
 * media/playout.ts}), гистограммами Micrometer: доля заглушки, запас, провалы в минуту.
 *
 * <p>ОТДАЧА (R152). Рядом с приёмом — своя отдача за то же окно: каким кодеком, в железе или
 * процессором, сколько секунд кодировщик ограничивали процессор и канал, и смены кодека с причиной.
 * Отсюда доли кодеков и HW/SW по источнику на панели «Cord — медиа»: «работает ли гибкий кодек»
 * видно графиком, а не со слов. Метры — {@code cord.client.publish.seconds}, {@code
 * cord.client.tx.limited.seconds}, {@code cord.client.codec.switch}.
 *
 * <p>МУЗЫКА (06.12.2026). Слушатель играет трек файлом по общим часам службы или, откатившись,
 * живой дорожкой бота ({@link Music}). Доля способов, расхождение с часами, подгрузки и причины
 * отката — {@code cord.music.playback.reports}, {@code cord.music.drift.ms}, {@code
 * cord.music.stalls}, {@code cord.music.fallback}: работает ли локальное воспроизведение у людей,
 * видно графиком.
 *
 * <p>ПРИВАТНОСТЬ (П8). В сводке — класс дорожки, источник, кодек и причины из перечислений и числа
 * в пределах; ни номера дорожки, ни участника, ни видеокарты. Сводка никуда не ложится: только
 * метры.
 */
@Component
public class RxQuality {
  /** Классы дорожек — как их зовёт клиент ({@code media/playout.ts}: {@code PlayoutClass}). */
  public static final String KINDS = "conversation|media|video";

  /** Дорожек в одной сводке — больше четырёх классов не бывает; лишнее — не сводка. */
  public static final int MAX_TRACKS = 8;

  /** Одна дорожка за десять секунд: разности счётчиков inbound-rtp и запас буфера. */
  public record RxTrack(
      @NotNull @Pattern(regexp = KINDS) String kind,
      /** Отсчётов заглушки за окно без тишины DTX. */
      @Min(0) @Max(100_000_000) long concealed,
      /** Отсчётов получено за окно. */
      @Min(0) @Max(100_000_000) long total,
      /** Сколько раз заглушка начиналась — слышимые провалы. */
      @Min(0) @Max(100_000) int events,
      @Min(0) @Max(1_000_000) int lost,
      /** Запас буфера, который клиент просит у приёмника, мс. */
      @Min(0) @Max(10_000) int targetMs,
      /** Фактическая задержка буфера, мс; {@code null} — не измерена. */
      @Min(0) @Max(60_000) Integer delayMs) {}

  /**
   * Источники отдачи — как их зовёт клиент ({@code media/codec-planner.ts}: {@code PublishSource}).
   */
  public static final String SOURCES = "camera|screen";

  /** Кодеки отдачи — те же слова, что у итога звонка ({@link ClientQuality#CODECS}). */
  public static final String CODECS = ClientQuality.CODECS;

  /** Кодировщик в железе, процессором или браузер не сказал. */
  public static final String ENGINES = "hw|sw|unknown";

  /** Почему сменили кодек ({@code codec-planner.ts}: {@code SwitchReason}). */
  public static final String SWITCH_REASONS = "cpu|encode-time|software|restore|viewers|level";

  /** Кодеки, между которыми ходит смена, — без {@code other}: его не выбирает политика. */
  public static final String SWITCH_CODECS = "vp8|vp9|h264|h265|av1";

  /** Записей отдачи в сводке: два источника, по смене кодека посреди окна. */
  public static final int MAX_TX = 4;

  /** Смен кодека в сводке: между сменами одного источника не меньше 30 с. */
  public static final int MAX_SWITCHES = 8;

  /** Отдача одного источника одним кодеком за окно; секунды — по часам кодировщика. */
  public record TxTrack(
      @NotNull @Pattern(regexp = SOURCES) String source,
      @NotNull @Pattern(regexp = CODECS) String codec,
      @NotNull @Pattern(regexp = ENGINES) String hw,
      @DecimalMin("0") @DecimalMax("60") double seconds,
      @DecimalMin("0") @DecimalMax("60") double cpuSeconds,
      @DecimalMin("0") @DecimalMax("60") double bandwidthSeconds,
      @DecimalMin("0") @DecimalMax("60") double otherSeconds) {}

  /** Смена кодека отдачи. */
  public record TxSwitch(
      @NotNull @Pattern(regexp = SOURCES) String source,
      @NotNull @Pattern(regexp = SWITCH_CODECS) String from,
      @NotNull @Pattern(regexp = SWITCH_CODECS) String to,
      @NotNull @Pattern(regexp = SWITCH_REASONS) String reason) {}

  /** Потолок счётчика байт в сводке: десять секунд на гигабитном канале — на два порядка меньше. */
  public static final long MAX_BYTES = 100_000_000_000L;

  /**
   * Путь до медиаузла и свой микрофон за окно (R239) — только для факта {@code quality} аналитики:
   * доля потерянных пакетов приёма, оборот, шёл ли звонок через TURN, замирания принятого видео,
   * переподключения и секунды включённого микрофона. Каждое поле необязательно: чего клиент не
   * измерил, того в факте нет. {@code detail} (М2) — разрезы за окно: что замирало и надолго ли,
   * паузы SFU, исходы сторожа пути; они ложатся в метры ({@link #detail}), а в факт не идут —
   * строкой на вход их несёт итог звонка ({@link InsightFacts#call}).
   */
  public record Net(
      @DecimalMin("0") @DecimalMax("1") Double loss,
      @Min(0) @Max(60_000) Integer rttMs,
      Boolean relay,
      @Min(0) @Max(100_000) Integer freezes,
      @Min(0) @Max(1_000) Integer reconnects,
      @DecimalMin("0") @DecimalMax("60") Double micSeconds,
      @Valid ClientQuality.QualityDetail detail) {
    public Net(
        Double loss,
        Integer rttMs,
        Boolean relay,
        Integer freezes,
        Integer reconnects,
        Double micSeconds) {
      this(loss, rttMs, relay, freezes, reconnects, micSeconds, null);
    }
  }

  /**
   * Как слушатель играет музыку встречи ({@code media/music-player.ts}): файлом по общим часам или
   * живой дорожкой бота. Якоря и скобки Bean Validation не нужны (там строка сверяется целиком), но
   * шаблон уходит в {@code pattern} контракта, а JSON Schema ищет подстроку: без них схема
   * пропустила бы {@code xlocalx}, которое ядро отвергнет.
   */
  public static final String MUSIC_MODES = "^(local|live)$";

  /**
   * Почему файл по часам уступил живой дорожке, которые ядро знает ({@code music-player.ts}: {@code
   * FallbackReason}, и {@code feed} — лента состояния молчит, {@code media/session.ts}). Только для
   * метки: остальное — {@code other}.
   */
  public static final Set<String> MUSIC_FALLBACKS =
      Set.of("unsupported", "clock", "no-url", "format", "stalled", "blocked", "feed");

  /**
   * Причина отката в сводке — любое короткое слово, а не перечисление: причины растут у веба
   * быстрее, чем выкатывается ядро, и новая причина не должна ронять всю сводку (приём, отдачу,
   * факт аналитики). Набор значений метки ограничивает {@link #MUSIC_FALLBACKS}.
   */
  public static final String MUSIC_FALLBACK_WORD = "^[a-z][a-z-]{0,23}$";

  /**
   * Музыка за окно (план «музыка по общим часам», задача 9). Есть, только когда музыка во встрече
   * играет. Отсюда доля слушателей по способу, расхождение с часами и причины отката — графиком, а
   * не со слов «у меня отстаёт».
   */
  public record Music(
      @NotNull @Pattern(regexp = MUSIC_MODES) String mode,
      /** Медиана |расхождения| места с общими часами за окно, мс; только у {@code local}. */
      @Min(0) @Max(10_000) Integer driftMs,
      /** Новых остановок на подгрузку за окно. */
      @Min(0) @Max(1_000) Integer stalls,
      /** Причина отката на живую дорожку; {@code null} — отката не было. */
      @Pattern(regexp = MUSIC_FALLBACK_WORD) String fallback) {}

  /**
   * Сводка за окно. {@code tx} и {@code switches} пришли с R152 и необязательны: веб старее ядра
   * (пока выкатка идёт) шлёт только приём. {@code bytesUp} и {@code bytesDown} (R239) — сколько
   * байт клиент отдал и принял с прошлой сводки, {@code net} — путь до узла и микрофон; тоже
   * необязательны и идут только в факт {@code quality} для аналитики встреч. {@code music} — как
   * играет музыка встречи; необязательна: прежний веб её не шлёт, а ядро старее веба поле
   * пропускает (Jackson неизвестное не отвергает).
   */
  public record RxSummary(
      @NotNull @Size(max = MAX_TRACKS) List<@Valid RxTrack> tracks,
      @Size(max = MAX_TX) List<@Valid TxTrack> tx,
      @Size(max = MAX_SWITCHES) List<@Valid TxSwitch> switches,
      @Min(0) @Max(MAX_BYTES) Long bytesUp,
      @Min(0) @Max(MAX_BYTES) Long bytesDown,
      @Valid Net net,
      @Valid Music music) {
    public RxSummary(List<RxTrack> tracks) {
      this(tracks, null, null, null, null, null, null);
    }

    public RxSummary(
        List<RxTrack> tracks,
        List<TxTrack> tx,
        List<TxSwitch> switches,
        Long bytesUp,
        Long bytesDown) {
      this(tracks, tx, switches, bytesUp, bytesDown, null, null);
    }

    public RxSummary(
        List<RxTrack> tracks,
        List<TxTrack> tx,
        List<TxSwitch> switches,
        Long bytesUp,
        Long bytesDown,
        Net net) {
      this(tracks, tx, switches, bytesUp, bytesDown, net, null);
    }
  }

  private final MeterRegistry registry;

  public RxQuality(MeterRegistry registry) {
    this.registry = registry;
  }

  public void record(RxSummary summary) {
    Counter.builder("cord.rx.reports")
        .description("Сводки приёма от браузеров")
        .register(registry)
        .increment();
    for (var track : summary.tracks()) {
      var kind = track.kind();
      if (track.total() > 0)
        DistributionSummary.builder("cord.rx.conceal.ratio")
            .description("Доля отсчётов заглушки за 10 с по классу дорожки")
            .tag("kind", kind)
            .serviceLevelObjectives(0.001, 0.004, 0.01, 0.03, 0.1, 0.3)
            .register(registry)
            .record(Math.min(1.0, (double) track.concealed() / track.total()));
      DistributionSummary.builder("cord.rx.target.ms")
          .description("Запас буфера приёма, который просит клиент, мс")
          .tag("kind", kind)
          .serviceLevelObjectives(60, 120, 200, 400, 800, 1500, 2500)
          .register(registry)
          .record(track.targetMs());
      if (track.delayMs() != null)
        DistributionSummary.builder("cord.rx.delay.ms")
            .description("Фактическая задержка буфера приёма, мс")
            .tag("kind", kind)
            .serviceLevelObjectives(60, 120, 200, 400, 800, 1500, 2500)
            .register(registry)
            .record(track.delayMs());
      count(
          "cord.rx.concealment.events", "Слышимые провалы (начала заглушки)", kind, track.events());
      count("cord.rx.packets.lost", "Потерянные пакеты по отчётам приёма", kind, track.lost());
      count("cord.rx.samples", "Отсчётов получено по отчётам приёма", kind, track.total());
      count(
          "cord.rx.concealed.samples",
          "Отсчётов заглушки по отчётам приёма",
          kind,
          track.concealed());
    }
    if (summary.tx() != null)
      for (var tx : summary.tx()) {
        if (tx.seconds() > 0)
          Counter.builder("cord.client.publish.seconds")
              .description("Секунды отдачи видео по источнику, кодеку и железу (сводки браузеров)")
              .tag("source", tx.source())
              .tag("codec", tx.codec())
              .tag("hw", tx.hw())
              .register(registry)
              .increment(tx.seconds());
        limited(tx.source(), "cpu", Math.min(tx.cpuSeconds(), tx.seconds()));
        limited(tx.source(), "bandwidth", Math.min(tx.bandwidthSeconds(), tx.seconds()));
        limited(tx.source(), "other", Math.min(tx.otherSeconds(), tx.seconds()));
      }
    if (summary.switches() != null)
      for (var change : summary.switches())
        Counter.builder("cord.client.codec.switch")
            .description("Смены кодека отдачи по источнику, направлению и причине")
            .tag("source", change.source())
            .tag("from", change.from())
            .tag("to", change.to())
            .tag("reason", change.reason())
            .register(registry)
            .increment();
    if (summary.music() != null) music(summary.music());
    if (summary.net() != null && summary.net().detail() != null) detail(summary.net().detail());
  }

  /**
   * Разрезы качества за окно (М2): замирания по источнику видео и по длительности, паузы видео от
   * SFU, исходы сторожа пути. Метки {@code kind} у этих метров нет намеренно: одноимённую метку
   * цели сбор ставит поверх ({@code infra/monitoring/scrape.yml}, М4).
   */
  private void detail(ClientQuality.QualityDetail detail) {
    labelled(
        "cord.rx.freezes",
        "Замирания принятого видео по источнику (сводки приёма)",
        "source",
        "camera",
        detail.freezesCamera());
    labelled(
        "cord.rx.freezes",
        "Замирания принятого видео по источнику (сводки приёма)",
        "source",
        "screen",
        detail.freezesScreen());
    labelled(
        "cord.rx.freezes",
        "Замирания принятого видео по источнику (сводки приёма)",
        "source",
        "cinema",
        detail.freezesCinema());
    var lengths = "Замирания принятого видео по длительности (сводки приёма)";
    labelled("cord.rx.freeze.lengths", lengths, "length", "le300ms", detail.freezeLe300());
    labelled("cord.rx.freeze.lengths", lengths, "length", "le1s", detail.freezeLe1s());
    labelled("cord.rx.freeze.lengths", lengths, "length", "le3s", detail.freezeLe3s());
    labelled("cord.rx.freeze.lengths", lengths, "length", "gt3s", detail.freezeGt3s());
    plain("cord.rx.video.pauses", "Паузы чужого видео от SFU (сводки приёма)", detail.pauses());
    plain(
        "cord.rx.video.pause.seconds",
        "Секунды, когда SFU не слал зрителю видео (сводки приёма)",
        detail.pauseSeconds());
    var retries = "Попытки сторожа пути (перезапуск ICE) по исходу";
    labelled(
        "cord.client.path.retries", retries, "outcome", "recovered", detail.retriesRecovered());
    labelled(
        "cord.client.path.retries", retries, "outcome", "unchanged", detail.retriesUnchanged());
    labelled("cord.client.path.retries", retries, "outcome", "skipped", detail.retriesSkipped());
  }

  private void labelled(String name, String description, String tag, String value, Integer amount) {
    if (amount == null || amount <= 0) return;
    Counter.builder(name)
        .description(description)
        .tag(tag, value)
        .register(registry)
        .increment(amount);
  }

  private void plain(String name, String description, Integer amount) {
    if (amount == null || amount <= 0) return;
    Counter.builder(name).description(description).register(registry).increment(amount);
  }

  /**
   * Музыка: сводка по способу (доля слушателей — отношение {@code local} к {@code live}),
   * расхождение — только у файла по часам (у живой дорожки сравнивать не с чем), подгрузки и
   * причина отката. Причина считается в каждой сводке, пока слушатель на живой дорожке, — те же
   * окна, что у {@code mode=live}; незнакомая ядру причина — {@code other}, чтобы слово от клиента
   * не стало новой меткой.
   */
  private void music(Music music) {
    Counter.builder("cord.music.playback.reports")
        .description("Сводки слушателей музыки по способу: файл по общим часам или живая дорожка")
        .tag("mode", music.mode())
        .register(registry)
        .increment();
    if ("local".equals(music.mode()) && music.driftMs() != null)
      DistributionSummary.builder("cord.music.drift.ms")
          .description("Медиана расхождения места музыки с общими часами за окно, мс")
          .serviceLevelObjectives(5, 10, 15, 25, 40, 80, 150, 250)
          .register(registry)
          .record(music.driftMs());
    if (music.stalls() != null && music.stalls() > 0)
      Counter.builder("cord.music.stalls")
          .description("Остановки музыки на подгрузку файла")
          .register(registry)
          .increment(music.stalls());
    if (music.fallback() != null)
      Counter.builder("cord.music.fallback")
          .description("Сводки, где музыка ушла на живую дорожку, по причине")
          .tag("reason", MUSIC_FALLBACKS.contains(music.fallback()) ? music.fallback() : "other")
          .register(registry)
          .increment();
  }

  private void limited(String source, String reason, double seconds) {
    if (seconds <= 0) return;
    Counter.builder("cord.client.tx.limited.seconds")
        .description("Секунды, когда кодировщик отдачи ограничивали процессор, канал или прочее")
        .tag("source", source)
        .tag("reason", reason)
        .register(registry)
        .increment(seconds);
  }

  private void count(String name, String description, String kind, double amount) {
    if (amount <= 0) return;
    Counter.builder(name)
        .description(description)
        .tag("kind", kind)
        .register(registry)
        .increment(amount);
  }
}
