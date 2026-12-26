package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.UUID;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.configuration.FluentConfiguration;
import org.junit.jupiter.api.Test;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

/** Чат конвертами на настоящем Postgres: вытеснение по объёму и сама миграция. */
@Testcontainers(disabledWithoutDocker = true)
class E2eeChatPostgresTest extends E2eeChatTest {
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

  static FluentConfiguration before() {
    return Flyway.configure()
        .dataSource(postgres.getJdbcUrl(), postgres.getUsername(), postgres.getPassword())
        .defaultSchema("before")
        .createSchemas(true);
  }

  /**
   * Прежняя переписка миграцию переживает как была, а таблица не переписывается: замок на ней — на
   * мгновение, сколько бы сообщений в ней ни лежало.
   */
  @Test
  void widerMessagesDoNotRewriteTheTable() {
    before().target("23").load().migrate();
    var room = UUID.randomUUID().toString();
    jdbc.sql(
            "INSERT INTO \"before\".rooms(id, state, updated_at, last_seen_at) VALUES(?, '{}', 1, 1)")
        .param(room)
        .update();
    insert(room, "Прежнее");
    var file = file();
    before().load().migrate();
    assertThat(file()).as("файл таблицы тот же").isEqualTo(file);
    var longest = envelope(LONGEST);
    insert(room, longest);
    assertThat(
            jdbc.sql("SELECT content FROM \"before\".messages ORDER BY LENGTH(content)")
                .query(String.class)
                .list())
        .containsExactly("Прежнее", longest);
  }

  private void insert(String room, String content) {
    jdbc.sql(
            "INSERT INTO \"before\".messages(id,room_id,participant_id,display_name,content,created_at)"
                + " VALUES(?,?,?,'Анна',?,1)")
        .params(UUID.randomUUID().toString(), room, UUID.randomUUID().toString(), content)
        .update();
  }

  private long file() {
    return jdbc.sql("SELECT pg_relation_filenode('\"before\".messages')")
        .query(Long.class)
        .single();
  }
}
