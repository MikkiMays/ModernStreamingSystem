package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.room.E2eePost;
import dev.mikki.stream.shared.Problem;
import java.time.Duration;
import org.junit.jupiter.api.Test;

/**
 * Предел словами ({@code 10 per hour}) читается однозначно, а окно у него — любой длины (WP1-9).
 *
 * <p>Раньше окно было зашито в шестьдесят секунд, и «десять встреч в час» выразить было нечем.
 */
class RateTest {
  @Test
  void readsCountAndWindowInWords() {
    assertThat(Rate.parse("10 per hour")).isEqualTo(new Rate(10, Duration.ofHours(1)));
    assertThat(Rate.parse("20 per minute")).isEqualTo(new Rate(20, Duration.ofMinutes(1)));
    assertThat(Rate.parse("300 per 1 minute")).isEqualTo(new Rate(300, Duration.ofMinutes(1)));
    assertThat(Rate.parse(" 10 PER 10 minutes ")).isEqualTo(new Rate(10, Duration.ofMinutes(10)));
    assertThat(Rate.parse("5/minute")).isEqualTo(new Rate(5, Duration.ofMinutes(1)));
    assertThat(Rate.parse("off").unlimited()).isTrue();
  }

  @Test
  void refusesWhatItCannotRead() {
    for (var wrong :
        new String[] {"", "10", "per hour", "ten per hour", "10 per never", "-1 per h"})
      assertThatThrownBy(() -> Rate.parse(wrong)).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> Rate.parse("0 per hour")).isInstanceOf(IllegalArgumentException.class);
  }

  /** Окно в час: одиннадцатый в течение часа — отказ, хотя минута давно прошла бы. */
  @Test
  void aWindowLongerThanAMinuteHolds() {
    var limits = RateLimits.inMemory();
    var rate = Rate.parse("3 per hour");
    for (int i = 0; i < 3; i++) limits.member("test-hour:" + RateTest.class, rate);
    assertThatThrownBy(() -> limits.member("test-hour:" + RateTest.class, rate))
        .isInstanceOfSatisfying(Problem.class, p -> assertThat(p.code()).isEqualTo("RATE_LIMITED"));
    // Счётчик без шага — тот же, что видит проверка.
    assertThat(limits.count("test-hour:" + RateTest.class, rate)).isEqualTo(4);
  }

  /**
   * Чей предел отказал, видно по самому отказу: предел адреса помечен, предел участника — нет. Код
   * и статус у обоих одни — клиенту разница не видна, её читает автоблок.
   */
  @Test
  void aRefusalSaysWhetherItsLimitIsCountedByAddress() {
    var limits = RateLimits.inMemory();
    var once = Rate.parse("1 per hour");
    limits.address("test-scope:address", once);
    limits.member("test-scope:member", once);
    assertThatThrownBy(() -> limits.address("test-scope:address", once))
        .isInstanceOfSatisfying(
            Problem.class,
            p -> {
              assertThat(p.status()).isEqualTo(429);
              assertThat(p.code()).isEqualTo("RATE_LIMITED");
              assertThat(p.addressScoped()).isTrue();
            });
    assertThatThrownBy(() -> limits.member("test-scope:member", once))
        .isInstanceOfSatisfying(
            Problem.class,
            p -> {
              assertThat(p.status()).isEqualTo(429);
              assertThat(p.code()).isEqualTo("RATE_LIMITED");
              assertThat(p.addressScoped()).isFalse();
            });
    // Команды участника — предел пропуска, не адреса.
    for (int i = 0; i < 120; i++) limits.command("Bearer m.secret", "leave", null, null);
    assertThatThrownBy(() -> limits.command("Bearer m.secret", "leave", null, null))
        .isInstanceOfSatisfying(Problem.class, p -> assertThat(p.addressScoped()).isFalse());
  }

  private static void refused(org.assertj.core.api.ThrowableAssert.ThrowingCallable step) {
    assertThatThrownBy(step)
        .isInstanceOfSatisfying(
            Problem.class,
            p -> {
              assertThat(p.status()).isEqualTo(429);
              assertThat(p.code()).isEqualTo("RATE_LIMITED");
            });
  }

  /** Сообщения шифрования не тратят предела обычных команд участника, а команды — их. */
  @Test
  void encryptionPostsAndCommandsDoNotShareALimit() {
    var limits = RateLimits.inMemory();
    for (int i = 0; i < 120; i++) limits.command("Bearer m.secret", "e2ee.post", "key", null);
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "key", null));
    for (int i = 0; i < 120; i++) limits.command("Bearer m.secret", "leave", null, null);
    refused(() -> limits.command("Bearer m.secret", "leave", null, null));

    for (int i = 0; i < 120; i++) limits.command("Bearer n.secret", "leave", "key", null);
    refused(() -> limits.command("Bearer n.secret", "leave", null, null));
    for (int i = 0; i < 120; i++) limits.command("Bearer n.secret", "e2ee.post", "key", null);
    refused(() -> limits.command("Bearer n.secret", "e2ee.post", "key", null));
    // Рисунок по-прежнему со своим счётом.
    for (int i = 0; i < 300; i++) limits.command("Bearer n.secret", "gartic.draw", null, null);
    refused(() -> limits.command("Bearer n.secret", "gartic.draw", null, null));
  }

  /**
   * Ответ на просьбу о ключе ({@code key} только названным строкам) и ключ для всех друг друга не
   * тратят: просьбы получателей не отнимают у отправителя возможность сменить ключ.
   */
  @Test
  void answersToKeyRequestsAreCountedApartFromKeys() {
    var limits = RateLimits.inMemory();
    for (int i = 0; i < 120; i++) limits.command("Bearer m.secret", "e2ee.post", "key", true);
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "key", true));
    // «Всем» — и когда признака нет, и когда он назван ложным: счёт у них один.
    for (int i = 0; i < 120; i++)
      limits.command("Bearer m.secret", "e2ee.post", "key", i % 2 == 0 ? null : false);
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "key", null));
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "key", false));

    // И наоборот: ключи для всех кончились, а ответы проходят.
    for (int i = 0; i < 120; i++) limits.command("Bearer n.secret", "e2ee.post", "key", null);
    refused(() -> limits.command("Bearer n.secret", "e2ee.post", "key", null));
    for (int i = 0; i < 120; i++) limits.command("Bearer n.secret", "e2ee.post", "key", true);
    refused(() -> limits.command("Bearer n.secret", "e2ee.post", "key", true));
    // Чужой пропуск — чужой счёт.
    limits.command("Bearer k.secret", "e2ee.post", "key", true);
  }

  /** Признак ответа — только у ключа: остальным видам и командам второго счёта он не заводит. */
  @Test
  void onlyAKeyHasASeparateLimitForAnswers() {
    var limits = RateLimits.inMemory();
    for (var kind : E2eePost.values()) {
      if (kind == E2eePost.KEY) continue;
      for (int i = 0; i < kind.perMinute; i++)
        limits.command("Bearer m.secret", "e2ee.post", kind.word, i % 2 == 0 ? null : true);
      refused(() -> limits.command("Bearer m.secret", "e2ee.post", kind.word, true));
      refused(() -> limits.command("Bearer m.secret", "e2ee.post", kind.word, null));
    }
    for (int i = 0; i < 12; i++)
      limits.command("Bearer m.secret", "e2ee.post", i % 2 == 0 ? "zzz" : null, true);
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "zzz", true));
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "zzz", null));
    for (int i = 0; i < 120; i++) limits.command("Bearer m.secret", "leave", "key", true);
    refused(() -> limits.command("Bearer m.secret", "leave", null, null));
    // Ничто из этого не тратило ни ключей, ни ответов.
    for (int i = 0; i < 120; i++) {
      limits.command("Bearer m.secret", "e2ee.post", "key", null);
      limits.command("Bearer m.secret", "e2ee.post", "key", true);
    }
  }

  /** У каждого вида свой счёт; незнакомый вид считается тоже — и не дороже самого редкого. */
  @Test
  void everyEncryptionKindIsCountedOnItsOwn() {
    var limits = RateLimits.inMemory();
    for (var kind : E2eePost.values()) {
      for (int i = 0; i < kind.perMinute; i++)
        limits.command("Bearer m.secret", "e2ee.post", kind.word, null);
      refused(() -> limits.command("Bearer m.secret", "e2ee.post", kind.word, null));
    }
    for (int i = 0; i < 12; i++)
      limits.command("Bearer m.secret", "e2ee.post", i % 2 == 0 ? "zzz" : null, null);
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "zzz", null));
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", "other", null));
    refused(() -> limits.command("Bearer m.secret", "e2ee.post", null, null));
    // Чужой пропуск — чужой счёт.
    limits.command("Bearer n.secret", "e2ee.post", "beat", null);
  }
}
