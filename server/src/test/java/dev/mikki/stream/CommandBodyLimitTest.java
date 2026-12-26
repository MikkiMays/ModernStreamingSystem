package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;

import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.ScreenPreview;
import dev.mikki.stream.shared.Json;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletInputStream;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublisher;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Import;
import org.springframework.context.event.EventListener;
import org.springframework.core.env.Environment;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Сколько байт тела ядро принимает: команда встречи — до 40 960, остальное — до 16 384. Запросы
 * настоящие, по сети: предел держит фильтр ({@link RequestGuard}), и вызов контроллера мимо него
 * ничего бы не доказал.
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "spring.datasource.url=jdbc:h2:mem:body-limit;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off"
    })
@ActiveProfiles("local")
@Import(CommandBodyLimitTest.Frames.class)
class CommandBodyLimitTest {
  static final int COMMAND = 40_960;
  static final int REST = 16_384;

  /** Кадры превью, которые ядро отдало сокетам. */
  @TestConfiguration
  static class Frames {
    final List<ScreenPreview> sent = new CopyOnWriteArrayList<>();

    @EventListener
    void preview(ScreenPreview preview) {
      sent.add(preview);
    }
  }

  @Autowired RoomService rooms;
  @Autowired MediaService media;
  @Autowired RequestGuard guard;
  @Autowired Environment environment;
  @Autowired Frames frames;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;

  static final HttpClient client =
      HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();

  Admission host;

  @BeforeEach
  void meeting() {
    host = rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
  }

  @AfterAll
  static void disconnect() {
    client.shutdownNow();
  }

  int status(String method, String path, BodyPublisher body) throws Exception {
    return client
        .send(
            HttpRequest.newBuilder(
                    URI.create(
                        "http://127.0.0.1:"
                            + environment.getRequiredProperty("local.server.port")
                            + "/api/v1/rooms/"
                            + host.roomId()
                            + path))
                .header("Authorization", "Bearer " + host.credential())
                .header("Content-Type", "application/json")
                .method(method, body)
                .build(),
            HttpResponse.BodyHandlers.discarding())
        .statusCode();
  }

  /** Верная команда ровно в столько байт: лишнее место — пробелы внутри записи. */
  static byte[] command(int bytes) {
    var json =
        Json.write(Map.of("commandId", UUID.randomUUID().toString(), "type", "presence.confirm"));
    return (json.substring(0, json.length() - 1) + " ".repeat(bytes - json.length()) + "}")
        .getBytes(StandardCharsets.US_ASCII);
  }

  /**
   * Кадр превью показа договор разрешает до 20 000 знаков, а в прежний предел тела он не помещался:
   * четырнадцать килобайт картинки — это 18 668 знаков.
   */
  @Test
  void aPreviewFrameTheContractAllowsIsAccepted() throws Exception {
    media.screen(host.roomId(), host.credential(), UUID.randomUUID(), true);
    var image = "A".repeat(18_668);
    var body =
        Json.write(
            Map.of(
                "commandId",
                UUID.randomUUID().toString(),
                "type",
                "screen.preview",
                "image",
                image));
    assertThat(status("POST", "/commands", BodyPublishers.ofString(body))).isEqualTo(200);
    assertThat(frames.sent)
        .filteredOn(frame -> frame.roomId().equals(host.roomId()))
        .extracting(ScreenPreview::image)
        .containsExactly(image);
  }

  @Test
  void aCommandIsReadUpToItsLimit() throws Exception {
    assertThat(status("POST", "/commands", BodyPublishers.ofByteArray(command(COMMAND))))
        .isEqualTo(200);
    assertThat(status("POST", "/commands", BodyPublishers.ofByteArray(command(COMMAND + 1))))
        .isEqualTo(413);
  }

  /** Без {@code Content-Length} длину заранее не узнать: предел держит само чтение. */
  @Test
  void aCommandSentInChunksHasTheSameLimit() throws Exception {
    assertThat(
            status(
                "POST",
                "/commands",
                BodyPublishers.ofInputStream(() -> new ByteArrayInputStream(command(COMMAND)))))
        .isEqualTo(200);
    assertThat(
            status(
                "POST",
                "/commands",
                BodyPublishers.ofInputStream(() -> new ByteArrayInputStream(command(COMMAND + 1)))))
        .isEqualTo(413);
  }

  /** Всё, кроме {@code POST} на сам путь команд, — с прежним пределом. */
  @ParameterizedTest
  @CsvSource({
    "POST, /client-report",
    "POST, /commands/x",
    "PUT, /commands",
    "PATCH, /commands",
    "GET, /commands",
  })
  void everythingElseKeepsTheOldLimit(String method, String path) throws Exception {
    assertThat(status(method, path, BodyPublishers.ofByteArray(command(REST + 1)))).isEqualTo(413);
    assertThat(status(method, path, BodyPublishers.ofByteArray(command(REST)))).isNotEqualTo(413);
  }

  /** Тело, у которого длины не видно, ядро читает не дальше предела и ещё одного байта. */
  @ParameterizedTest
  @CsvSource({"/commands, 40960", "/client-report, 16384"})
  void anEndlessBodyIsReadNoFurtherThanTheLimit(String path, int limit) throws Exception {
    var read = new AtomicInteger();
    var request =
        new MockHttpServletRequest("POST", "/api/v1/rooms/" + host.roomId() + path) {
          @Override
          public ServletInputStream getInputStream() {
            return endless(read);
          }
        };
    var response = new MockHttpServletResponse();
    FilterChain chain =
        (_, _) -> {
          throw new AssertionError("дальше фильтра запрос не идёт");
        };
    guard.doFilter(request, response, chain);
    assertThat(response.getStatus()).isEqualTo(413);
    assertThat(read.get()).isEqualTo(limit + 1);
  }

  private static ServletInputStream endless(AtomicInteger read) {
    return new ServletInputStream() {
      @Override
      public int read() {
        read.incrementAndGet();
        return ' ';
      }

      @Override
      public boolean isFinished() {
        return false;
      }

      @Override
      public boolean isReady() {
        return true;
      }

      @Override
      public void setReadListener(ReadListener listener) {
        throw new UnsupportedOperationException();
      }
    };
  }
}
