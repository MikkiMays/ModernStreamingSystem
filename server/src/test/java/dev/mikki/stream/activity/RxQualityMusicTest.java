package dev.mikki.stream.activity;

import static org.assertj.core.api.Assertions.assertThat;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import jakarta.validation.Validation;
import jakarta.validation.Validator;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * Музыка в сводке качества (план «музыка по общим часам», задача 9): как слушатель её играет —
 * файлом по общим часам ({@code local}) или живой дорожкой бота ({@code live}), на сколько
 * расходится с часами, сколько раз вставал на подгрузку и почему откатился. Сводка прежнего веба
 * без поля — как раньше; способ не из перечисления — нарушение, как у прочих полей сводки, а
 * причина отката — любое короткое слово, незнакомое ядру считается как {@code other}.
 */
class RxQualityMusicTest {
  static final Validator validator = Validation.buildDefaultValidatorFactory().getValidator();

  final SimpleMeterRegistry registry = new SimpleMeterRegistry();
  final RxQuality quality = new RxQuality(registry);

  static RxQuality.RxSummary summary(RxQuality.Music music) {
    return new RxQuality.RxSummary(List.of(), null, null, null, null, null, music);
  }

  @Test
  void musicBecomesMetersByModeDriftStallsAndReason() {
    quality.record(summary(new RxQuality.Music("local", 12, 2, null)));
    quality.record(summary(new RxQuality.Music("live", null, 0, "stalled")));
    assertThat(registry.counter("cord.music.playback.reports", "mode", "local").count())
        .isEqualTo(1.0);
    assertThat(registry.counter("cord.music.playback.reports", "mode", "live").count())
        .isEqualTo(1.0);
    assertThat(registry.summary("cord.music.drift.ms").totalAmount()).isEqualTo(12.0);
    assertThat(registry.counter("cord.music.stalls").count()).isEqualTo(2.0);
    assertThat(registry.counter("cord.music.fallback", "reason", "stalled").count()).isEqualTo(1.0);
    // Сводка без поля (прежний веб) — как раньше: приём посчитан, музыкальных метров не
    // прибавилось.
    quality.record(new RxQuality.RxSummary(List.of()));
    assertThat(registry.counter("cord.rx.reports").count()).isEqualTo(3.0);
    assertThat(registry.counter("cord.music.playback.reports", "mode", "local").count())
        .isEqualTo(1.0);
    assertThat(registry.counter("cord.music.playback.reports", "mode", "live").count())
        .isEqualTo(1.0);
  }

  /**
   * Расхождение есть только у файла по часам: у живой дорожки сравнивать не с чем, число от неё —
   * шум в гистограмме. Лента молчит ({@code feed}, задача 7) — тоже причина отката.
   */
  @Test
  void driftIsMeasuredOnlyForLocalPlayback() {
    quality.record(summary(new RxQuality.Music("live", 30, 0, "feed")));
    quality.record(summary(new RxQuality.Music("local", null, 0, null)));
    assertThat(registry.summary("cord.music.drift.ms").count()).isZero();
    assertThat(registry.counter("cord.music.fallback", "reason", "feed").count()).isEqualTo(1.0);
    assertThat(registry.find("cord.music.stalls").counter()).isNull();
  }

  @Test
  void aSummaryWithoutMusicLeavesNoMusicMeters() {
    quality.record(new RxQuality.RxSummary(List.of()));
    assertThat(registry.counter("cord.rx.reports").count()).isEqualTo(1.0);
    assertThat(registry.getMeters())
        .noneMatch(meter -> meter.getId().getName().startsWith("cord.music."));
    assertThat(validator.validate(new RxQuality.RxSummary(List.of()))).isEmpty();
  }

  /**
   * Проверка — на всей сводке, как её проверяет {@code QualityController}
   * ({@code @Valid @RequestBody}): неверная музыка делает неверной всю сводку, ровно как чужой
   * класс дорожки.
   */
  @Test
  void unknownWordsAndOutOfRangeNumbersAreViolations() {
    assertThat(validator.validate(summary(new RxQuality.Music("local", 12, 2, null)))).isEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("local", 0, 0, null)))).isEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("local", 10_000, 1_000, null))))
        .isEmpty();
    for (var reason :
        List.of("unsupported", "clock", "no-url", "format", "stalled", "blocked", "feed"))
      assertThat(validator.validate(summary(new RxQuality.Music("live", null, 0, reason))))
          .as(reason)
          .isEmpty();

    assertThat(validator.validate(summary(new RxQuality.Music("radio", null, 0, null))))
        .isNotEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music(null, null, 0, null)))).isNotEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("local", -1, 0, null)))).isNotEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("local", 10_001, 0, null))))
        .isNotEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("local", 3, -1, null)))).isNotEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("local", 3, 1_001, null))))
        .isNotEmpty();
    // Причина — не перечисление, а короткое слово: новые причины веба сводку не роняют.
    assertThat(validator.validate(summary(new RxQuality.Music("live", null, 0, "new-thing"))))
        .isEmpty();
    assertThat(validator.validate(summary(new RxQuality.Music("live", null, 0, "a")))).isEmpty();
    assertThat(
            validator.validate(
                summary(new RxQuality.Music("live", null, 0, "abcdefghijklmnopqrstuvwx"))))
        .isEmpty();
    for (var reason :
        List.of("Bad Value!", "Иван", "Stalled", "-x", "1x", "abcdefghijklmnopqrstuvwxy"))
      assertThat(validator.validate(summary(new RxQuality.Music("live", null, 0, reason))))
          .as(reason)
          .isNotEmpty();
    // Нарушение — на пути music.*: значит, отвергается сводка целиком (как у tx и net).
    assertThat(validator.validate(summary(new RxQuality.Music("radio", null, 0, null))))
        .extracting(violation -> violation.getPropertyPath().toString())
        .containsExactly("music.mode");
  }

  /**
   * Способ со словом внутри — нарушение и у ядра, и в контракте. Bean Validation сверяет строку
   * целиком, а {@code pattern} JSON Schema в {@code contracts/openapi.json} ищет подстроку: без
   * якорей схема пропустила бы {@code xlocalx}, которое ядро отвергнет.
   */
  @Test
  void aModeWithTheWordInsideIsAViolationInTheCoreAndInTheContract() {
    assertThat(validator.validate(summary(new RxQuality.Music("xlocalx", null, 0, null))))
        .extracting(violation -> violation.getPropertyPath().toString())
        .containsExactly("music.mode");
    var asJsonSchema = java.util.regex.Pattern.compile(RxQuality.MUSIC_MODES);
    for (var mode : List.of("xlocalx", "local-x", "xlive", "locallive"))
      assertThat(asJsonSchema.matcher(mode).find()).as(mode).isFalse();
    for (var mode : List.of("local", "live"))
      assertThat(asJsonSchema.matcher(mode).find()).as(mode).isTrue();
  }

  /**
   * Причина, которой ядро ещё не знает (веб новее ядра), принимается и считается как {@code other}:
   * сводка не теряется, а набор значений метки остаётся ограниченным.
   */
  @Test
  void anUnknownFallbackReasonIsCountedAsOther() {
    quality.record(summary(new RxQuality.Music("live", null, 0, "new-thing")));
    quality.record(summary(new RxQuality.Music("live", null, 0, "other")));
    quality.record(summary(new RxQuality.Music("live", null, 0, "stalled")));
    assertThat(registry.counter("cord.music.fallback", "reason", "other").count()).isEqualTo(2.0);
    assertThat(registry.counter("cord.music.fallback", "reason", "stalled").count()).isEqualTo(1.0);
    assertThat(registry.find("cord.music.fallback").tag("reason", "new-thing").counter()).isNull();
    assertThat(registry.counter("cord.music.playback.reports", "mode", "live").count())
        .isEqualTo(3.0);
  }

  /** В метках — только перечисления: способ и причина, без номера встречи и человека. */
  @Test
  void meterLabelsAreOnlyModeAndReason() {
    quality.record(summary(new RxQuality.Music("local", 40, 1, null)));
    quality.record(summary(new RxQuality.Music("live", null, 3, "no-url")));
    quality.record(summary(new RxQuality.Music("live", null, 0, "brand-new-reason")));
    var music =
        registry.getMeters().stream()
            .filter(meter -> meter.getId().getName().startsWith("cord.music."))
            .toList();
    assertThat(music).isNotEmpty();
    for (var meter : music)
      for (var tag : meter.getId().getTags()) {
        // Ступени гистограммы расхождения SimpleMeterRegistry кладёт отдельными метрами с меткой
        // `le` — это границы SLO, числа из кода, а не из сводки.
        if (meter.getId().getName().equals("cord.music.drift.ms.histogram")
            && tag.getKey().equals("le")) continue;
        assertThat(tag.getKey()).as(meter.getId().getName()).isIn("mode", "reason");
        assertThat(tag.getValue())
            .isIn(
                Set.of(
                    "local",
                    "live",
                    "unsupported",
                    "clock",
                    "no-url",
                    "format",
                    "stalled",
                    "blocked",
                    "feed",
                    "other"));
      }
  }
}
