package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.config.AllowanceConverter;
import dev.mikki.stream.config.LevelConverter;
import dev.mikki.stream.config.RateConverter;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.E2ee;
import dev.mikki.stream.config.TermConverter;
import java.util.Set;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Import;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Что умеет клиент ({@code X-Cord-Caps}) и что разрешает сервер ({@code E2EE}). Заголовок не по
 * форме — всё равно что его нет: старый клиент входит как входил. Флаг с опечаткой — отказ при
 * старте, а не молча «выключено».
 */
class ClientCapsTest {
  @Test
  void wordsOfTheHeaderAreTheCapabilities() {
    assertThat(ClientCaps.parse("e2ee1")).containsExactly("e2ee1");
    assertThat(ClientCaps.parse("e2ee1 x2")).containsExactlyInAnyOrder("e2ee1", "x2");
    assertThat(ClientCaps.parse("a b c d e f g h")).hasSize(8);
    assertThat(ClientCaps.parse("a".repeat(16))).containsExactly("a".repeat(16));
    // Повторённое слово — то же умение, а не ошибка.
    assertThat(ClientCaps.parse("e2ee1 e2ee1")).containsExactly("e2ee1");
  }

  @ParameterizedTest
  @NullSource
  @ValueSource(
      strings = {
        "",
        " ",
        "E2EE1",
        "e2ee1,x",
        "e2ee1, x",
        "e2ee1  x",
        " e2ee1",
        "e2ee1 ",
        "e2ee1\tx",
        "e2ee-1",
        "a b c d e f g h i",
        "aaaaaaaaaaaaaaaaa"
      })
  void aHeaderOutOfFormIsNoHeader(String header) {
    assertThat(ClientCaps.parse(header)).isEmpty();
  }

  @Test
  void onlyOneHeaderCounts() {
    var request = new MockHttpServletRequest();
    assertThat(ClientCaps.of(request)).isEmpty();
    request.addHeader("X-Cord-Caps", "e2ee1");
    assertThat(ClientCaps.of(request)).containsExactly(ClientCaps.E2EE1);
    request.addHeader("X-Cord-Caps", "e2ee1");
    assertThat(ClientCaps.of(request)).isEmpty();
  }

  /** Умения переживают остальные превращения входящего; кто их не называл, не умеет ничего. */
  @Test
  void entrantCarriesItsCapabilities() {
    assertThat(Entrant.UNKNOWN.can(ClientCaps.E2EE1)).isFalse();
    assertThat(new Entrant("профиль", null).caps()).isEmpty();
    assertThat(new Entrant("профиль", null, "адрес").caps()).isEmpty();
    assertThat(new Entrant("профиль", null, "адрес", null).caps()).isEmpty();
    var able = new Entrant("профиль", "встреча").able(Set.of(ClientCaps.E2EE1)).from("адрес");
    assertThat(able.can(ClientCaps.E2EE1)).isTrue();
    assertThat(able.can("e2ee2")).isFalse();
    assertThat(able)
        .isEqualTo(new Entrant("профиль", "встреча", "адрес", Set.of(ClientCaps.E2EE1)));
  }

  @EnableConfigurationProperties(StreamProperties.class)
  @Import({
    AllowanceConverter.class,
    LevelConverter.class,
    RateConverter.class,
    TermConverter.class,
  })
  static class Properties {}

  /** Настройки такими, какими их прочтёт сервер: из {@code application.yml} и окружения. */
  final ApplicationContextRunner server =
      new ApplicationContextRunner()
          .withInitializer(new ConfigDataApplicationContextInitializer())
          .withPropertyValues("spring.profiles.active=local")
          .withUserConfiguration(Properties.class);

  @Test
  void encryptionIsOffUntilTheServerSaysOtherwise() {
    server.run(
        context -> assertThat(context.getBean(StreamProperties.class).e2ee()).isEqualTo(E2ee.OFF));
  }

  @ParameterizedTest
  @CsvSource({
    "off,OFF",
    "optin,OPTIN",
    "OptIn,OPTIN",
    "default,DEFAULT",
    "REQUIRED,REQUIRED",
  })
  void theFlagIsReadInAnyCase(String value, E2ee flag) {
    server
        .withPropertyValues("E2EE=" + value)
        .run(context -> assertThat(context.getBean(StreamProperties.class).e2ee()).isEqualTo(flag));
  }

  @ParameterizedTest
  @ValueSource(strings = {"maybe", "on", "true", ""})
  void anUnknownFlagStopsTheServer(String value) {
    server
        .withPropertyValues("E2EE=" + value)
        .run(
            context -> {
              assertThat(context).hasFailed();
              var story = new StringBuilder();
              for (Throwable t = context.getStartupFailure(); t != null; t = t.getCause())
                story.append(t.getMessage()).append('\n');
              assertThat(story.toString()).contains("e2ee").contains(value);
            });
  }

  /** Почему сервер не поднялся — всеми словами причин. */
  static String story(Throwable failure) {
    var story = new StringBuilder();
    for (Throwable t = failure; t != null; t = t.getCause())
      story.append(t.getMessage()).append('\n');
    return story.toString();
  }

  /**
   * Снимок шифрованной встречи несёт всю её историю, и очередь сокета обязана его вместить: иначе
   * сокет закрывался бы у каждого входящего. Сервер, на котором таких встреч нет, не спрашивает.
   */
  @ParameterizedTest
  @CsvSource({
    "optin,    1048576, 2097152,  true",
    "optin,    1048576, 2097151,  false",
    "required, 8388609, 16777216, false",
    "default,  8388608, 16777216, true",
    "off,      4194304, 65536,    true",
  })
  void theHistoryOfAnEncryptedMeetingFitsTheSocket(
      String flag, long history, long outbox, boolean starts) {
    server
        .withPropertyValues(
            "E2EE=" + flag,
            "CHAT_ROOM_HISTORY_BYTES=" + history,
            "stream.socket.outbox-bytes=" + outbox)
        .run(
            context -> {
              if (starts)
                assertThat(context.getBean(StreamProperties.class).chat().roomHistoryBytes())
                    .isEqualTo(history);
              else
                assertThat(story(context.getStartupFailure()))
                    .contains("stream.chat.room-history-bytes", "stream.socket.outbox-bytes");
            });
  }

  @ParameterizedTest
  @ValueSource(strings = {"1048575", "16777217", "0"})
  void theHistoryHasBounds(String value) {
    server
        .withPropertyValues("CHAT_ROOM_HISTORY_BYTES=" + value)
        .run(
            context ->
                assertThat(story(context.getStartupFailure())).contains("chat.roomHistoryBytes"));
  }

  @Test
  void theHistoryIsFourMebibytesByDefault() {
    server.run(
        context ->
            assertThat(context.getBean(StreamProperties.class).chat().roomHistoryBytes())
                .isEqualTo(4_194_304));
  }

  @Nested
  @SpringBootTest(
      properties = {
        "spring.datasource.url=jdbc:h2:mem:caps;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "stream.scheduling-enabled=false",
        "stream.files-root=./.local/test-uploads",
        "stream.e2ee=optin"
      })
  @ActiveProfiles("local")
  class OptIn {
    @Autowired WebApplicationContext web;

    @Test
    void capabilitiesNameTheFlag() throws Exception {
      MockMvcBuilders.webAppContextSetup(web)
          .build()
          .perform(get("/api/v1/capabilities"))
          .andExpect(status().isOk())
          .andExpect(jsonPath("$.e2ee").value("optin"));
    }
  }
}
