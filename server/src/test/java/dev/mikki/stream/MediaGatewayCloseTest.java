package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.sun.net.httpserver.HttpServer;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.nodes.MediaNode;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.shared.Problem;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Распуск комнаты SFU при закрытии встречи (R97): что ответил Twirp LiveKit — и что из этого сбой.
 *
 * <p>Пустую комнату LiveKit распускает сам через {@code departure_timeout} (60 с) после ухода
 * последнего, а встречу по пустоте ядро закрывает почти тогда же (12.12 — на 60,6 с). Тогда SFU
 * отвечает {@code 404} с кодом Twirp {@code not_found}: распускать нечего, это не сбой. Прочий
 * отказ — {@code MEDIA_UNAVAILABLE}, как у любого вызова SFU. Подменный SFU — {@link HttpServer} на
 * петле: настоящий клиент LiveKit, настоящий HTTP.
 */
class MediaGatewayCloseTest {
  HttpServer sfu;
  final List<String> calls = new CopyOnWriteArrayList<>();
  volatile int status;
  volatile String answer;
  MediaGateway gateway;

  @BeforeEach
  void setUp() throws Exception {
    sfu = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    sfu.createContext(
        "/twirp/livekit.RoomService/",
        exchange -> {
          exchange.getRequestBody().readAllBytes();
          calls.add(exchange.getRequestURI().getPath());
          var bytes = answer.getBytes(StandardCharsets.UTF_8);
          exchange
              .getResponseHeaders()
              .set("Content-Type", bytes.length == 0 ? "application/protobuf" : "application/json");
          exchange.sendResponseHeaders(status, bytes.length == 0 ? -1 : bytes.length);
          try (var body = exchange.getResponseBody()) {
            body.write(bytes);
          }
        });
    sfu.start();
    var config = mock(StreamProperties.class);
    when(config.livekitKey()).thenReturn("devkey");
    when(config.livekitSecret()).thenReturn("a-test-livekit-secret-of-32-chars!");
    var nodes = mock(MediaNodes.class);
    when(nodes.resolve("fra"))
        .thenReturn(
            new MediaNode(
                "fra",
                true,
                Map.of(),
                "wss://rtc.example.com",
                null,
                null,
                "http://127.0.0.1:" + sfu.getAddress().getPort(),
                true));
    gateway = new MediaGateway(config, nodes, mock(RoomRepository.class));
  }

  @AfterEach
  void tearDown() {
    sfu.stop(0);
  }

  void sfuAnswers(int status, String answer) {
    this.status = status;
    this.answer = answer;
  }

  @Test
  void deletedRoomIsTrue() {
    sfuAnswers(200, "");
    assertThat(gateway.close("fra", "r1")).isTrue();
    assertThat(calls).containsExactly("/twirp/livekit.RoomService/DeleteRoom");
  }

  @Test
  void roomTheSfuAlreadyDroppedIsFalseNotAFailure() {
    // Тело — как у LiveKit v1.13.6 (образ из compose) на DeleteRoom несуществующей комнаты.
    sfuAnswers(
        404,
        "{\"code\":\"not_found\",\"msg\":\"twirp error unknown: requested room does not exist\"}");
    assertThat(gateway.close("fra", "r2")).isFalse();
    assertThat(calls).containsExactly("/twirp/livekit.RoomService/DeleteRoom");
  }

  @Test
  void sfuFailureIsMediaUnavailable() {
    sfuAnswers(500, "{\"code\":\"internal\",\"msg\":\"boom\"}");
    assertUnavailable("r3");
  }

  /**
   * {@code 404} без {@code not_found} — не «комнаты нет»: так Twirp отвечает на неизвестный метод
   * ({@code bad_route}), а чужой сервер на адресе узла — чем угодно. Это сбой, его видно в журнале.
   */
  @Test
  void notFoundOfAnotherKindIsStillAFailure() {
    sfuAnswers(
        404,
        "{\"code\":\"bad_route\",\"msg\":\"no handler for path\","
            + " \"meta\":{\"twirp_invalid_route\":\"POST /twirp/livekit.RoomService/DeleteRoom\"}}");
    assertUnavailable("r4");
    sfuAnswers(404, "<html>Not Found</html>");
    assertUnavailable("r5");
  }

  @Test
  void silentSfuIsMediaUnavailable() {
    sfu.stop(0);
    assertUnavailable("r6");
  }

  void assertUnavailable(String roomId) {
    assertThatThrownBy(() -> gateway.close("fra", roomId))
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.status()).isEqualTo(503);
              assertThat(problem.code()).isEqualTo("MEDIA_UNAVAILABLE");
            });
  }
}
