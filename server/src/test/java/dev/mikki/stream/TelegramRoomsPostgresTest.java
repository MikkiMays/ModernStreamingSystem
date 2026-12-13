package dev.mikki.stream;

import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

/**
 * Те же проверки на настоящем Postgres: миграции V20 и V21, каскад удаления строк личностей, запрос
 * «держит ли встречу кто-то» ({@code RoomRepository.saved}) и отметка «встречу создала личность»
 * ({@code RoomRepository.placeFounded}) — его. Шаг 4б: замок пропущенной встречи, которую удалили
 * посреди забывания личности, и строки личности, которые снимает «Это я».
 */
@Testcontainers(disabledWithoutDocker = true)
class TelegramRoomsPostgresTest extends TelegramRoomsTest {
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
}
