package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.auth0.jwt.JWT;
import com.auth0.jwt.algorithms.Algorithm;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.api.InternalController;
import dev.mikki.stream.attachment.AttachmentService;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.nodes.LossReports;
import dev.mikki.stream.nodes.MediaNode;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Heartbeat;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomState;
import dev.mikki.stream.shared.Problem;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.CannotCreateTransactionException;

class SignalingGateTest {
  static final String KEY = "testkey";
  static final String SECRET = "a-test-secret-with-at-least-32-characters";

  /**
   * Пропуск сигналинга целиком, без Spring: комната {@code r1} на узле {@code fra} (он же узел
   * управления), в ней участник {@code p1}. Чтение комнаты и проверка «вход не кончился» —
   * заглушки, их отказы тест задаёт сам.
   */
  static class Gate {
    final RoomService rooms = mock(RoomService.class);
    final MediaNodes nodes = mock(MediaNodes.class);
    final RoomState room = new RoomState();
    final MediaService media;

    Gate() {
      var config = mock(StreamProperties.class);
      when(config.livekitKey()).thenReturn(KEY);
      when(config.livekitSecret()).thenReturn(SECRET);
      var fra = mock(MediaNode.class);
      when(fra.id()).thenReturn("fra");
      when(nodes.resolve("fra")).thenReturn(fra);
      when(nodes.control()).thenReturn(fra);
      room.id = "r1";
      room.mediaNode = "fra";
      room.members.put("p1", new RoomState.Member());
      when(rooms.read("r1")).thenReturn(room);
      media =
          new MediaService(
              rooms,
              mock(RoomRepository.class),
              mock(MediaGateway.class),
              config,
              nodes,
              mock(LossReports.class),
              null,
              mock(Heartbeat.class));
    }
  }

  static String token(String secret, String subject, Object room) {
    var video = new HashMap<String, Object>();
    video.put("roomJoin", true);
    video.put("room", room);
    video.put("canPublishSources", MediaGateway.sources(false));
    return JWT.create()
        .withIssuer(KEY)
        .withSubject(subject)
        .withClaim("video", video)
        .sign(Algorithm.HMAC256(secret));
  }

  static String token() {
    return token(SECRET, "p1", "r1");
  }

  static void refused(Runnable call, int status, String code) {
    assertThatThrownBy(call::run)
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              org.assertj.core.api.Assertions.assertThat(problem.status()).isEqualTo(status);
              org.assertj.core.api.Assertions.assertThat(problem.code()).isEqualTo(code);
            });
  }

  /**
   * Сбой самой проверки — база не ответила, запрос вышел по времени, что-то упало — это 503 «звонок
   * временно недоступен», а не 403 (05.12.2026, задача 5). SDK клиента 401/403 считает
   * окончательным отказом и завершает встречу, а 5xx — повторяет: раньше минутный отказ базы
   * выкидывал из звонка всех, кто в эту минуту переподключался.
   */
  @Test
  void aFailureOfTheCheckItselfIsUnavailableNotForbidden() {
    var gate = new Gate();
    assertThatCode(() -> gate.media.authorizeSignaling(token(), "fra")).doesNotThrowAnyException();

    when(gate.rooms.read("r1")).thenThrow(new DataAccessResourceFailureException("db down"));
    refused(() -> gate.media.authorizeSignaling(token(), "fra"), 503, "MEDIA_UNAVAILABLE");

    var slow = new Gate();
    when(slow.rooms.read("r1")).thenThrow(new QueryTimeoutException("timeout"));
    refused(() -> slow.media.authorizeSignaling(token(), "fra"), 503, "MEDIA_UNAVAILABLE");

    var unusable = new Gate();
    when(unusable.rooms.read("r1"))
        .thenThrow(new CannotCreateTransactionException("no connection for a transaction"));
    refused(() -> unusable.media.authorizeSignaling(token(), "fra"), 503, "MEDIA_UNAVAILABLE");
  }

  /**
   * Пометку «проверить не могу» дают только сбои базы и транзакций (06.12.2026). Ошибка в самой
   * проверке — не недоступность ядра: она не 503 и не 403, а необработанная ошибка (500), и шлюз по
   * ней к SFU не пускает.
   */
  @Test
  void aBugInTheCheckIsNotUnavailability() {
    var broken = new Gate();
    when(broken.nodes.resolve("fra")).thenThrow(new IllegalStateException("registry"));
    assertThatThrownBy(() -> broken.media.authorizeSignaling(token(), "fra"))
        .isNotInstanceOf(Problem.class)
        .isInstanceOf(IllegalStateException.class);

    var npe = new Gate();
    when(npe.rooms.read("r1")).thenThrow(new NullPointerException("bug"));
    assertThatThrownBy(() -> npe.media.authorizeSignaling(token(), "fra"))
        .isNotInstanceOf(Problem.class)
        .isInstanceOf(IllegalStateException.class);

    // Даже исключение, которое ядро иначе отвечает 400, здесь — необработанная ошибка, 500.
    var invalid = new Gate();
    when(invalid.rooms.read("r1")).thenThrow(new IllegalArgumentException("Invalid JSON"));
    assertThatThrownBy(() -> invalid.media.authorizeSignaling(token(), "fra"))
        .isExactlyInstanceOf(IllegalStateException.class);
  }

  /**
   * Ручка пропуска: ошибка в проверке уходит в общий разбор необработанных — без пометки. Ответ
   * контейнера (500, нет {@code X-Cord-Core}) MockMvc не строит: он проверен по настоящему HTTP в
   * {@code SignalingErrorPathTest} (06.12.2026).
   */
  @Test
  void aBugInTheCheckIsNotMarked() {
    var gate = new Gate();
    when(gate.rooms.read("r1")).thenThrow(new NullPointerException("bug"));
    assertThatThrownBy(
            () ->
                gateway(gate.media)
                    .perform(get("/internal/signaling-auth").header("X-Media-Token", token())))
        .isInstanceOf(jakarta.servlet.ServletException.class)
        .rootCause()
        .isInstanceOf(NullPointerException.class);
  }

  /** Поле, которое читает проверка, с {@code null} или не строкой внутри — отказ, а не сбой. */
  @Test
  void oddSourcesAreARefusal() {
    var gate = new Gate();
    for (Object odd : new Object[] {null, 42, Map.of("a", "b")}) {
      var sources = new java.util.ArrayList<Object>(List.of("camera"));
      sources.add(odd);
      var video = new HashMap<String, Object>();
      video.put("roomJoin", true);
      video.put("room", "r1");
      video.put("canPublishSources", sources);
      var signed =
          JWT.create()
              .withIssuer(KEY)
              .withSubject("p1")
              .withClaim("video", video)
              .sign(Algorithm.HMAC256(SECRET));
      refused(() -> gate.media.authorizeSignaling(signed, "fra"), 403, "FORBIDDEN");
    }
  }

  /**
   * Отказ доступа остаётся 403, как раньше: чужая подпись, мусор вместо токена, кривые поля, чужой
   * узел, участника нет в комнате, комнаты нет, вход кончился (410 {@code SESSION_ENDED} проверки
   * наружу шёл как 403 — так и остаётся: шлюз отдаёт клиенту ответ ядра как есть).
   */
  @Test
  void aRefusalOfAccessStaysForbidden() {
    var gate = new Gate();
    var media = gate.media;
    refused(
        () -> media.authorizeSignaling(token("another-secret-with-at-least-32-chars", "p1", "r1")),
        403,
        "FORBIDDEN");
    refused(() -> media.authorizeSignaling("not-a-token", "fra"), 403, "FORBIDDEN");
    refused(() -> media.authorizeSignaling(token(SECRET, "p1", 42), "fra"), 403, "FORBIDDEN");
    refused(() -> media.authorizeSignaling(token(SECRET, null, "r1"), "fra"), 403, "FORBIDDEN");
    refused(() -> media.authorizeSignaling(token(), "hel"), 403, "FORBIDDEN");
    refused(() -> media.authorizeSignaling(token(SECRET, "p2", "r1"), "fra"), 403, "FORBIDDEN");

    when(gate.rooms.read("gone")).thenThrow(new Problem(404, "ROOM_NOT_FOUND", "Нет"));
    refused(() -> media.authorizeSignaling(token(SECRET, "p1", "gone"), "fra"), 403, "FORBIDDEN");

    doThrow(new Problem(410, "SESSION_ENDED", "Вход во встречу закончился"))
        .when(gate.rooms)
        .requireActive(gate.room, gate.room.members.get("p1"));
    refused(() -> media.authorizeSignaling(token(), "fra"), 403, "FORBIDDEN");
  }

  @Test
  void clientHeadersCannotSubstituteTheActualSignalingToken() throws Exception {
    var media = mock(MediaService.class);
    var config = mock(StreamProperties.class);
    when(config.livekitKey()).thenReturn("testkey");
    when(config.livekitSecret()).thenReturn("a-test-secret-with-at-least-32-characters");
    when(config.internalSecret()).thenReturn("a-test-internal-secret-of-32-chars");
    when(config.abuse()).thenReturn(ServerAccessTest.abuse());
    var mvc =
        MockMvcBuilders.standaloneSetup(
                new InternalController(
                    media,
                    mock(AttachmentService.class),
                    config,
                    RateLimits.inMemory(),
                    new ClientAddress(config)))
            .build();

    mvc.perform(
            get("/internal/signaling-auth")
                .header("X-Media-Token", "actual-signaling-token")
                .header("X-Original-Uri", "/rtc?access_token=unrelated-valid-token")
                .header("Authorization", "Bearer another-token"))
        .andExpect(status().isOk());

    // Узел, принявший сокет (R195): без заголовка X-Media-Node — null, ядро считает узел
    // управляющим.
    verify(media).authorizeSignaling("actual-signaling-token", null);
    verifyNoMoreInteractions(media);
  }

  /** Шестьдесят первое подключение сигналинга с одного адреса за минуту — отказ 429 (A12). */
  @Test
  void oneAddressGetsSixtySignalingPassesAMinute() throws Exception {
    var media = mock(MediaService.class);
    var config = mock(StreamProperties.class);
    when(config.livekitKey()).thenReturn("testkey");
    when(config.livekitSecret()).thenReturn("a-test-secret-with-at-least-32-characters");
    when(config.internalSecret()).thenReturn("a-test-internal-secret-of-32-chars");
    when(config.abuse()).thenReturn(ServerAccessTest.abuse());
    var mvc =
        MockMvcBuilders.standaloneSetup(
                new InternalController(
                    media,
                    mock(AttachmentService.class),
                    config,
                    RateLimits.inMemory(),
                    new ClientAddress(config)))
            .setControllerAdvice(new dev.mikki.stream.api.ApiErrors())
            .build();
    for (int i = 0; i < 60; i++)
      mvc.perform(
              get("/internal/signaling-auth")
                  .header("X-Media-Token", "t")
                  .header("X-Real-IP", "203.0.113.50")
                  .header("X-Internal-Secret", "a-test-internal-secret-of-32-chars"))
          .andExpect(status().isOk());
    mvc.perform(
            get("/internal/signaling-auth")
                .header("X-Media-Token", "t")
                .header("X-Real-IP", "203.0.113.50")
                .header("X-Internal-Secret", "a-test-internal-secret-of-32-chars"))
        .andExpect(status().isTooManyRequests());
    mvc.perform(
            get("/internal/signaling-auth")
                .header("X-Media-Token", "t")
                .header("X-Real-IP", "203.0.113.51")
                .header("X-Internal-Secret", "a-test-internal-secret-of-32-chars"))
        .andExpect(status().isOk());
  }

  /** Ручка пропуска поверх данной проверки сигналинга — с тем же разбором отказов, что у ядра. */
  static org.springframework.test.web.servlet.MockMvc gateway(MediaService media) {
    var config = mock(StreamProperties.class);
    when(config.livekitKey()).thenReturn(KEY);
    when(config.livekitSecret()).thenReturn(SECRET);
    when(config.internalSecret()).thenReturn("a-test-internal-secret-of-32-chars");
    when(config.abuse()).thenReturn(ServerAccessTest.abuse());
    return MockMvcBuilders.standaloneSetup(
            new InternalController(
                media,
                mock(AttachmentService.class),
                config,
                RateLimits.inMemory(),
                new ClientAddress(config)))
        .setControllerAdvice(new dev.mikki.stream.api.ApiErrors())
        .build();
  }

  /**
   * Сбой самой проверки — 503 с {@code X-Cord-Core: unavailable} (05.12.2026, задача 7). Только по
   * этому заголовку шлюз пускает к SFU без пропуска ядра: любой другой ответ ядра, 5xx тоже, уходит
   * клиенту отказом. Поэтому заголовок ставится только здесь — на сбое проверки сигналинга.
   */
  @Test
  void onlyAFailureOfTheCheckIsMarkedAsTheCoreBeingUnavailable() throws Exception {
    var gate = new Gate();
    when(gate.rooms.read("r1")).thenThrow(new DataAccessResourceFailureException("db down"));
    gateway(gate.media)
        .perform(get("/internal/signaling-auth").header("X-Media-Token", token()))
        .andExpect(status().isServiceUnavailable())
        .andExpect(header().string("X-Cord-Core", "unavailable"))
        .andExpect(jsonPath("$.code").value("MEDIA_UNAVAILABLE"));

    gateway(new Gate().media)
        .perform(get("/internal/signaling-auth").header("X-Media-Token", token()))
        .andExpect(status().isOk())
        .andExpect(header().doesNotExist("X-Cord-Core"));
    gateway(new Gate().media)
        .perform(get("/internal/signaling-auth").header("X-Media-Token", "not-a-token"))
        .andExpect(status().isForbidden())
        .andExpect(header().doesNotExist("X-Cord-Core"));
    gateway(new Gate().media)
        .perform(get("/internal/signaling-auth"))
        .andExpect(status().isForbidden())
        .andExpect(header().doesNotExist("X-Cord-Core"));
  }
}
