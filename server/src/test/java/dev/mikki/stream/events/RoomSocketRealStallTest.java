package dev.mikki.stream.events;

import static java.time.Duration.ofSeconds;
import static org.assertj.core.api.Assertions.*;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.E2eeMeetings;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.net.http.HttpClient;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * То же, что {@link RoomSocketStallTest}, но с настоящим Tomcat и настоящим TCP: участник вошёл во
 * встречу и перестал читать. Подставная сессия не знает, как ведёт себя заполненный буфер отправки
 * — когда отправка встаёт, кто и когда её прерывает, закрывается ли соединение, если собеседник не
 * отвечает.
 *
 * <p>Буферы соединения здесь малы нарочно: с обычными зависание наступало бы на мегабайтах.
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "spring.datasource.url=jdbc:h2:mem:real-stall;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.socket.send-timeout-ms=5000",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off"
    })
@ActiveProfiles("local")
class RoomSocketRealStallTest extends RealConnections {
  static final int SEND_TIMEOUT = 5000;

  /** Кадр превью показа — около 20 КБ. */
  static final String FRAME = "A".repeat(20_000);

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired MeterRegistry registry;
  @Autowired JdbcClient jdbc;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;

  /** Сокеты прошлого опыта закрываются своим чередом — следующий начинает с пустого ядра. */
  @AfterEach
  void everyoneLeft() throws Exception {
    long until = System.currentTimeMillis() + 10_000;
    while (socket.open() + socket.departing() > 0) {
      assertThat(System.currentTimeMillis()).as("сокеты закрыты").isLessThan(until);
      Thread.sleep(10);
    }
  }

  /**
   * Слать кадры превью, пока соединение не встанет: у неподвижного читателя в приёмном буфере
   * перестаёт прибавляться, а у сервера отправка так и не кончилась. Ответ — когда прибавилось в
   * последний раз.
   */
  long fill(Deaf deaf, Admission showing) throws Exception {
    long began = System.currentTimeMillis();
    long grown = began;
    int held = -1;
    while (System.currentTimeMillis() - grown < 300 || socket.quiet()) {
      assertThat(System.currentTimeMillis() - began).as("соединение встало").isLessThan(20_000);
      socket.preview(new ScreenPreview(showing.roomId(), showing.participantId(), FRAME));
      Thread.sleep(10);
      int now = deaf.raw.getInputStream().available();
      if (now != held) {
        held = now;
        grown = System.currentTimeMillis();
      }
    }
    return grown;
  }

  /** Сервер закрыл соединение вставшего не позже срока; ответ — через сколько после остановки. */
  static long letGo(Deaf deaf, long stopped, long limitMs) throws Exception {
    while (!deaf.closedByServer()) {
      assertThat(System.currentTimeMillis() - stopped)
          .as("соединение вставшего закрыто")
          .isLessThan(limitMs);
      Thread.sleep(50);
    }
    long gone = System.currentTimeMillis() - stopped;
    deaf.readToTheEnd();
    return gone;
  }

  @Test
  void deafParticipantDelaysNobodyAndIsLetGo() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Переставший"));
    var client = HttpClient.newHttpClient();
    try (var deaf = new Deaf(guest)) {
      var healthy = new Reader(client, host);
      assertThat(socket.open()).isEqualTo(2);
      double slow = RoomSocketStallTest.lost(registry, "slow");
      long stopped = fill(deaf, host);

      long slowest = 0;
      for (int i = 0; i < 50; i++) {
        long sequence =
            rooms
                .command(
                    host.roomId(),
                    host.credential(),
                    new Command(UUID.randomUUID(), "message.send", "Сообщение " + i, null, 0))
                .sequence();
        long said = System.nanoTime();
        assertThat(healthy.latch(sequence).await(1, TimeUnit.SECONDS))
            .as("сообщение %d дошло до здорового за секунду", i)
            .isTrue();
        slowest = Math.max(slowest, System.nanoTime() - said);
        if (i % 10 == 0) assertTimeoutPreemptively(ofSeconds(1), socket::catchUp);
      }
      long talked = System.currentTimeMillis() - stopped;
      assertThat(socket.open()).as("всё это время вставший был на месте").isEqualTo(2);

      while (socket.open() > 1) {
        assertThat(System.currentTimeMillis() - stopped)
            .as("вставший сокет закрыт")
            .isLessThan(SEND_TIMEOUT + 3000);
        assertTimeoutPreemptively(ofSeconds(1), socket::catchUp);
        Thread.sleep(50);
      }
      long dropped = System.currentTimeMillis() - stopped;

      long gone = letGo(deaf, stopped, 30_000);
      // Кто бы ни прервал стоящую отправку первым — секундный проход или сам Tomcat.
      RoomSocketStallTest.until(
          () -> RoomSocketStallTest.lost(registry, "slow") == slow + 1, 2000, "сокет сосчитан");

      // Вернулся с тем же пропуском — вошёл и получил снимок.
      var back = new Reader(client, guest);
      assertThat(back.received.getFirst().path("type").asText()).isEqualTo("authenticated");
      LoggerFactory.getLogger(getClass())
          .info(
              "Здоровому дошло не позже {} мс, 50 сообщений за {} мс; вставший сокет закрыт через"
                  + " {} мс, соединение — через {} мс",
              slowest / 1_000_000,
              talked,
              dropped,
              gone);
    } finally {
      // Не `close`: он ждал бы, пока закроются сокеты.
      client.shutdownNow();
    }
  }

  /**
   * Вставшего убрали из встречи: ядро забывает сокет сразу и дослать ему ничего не может. Стоящую
   * отправку прерывает срок самого Tomcat — он равен сроку очереди, а не двадцати секундам по
   * умолчанию, — и соединение не живёт дольше него.
   */
  @Test
  void deafParticipantWhoWasRemovedIsLetGoToo() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Убранный"));
    try (var deaf = new Deaf(guest)) {
      double slow = RoomSocketStallTest.lost(registry, "slow");
      double farewell = RoomSocketStallTest.lost(registry, "farewell");
      long stopped = fill(deaf, host);
      rooms.command(
          host.roomId(),
          host.credential(),
          new Command(UUID.randomUUID(), "participant.remove", null, guest.participantId(), 0));
      long removed = System.currentTimeMillis();
      while (socket.open() > 0) {
        assertThat(System.currentTimeMillis() - removed).as("забыт сразу").isLessThan(1000);
        Thread.sleep(10);
      }
      long gone = letGo(deaf, stopped, SEND_TIMEOUT + 3000);
      assertThat(RoomSocketStallTest.lost(registry, "slow"))
          .as("убран из встречи, а не за отставание")
          .isEqualTo(slow);
      assertThat(RoomSocketStallTest.lost(registry, "farewell"))
          .as("прощание оборвал срок, кто бы его ни отмерил")
          .isEqualTo(farewell + 1);
      LoggerFactory.getLogger(getClass()).info("Соединение убранного закрыто через {} мс", gone);
    }
  }

  Admission join(Admission host, String name) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], name));
  }

  /** Тело пакетов шифрования, дошедших до участника, — по порядку. */
  static List<String> posts(Reader reader) {
    return reader.received.stream()
        .filter(message -> message.path("type").asText().equals("e2ee"))
        .map(message -> message.path("data").asText())
        .toList();
  }

  /**
   * Сообщения шифрования у вставшего: отправителю отвечают сразу, остальным они приходят по
   * порядку.
   */
  @Test
  void deafParticipantDelaysNoEncryptionMessage() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
    var guest = join(host, "Переставший");
    var other = join(host, "Другой");
    jdbc.sql("UPDATE rooms SET e2ee=1 WHERE id=?").param(host.roomId()).update();
    var client = HttpClient.newHttpClient();
    try (var deaf = new Deaf(guest)) {
      var healthy = new Reader(client, other);
      fill(deaf, host);
      var sent = new ArrayList<String>();
      for (int i = 0; i < 50; i++) {
        var data = "N%03d".formatted(i);
        sent.add(data);
        assertTimeoutPreemptively(
            ofSeconds(1),
            () -> rooms.command(host.roomId(), host.credential(), E2eeMeetings.post("key", data)));
        RoomSocketStallTest.until(() -> posts(healthy).contains(data), 1000, "дошло " + data);
      }
      assertThat(posts(healthy)).containsExactlyElementsOf(sent);
    } finally {
      client.shutdownNow();
    }
  }

  /**
   * Кадр от участника — до 8192 знаков. Длиннее — соединение закрыто с {@code 1009}, и команда не
   * исполнена: такую шлют по HTTP.
   */
  @Test
  void aFrameLongerThanTheLimitClosesTheSocket() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
    var client = HttpClient.newHttpClient();
    try {
      var reader = new Reader(client, host);
      reader.web.sendText(padded(8192), true).get(10, TimeUnit.SECONDS);
      RoomSocketStallTest.until(
          () -> reader.received.stream().map(JsonNode::toString).anyMatch(m -> m.contains("pong")),
          5000,
          "кадр ровно в предел принят");
      reader.web.sendText(padded(8193), true).get(10, TimeUnit.SECONDS);
      assertThat(reader.closed.get(10, TimeUnit.SECONDS)).isEqualTo(1009);
    } finally {
      client.shutdownNow();
    }
  }

  /** Верный пакет ровно в столько знаков. */
  static String padded(int length) {
    var ping = Json.write(Map.of("type", "ping", "requestId", "r"));
    return ping.substring(0, ping.length() - 1) + " ".repeat(length - ping.length()) + "}";
  }
}
