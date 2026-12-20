package dev.mikki.stream.activity;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import jakarta.validation.Validation;
import jakarta.validation.Validator;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Разрезы качества в сводке приёма (М2, расследование замираний камеры 20.12.2026): что замирало —
 * камера, показ или кинозал, — и надолго ли, сколько раз видео ставил на паузу SFU и чем кончались
 * попытки сторожа пути. Одно число замираний всех дорожек разом на эти вопросы не отвечало. Сводка
 * прежнего веба без поля {@code detail} принимается как раньше.
 */
class RxQualityDetailTest {
  static final Validator validator = Validation.buildDefaultValidatorFactory().getValidator();

  final SimpleMeterRegistry registry = new SimpleMeterRegistry();
  final RxQuality quality = new RxQuality(registry);

  static RxQuality.RxSummary summary(ClientQuality.QualityDetail detail) {
    return new RxQuality.RxSummary(
        List.of(),
        null,
        null,
        null,
        null,
        new RxQuality.Net(null, null, null, null, null, null, detail),
        null);
  }

  @Test
  void theBreakdownBecomesMetersBySourceLengthAndOutcome() {
    quality.record(
        summary(new ClientQuality.QualityDetail(3, 1, null, 2, 1, null, 1, 2, 7, 1, 2, null)));
    quality.record(
        summary(
            new ClientQuality.QualityDetail(
                1, null, 4, null, null, 5, null, null, 3, null, null, 1)));
    assertThat(registry.counter("cord.rx.freezes", "source", "camera").count()).isEqualTo(4.0);
    assertThat(registry.counter("cord.rx.freezes", "source", "screen").count()).isEqualTo(1.0);
    assertThat(registry.counter("cord.rx.freezes", "source", "cinema").count()).isEqualTo(4.0);
    assertThat(registry.counter("cord.rx.freeze.lengths", "length", "le300ms").count())
        .isEqualTo(2.0);
    assertThat(registry.counter("cord.rx.freeze.lengths", "length", "le1s").count()).isEqualTo(1.0);
    assertThat(registry.counter("cord.rx.freeze.lengths", "length", "le3s").count()).isEqualTo(5.0);
    assertThat(registry.counter("cord.rx.freeze.lengths", "length", "gt3s").count()).isEqualTo(1.0);
    assertThat(registry.counter("cord.rx.video.pauses").count()).isEqualTo(2.0);
    // Идущая пауза приходит секундами без счёта: секунды считаются и тогда.
    assertThat(registry.counter("cord.rx.video.pause.seconds").count()).isEqualTo(10.0);
    assertThat(registry.counter("cord.client.path.retries", "outcome", "recovered").count())
        .isEqualTo(1.0);
    assertThat(registry.counter("cord.client.path.retries", "outcome", "unchanged").count())
        .isEqualTo(2.0);
    assertThat(registry.counter("cord.client.path.retries", "outcome", "skipped").count())
        .isEqualTo(1.0);
  }

  /** Новым метрам метку {@code kind} не давать: её затирает метка цели (М4). */
  @Test
  void theNewMetersCarryNoKindTag() {
    quality.record(summary(new ClientQuality.QualityDetail(1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1)));
    assertThat(registry.getMeters())
        .filteredOn(
            meter ->
                meter.getId().getName().startsWith("cord.rx.freeze")
                    || meter.getId().getName().startsWith("cord.rx.video")
                    || meter.getId().getName().startsWith("cord.client.path"))
        .isNotEmpty()
        .allSatisfy(meter -> assertThat(meter.getId().getTag("kind")).isNull());
  }

  @Test
  void aSummaryWithoutTheBreakdownIsRecordedAsBefore() {
    quality.record(new RxQuality.RxSummary(List.of()));
    quality.record(summary(null));
    quality.record(
        new RxQuality.RxSummary(
            List.of(), null, null, null, null, new RxQuality.Net(0.01, 40, false, 2, 0, 9.5)));
    assertThat(registry.counter("cord.rx.reports").count()).isEqualTo(3.0);
    assertThat(registry.find("cord.rx.freezes").counter()).isNull();
    assertThat(registry.find("cord.rx.video.pauses").counter()).isNull();
    assertThat(registry.find("cord.client.path.retries").counter()).isNull();
  }

  /**
   * Тело от веба: поля объекта необязательны, незнакомые пропускаются, число за пределом — отказ.
   */
  @Test
  void theBreakdownIsReadFromTheWireAndValidated() throws Exception {
    var mapper = new ObjectMapper().findAndRegisterModules();
    mapper.configure(
        com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
    var read =
        mapper.readValue(
            """
            {"tracks": [], "net": {"freezes": 3, "detail":
              {"freezesCamera": 3, "freezeLe1s": 3, "pauses": 1, "pauseSeconds": 4, "новое": 1}}}
            """,
            RxQuality.RxSummary.class);
    assertThat(read.net().detail().freezesCamera()).isEqualTo(3);
    assertThat(read.net().detail().freezesScreen()).isNull();
    assertThat(read.net().detail().pauseSeconds()).isEqualTo(4);
    assertThat(validator.validate(read)).isEmpty();
    var absurd =
        summary(
            new ClientQuality.QualityDetail(
                100_001, null, null, null, null, null, null, null, null, null, null, null));
    assertThat(validator.validate(absurd)).isNotEmpty();
    var negative =
        summary(
            new ClientQuality.QualityDetail(
                null, null, null, null, null, null, null, null, -1, null, null, null));
    assertThat(validator.validate(negative)).isNotEmpty();
  }
}
