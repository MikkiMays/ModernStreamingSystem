package dev.mikki.stream.activity;

import dev.mikki.stream.room.RoomState;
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
import java.util.*;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

/**
 * Качество связи глазами браузеров ({@code POST /api/v1/rooms/{id}/client-report}, {@code
 * docs/observability.md} §15): в конце звонка браузер присылает короткий итог — оборот, потери,
 * джиттер, битрейт приёма, замирания картинки, путь и кодек, — и он ложится в строку встречи {@code
 * meeting_stats} суммами (V12).
 *
 * <p>ПРИВАТНОСТЬ (П8). Только числа в пределах и слова из перечислений: ни имени, ни адреса, ни
 * номера участника в итоге нет, в строке встречи — тоже. В метрики — те же числа с меткой пути
 * ({@code path}: перечисление).
 *
 * <p>ВСТРЕЧА — В СМЫСЛЕ П7. Итог ложится во встречу, которая идёт или шла в комнате ({@code
 * startedAt}); звонок одного человека встречей не был, и его итогу лечь некуда. Вход из прошлой
 * встречи той же комнаты (до повторного открытия из избранного) в новую не засчитывается.
 */
@Component
public class ClientQuality {
  /**
   * Пути связи — как их называет браузер ({@code media/link-quality.ts}). {@code relay-tls} —
   * ретранслятор по TLS на 443 (R149): по нему видно, кого из людей спас режим {@code strict}.
   */
  public static final String PATHS = "direct-udp|direct-tcp|relay-udp|relay-tcp|relay-tls|unknown";

  /** Кодеки картинки, которые клиент называет по имени; остальное — {@code other}. */
  public static final String CODECS = "vp8|vp9|h264|h265|av1|other";

  /** Сессия аналитики страницы ({@code contracts/insight.md} §1): 16–64 знака base64url. */
  public static final String SID = "^[A-Za-z0-9_-]{16,64}$";

  /**
   * Разрезы качества (М1, М2 — расследование замираний камеры 20.12.2026) — одним объектом и в
   * сводке приёма раз в десять секунд ({@link RxQuality.Net}), и в итоге звонка ({@link Report}):
   * замирания по источнику видео и по длительности, паузы видео от SFU, исходы попыток сторожа
   * пути. Каждое поле необязательно: {@code null} — не было или клиент не считал.
   */
  public record QualityDetail(
      /** Замираний чужих камер, показа экрана и видео служебного участника (кинозал). */
      @Min(0) @Max(100_000) Integer freezesCamera,
      @Min(0) @Max(100_000) Integer freezesScreen,
      @Min(0) @Max(100_000) Integer freezesCinema,
      /** Замираний не длиннее 0,3 с, 1 с, 3 с и длиннее трёх секунд. */
      @Min(0) @Max(100_000) Integer freezeLe300,
      @Min(0) @Max(100_000) Integer freezeLe1s,
      @Min(0) @Max(100_000) Integer freezeLe3s,
      @Min(0) @Max(100_000) Integer freezeGt3s,
      /** Сколько раз SFU ставил чужое видео на паузу и сколько секунд не слал. */
      @Min(0) @Max(100_000) Integer pauses,
      @Min(0) @Max(86_400) Integer pauseSeconds,
      /**
       * Попытки сторожа пути (перезапуск ICE): путь наладился, остался плохим, попытку отменила
       * проба UDP.
       */
      @Min(0) @Max(1_000) Integer retriesRecovered,
      @Min(0) @Max(1_000) Integer retriesUnchanged,
      @Min(0) @Max(1_000) Integer retriesSkipped) {}

  /**
   * Итог звонка одного входа. {@code null} — величины не было (браузер её не отдаёт или звонок без
   * приёма). Пределы — с запасом над тем, что бывает, и ниже того, что могло бы испортить средние.
   */
  public record Report(
      @Min(0) @Max(86_400) int seconds,
      @Min(0) @Max(60_000) Integer rttMs,
      @DecimalMin("0") @DecimalMax("100") Double lossPercent,
      @Min(0) @Max(60_000) Integer jitterMs,
      @Min(0) @Max(1_000_000) Integer bitrateKbps,
      @Min(0) @Max(100_000) int freezes,
      @Min(0) @Max(86_400) int freezeSeconds,
      @Min(0) @Max(86_400) int lossySeconds,
      @NotNull @Pattern(regexp = PATHS) String path,
      @Pattern(regexp = CODECS) String codec,
      /**
       * Кодек своей отдачи — тот, которым ушло больше всего (R152); {@code null} — видео не
       * публиковали или веб старее ядра.
       */
      @Pattern(regexp = CODECS) String publishCodec,
      /**
       * Сессия аналитики страницы (М1): по ней служба {@code insight} находит платформу входа. Ядро
       * её не хранит — только передаёт с фактом {@code call}. {@code null} — веб старее ядра или
       * аналитика на странице не шла.
       */
      @Pattern(regexp = SID) String sid,
      /** Разрезы за весь звонок; {@code null} — веб старее ядра или сказать нечего. */
      @Valid QualityDetail detail) {
    public Report(
        int seconds,
        Integer rttMs,
        Double lossPercent,
        Integer jitterMs,
        Integer bitrateKbps,
        int freezes,
        int freezeSeconds,
        int lossySeconds,
        String path,
        String codec,
        String publishCodec) {
      this(
          seconds,
          rttMs,
          lossPercent,
          jitterMs,
          bitrateKbps,
          freezes,
          freezeSeconds,
          lossySeconds,
          path,
          codec,
          publishCodec,
          null,
          null);
    }

    public Report(
        int seconds,
        Integer rttMs,
        Double lossPercent,
        Integer jitterMs,
        Integer bitrateKbps,
        int freezes,
        int freezeSeconds,
        int lossySeconds,
        String path,
        String codec) {
      this(
          seconds,
          rttMs,
          lossPercent,
          jitterMs,
          bitrateKbps,
          freezes,
          freezeSeconds,
          lossySeconds,
          path,
          codec,
          null,
          null,
          null);
    }
  }

  private final JdbcClient jdbc;
  private final MeterRegistry registry;
  private final InsightFacts facts;

  public ClientQuality(JdbcClient jdbc, MeterRegistry registry, InsightFacts facts) {
    this.jdbc = jdbc;
    this.registry = registry;
    this.facts = facts;
  }

  /**
   * Засчитать итог входа {@code member} во встречу комнаты. {@code false} — встречи не было (один
   * человек, вход из прошлой встречи) или её строки нет: в сумму встречи итог не лёг.
   *
   * <p>СТРОКОЙ НА ВХОД (М1). Сумма на встречу не отвечает на вопрос «у кого замирало»: путь, кодек
   * и замирания одного входа в ней растворяются. Поэтому итог человека уходит ещё и фактом {@code
   * call} службе аналитики ({@link InsightFacts#call}) — с родом клиента {@code client} ({@link
   * ClientKind}) и, если встречи не было, тоже: аналитике важен вход, а не встреча.
   */
  public boolean record(RoomState room, RoomState.Member member, Report report, String client) {
    meter(report);
    if (member.human()) facts.call(room.id, room.profiles.get(member.id), client, report);
    if (room.startedAt == null || !member.human()) return false;
    if (room.openedAt != null && member.joinedAt < room.openedAt) return false;
    boolean relay = report.path().startsWith("relay");
    int updated =
        jdbc.sql(
                "UPDATE meeting_stats SET quality_reports=quality_reports+1,"
                    + " quality_seconds=quality_seconds+?, lossy_seconds=lossy_seconds+?,"
                    + " rtt_ms_sum=rtt_ms_sum+?, rtt_reports=rtt_reports+?,"
                    + " rtt_ms_max=GREATEST(rtt_ms_max,?),"
                    + " loss_permille_sum=loss_permille_sum+?, loss_reports=loss_reports+?,"
                    + " jitter_ms_sum=jitter_ms_sum+?, jitter_reports=jitter_reports+?,"
                    + " bitrate_kbps_sum=bitrate_kbps_sum+?, bitrate_reports=bitrate_reports+?,"
                    + " freezes=freezes+?, freeze_seconds=freeze_seconds+?,"
                    + " relay_reports=relay_reports+?, codecs=? WHERE room_id=? AND started_at=?")
            .params(
                report.seconds(),
                Math.min(report.lossySeconds(), report.seconds()),
                orZero(report.rttMs()),
                present(report.rttMs()),
                orZero(report.rttMs()),
                report.lossPercent() == null ? 0 : Math.round(report.lossPercent() * 10),
                present(report.lossPercent()),
                orZero(report.jitterMs()),
                present(report.jitterMs()),
                orZero(report.bitrateKbps()),
                present(report.bitrateKbps()),
                report.freezes(),
                Math.min(report.freezeSeconds(), report.seconds()),
                relay ? 1 : 0,
                codecs(room, report.codec(), report.publishCodec()),
                room.id,
                room.startedAt)
            .update();
    return updated > 0;
  }

  /**
   * Слова кодеков встречи: уже записанные, кодек приёма и кодек отдачи этого входа, по алфавиту,
   * без повторов. Отдача — тоже кодек встречи: её кто-то принимает, даже если сам издатель не
   * смотрел.
   */
  private String codecs(RoomState room, String codec, String publishCodec) {
    var known =
        jdbc.sql("SELECT codecs FROM meeting_stats WHERE room_id=? AND started_at=?")
            .params(room.id, room.startedAt)
            .query(String.class)
            .optional()
            .orElse("");
    var all = new TreeSet<String>();
    if (!known.isBlank()) all.addAll(Arrays.asList(known.split(" ")));
    if (codec != null) all.add(codec);
    if (publishCodec != null) all.add(publishCodec);
    return String.join(" ", all);
  }

  private void meter(Report report) {
    Counter.builder("cord.client.reports")
        .description("Итоги звонков от браузеров по пути связи")
        .tag("path", report.path())
        .register(registry)
        .increment();
    if (report.rttMs() != null)
      summary("cord.client.rtt", "Оборот (RTT) звонка по итогу браузера, с", report.path())
          .record(report.rttMs() / 1000.0);
    if (report.jitterMs() != null)
      summary("cord.client.jitter", "Джиттер приёма по итогу браузера, с", report.path())
          .record(report.jitterMs() / 1000.0);
    if (report.lossPercent() != null)
      summary("cord.client.loss", "Доля потерянных пакетов по итогу браузера", report.path())
          .record(report.lossPercent() / 100);
    if (report.freezes() > 0)
      Counter.builder("cord.client.freezes")
          .description("Замирания картинки по итогам браузеров")
          .register(registry)
          .increment(report.freezes());
  }

  private DistributionSummary summary(String name, String description, String path) {
    return DistributionSummary.builder(name)
        .description(description)
        .tag("path", path)
        .serviceLevelObjectives(0.01, 0.05, 0.1, 0.2, 0.4, 1)
        .register(registry);
  }

  private static long orZero(Number value) {
    return value == null ? 0 : value.longValue();
  }

  private static int present(Object value) {
    return value == null ? 0 : 1;
  }
}
