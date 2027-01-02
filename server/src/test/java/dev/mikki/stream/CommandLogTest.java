package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.*;
import static org.assertj.core.api.Assertions.assertThat;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.shared.Json;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse.BodyHandlers;
import java.util.*;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.logging.LoggingSystem;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.core.env.Environment;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Содержимого сообщений журнал приложения не собирает — и тогда, когда Spring переведён на
 * отладочный уровень. Запросы настоящие, по сети: значения печатает сам Spring, разбирая тело, и
 * после его обновления проверять это заново должен тест.
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "spring.datasource.url=jdbc:h2:mem:command-log;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.e2ee=optin",
      "stream.e2ee-chat=on",
      "stream.e2ee-files=on",
      "logging.level.org.springframework=DEBUG"
    })
@ActiveProfiles("local")
@ExtendWith(OutputCaptureExtension.class)
class CommandLogTest {
  static final String MARK = "PRIMETA";

  @Autowired RoomService rooms;
  @Autowired Environment environment;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;

  /** Уровень журнала общий на весь процесс: соседним тестам отладочный не нужен. */
  @AfterAll
  static void quiet() {
    LoggingSystem.get(CommandLogTest.class.getClassLoader())
        .setLogLevel("org.springframework", null);
  }

  static Map<String, Object> message(String field, String value) {
    return Map.of("type", "message.send", field, value);
  }

  static Map<String, Object> key(String field, Object value) {
    var body = new HashMap<String, Object>(Map.of("type", "e2ee.post", "option", "key"));
    body.put("data", "AAAA");
    body.put(field, value);
    return body;
  }

  @Test
  void theDebugLevelOfSpringDoesNotShowWhatWasSent(CapturedOutput output) throws Exception {
    var open = rooms.create(new Create(UUID.randomUUID(), "Открытая", "Анна", false));
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис").participantId();

    var refused = new LinkedHashMap<String, Map<String, Object>>();
    refused.put("алфавит data", key("data", MARK + "+"));
    refused.put("алфавит пакета", key("boxes", Map.of(boris, MARK + "+")));
    refused.put("имя пакета", key("boxes", Map.of(MARK, "AAAA")));
    refused.put("адресат", key("to", List.of(MARK)));
    refused.put("тип only", key("only", MARK));
    refused.put("тип data", key("data", Map.of(MARK, 1)));
    refused.put("неизвестный вид", key("option", MARK));
    refused.put("алфавит конверта", message("envelope", "e1:" + MARK + "+"));
    var seen = new LinkedHashMap<String, List<String>>();
    for (var one : refused.entrySet())
      seen.put(one.getKey(), shown(output, anna, one.getValue(), 400));
    seen.put(
        "текст длиннее предела",
        shown(output, open, message("text", MARK + "Ж".repeat(4000)), 400));
    seen.put("текст в шифрованной встрече", shown(output, anna, message("text", MARK), 409));

    seen.put("принятый текст", shown(output, open, message("text", MARK), 200));
    seen.put("принятый конверт", shown(output, anna, message("envelope", "e1:" + MARK), 200));
    var sent = new HashMap<>(key("data", MARK));
    sent.put("boxes", Map.of(boris, MARK));
    seen.put("принятая пересылка", shown(output, anna, sent, 200));

    // Имя файла в шифрованной встрече — ошибка страницы (Р-208), и журнал о ней имени не
    // пересказывает.
    seen.put("имя файла", shown(output, anna, "attachments", file(MARK), 400));
    seen.put(
        "имя файла длиннее предела",
        shown(output, anna, "attachments", file(MARK.repeat(40)), 400));
    seen.values().removeIf(List::isEmpty);
    assertThat(seen).isEmpty();
  }

  static Map<String, Object> file(String name) {
    return Map.of("name", name, "size", 4);
  }

  private List<String> shown(
      CapturedOutput output, Admission by, Map<String, Object> command, int expected)
      throws Exception {
    return shown(output, by, "commands", command, expected);
  }

  /** Отправить во встречу и вернуть строки журнала, в которых видно отправленное. */
  private List<String> shown(
      CapturedOutput output, Admission by, String door, Map<String, Object> command, int expected)
      throws Exception {
    var body = new HashMap<>(command);
    body.put("commandId", UUID.randomUUID().toString());
    int before = output.getAll().length();
    var request =
        HttpRequest.newBuilder(
                URI.create(
                    "http://127.0.0.1:"
                        + environment.getRequiredProperty("local.server.port")
                        + "/api/v1/rooms/"
                        + by.roomId()
                        + "/"
                        + door))
            .header("Authorization", "Bearer " + by.credential())
            .header("Content-Type", "application/json")
            .POST(BodyPublishers.ofString(Json.write(body)))
            .build();
    try (var client = HttpClient.newHttpClient()) {
      var answer = client.send(request, BodyHandlers.ofString());
      assertThat(answer.statusCode()).as(answer.body()).isEqualTo(expected);
      assertThat(answer.body()).doesNotContain(MARK);
    }
    // Эту строку Spring пишет последней и только на отладочном уровне: журнал запроса полон.
    long until = System.currentTimeMillis() + 10_000;
    while (!output.getAll().substring(before).contains("Completed " + expected)) {
      assertThat(System.currentTimeMillis()).as("запись о конце запроса").isLessThan(until);
      Thread.sleep(5);
    }
    return output.getAll().substring(before).lines().filter(line -> line.contains(MARK)).toList();
  }
}
