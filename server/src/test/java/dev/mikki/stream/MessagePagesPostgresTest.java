package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

/** Страницы переписки на настоящем Postgres: порядок, объём и указатель считает база. */
@Testcontainers(disabledWithoutDocker = true)
class MessagePagesPostgresTest extends MessagePagesTest {
  @Container
  static PostgreSQLContainer postgres =
      new PostgreSQLContainer(
          "postgres@sha256:54451ecb8ab38c24c3ec123f2fd501303a3a1856a5c66e98cecf2460d5e1e9d7");

  @DynamicPropertySource
  static void database(DynamicPropertyRegistry registry) {
    registry.add("spring.datasource.url", postgres::getJdbcUrl);
    registry.add("spring.datasource.username", postgres::getUsername);
    registry.add("spring.datasource.password", postgres::getPassword);
  }

  /**
   * Сообщение, которое одно больше предела страницы, на странице всё равно есть — и не одно
   * застревает: без него дальше было бы не пролистать. Столько байт в сорок тысяч знаков укладывает
   * только база, где знак — не единица UTF-16.
   */
  @Test
  void aMessageLongerThanAPageIsStillShown() {
    var anna = open();
    var huge = "\uD83C\uDF84".repeat(40_000);
    assertThat(huge.getBytes(java.nio.charset.StandardCharsets.UTF_8)).hasSizeGreaterThan(PAGE);
    lying(anna, now.get(), "Новое");
    lying(anna, now.get() - 1, huge);
    lying(anna, now.get() - 2, huge);
    lying(anna, now.get() - 3, "Старое");
    assertThat(walk(anna, 50)).containsExactly(1, 1, 1, 1);
  }
}
