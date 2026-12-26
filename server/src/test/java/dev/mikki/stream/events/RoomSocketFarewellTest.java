package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.stream.LongStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Прощание с сокетом (Р-177): ядро его уже отпустило, но досылает принятое. На всё — один срок
 * отправки, и до конца прощания сокет считается в пределе адреса. Кто читает как обычно, разницы не
 * видит. Соединение настоящее: подставная сессия не знает, чем кончается закрытие, на которое не
 * отвечают.
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "spring.datasource.url=jdbc:h2:mem:farewell;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.socket.send-timeout-ms=4000",
      "stream.abuse.per-ip.sockets=4",
      "stream.abuse.per-member.sockets=3",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off"
    })
@ActiveProfiles("local")
class RoomSocketFarewellTest extends RealConnections {
  /** Кто читает как обычно, обязан успеть и на занятой машине, — отсюда четыре секунды. */
  static final int SEND_TIMEOUT = 4000;

  /** Срок, секундный проход, который его замечает, и запас на занятую машину. */
  static final int CUT = SEND_TIMEOUT + 2000;

  /** Столько {@link Trickle} к сроку не дочитает, как бы быстра ни была машина. */
  static final int LONG = 500;

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired MeterRegistry registry;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  final HttpClient client = HttpClient.newHttpClient();
  double slow, overflow, farewell;

  @BeforeEach
  void setUp() {
    slow = RoomSocketStallTest.lost(registry, "slow");
    overflow = RoomSocketStallTest.lost(registry, "overflow");
    farewell = RoomSocketStallTest.lost(registry, "farewell");
  }

  @AfterEach
  void everyoneLeft() {
    // Не `close`: он ждал бы, пока закроются сокеты.
    client.shutdownNow();
    RoomSocketStallTest.until(
        () -> socket.open() + socket.departing() == 0, 10_000, "сокеты закрыты");
  }

  /** Сколько сокетов закрыто за отставание с начала опыта: по причине и всего. */
  void lost(int cut) {
    assertThat(RoomSocketStallTest.lost(registry, "farewell") - farewell).isEqualTo(cut);
    assertThat(RoomSocketStallTest.lost(registry, "slow")).isEqualTo(slow);
    assertThat(RoomSocketStallTest.lost(registry, "overflow")).isEqualTo(overflow);
  }

  double sockets(String state) {
    return registry.get("cord.room.sockets").tag("state", state).gauge().value();
  }

  Admission create() {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
  }

  Admission join(Admission host) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
  }

  long say(Admission by, String text) {
    return rooms
        .command(
            by.roomId(),
            by.credential(),
            new Command(UUID.randomUUID(), "message.send", text, null, 0))
        .sequence();
  }

  /** Встреча, в которой гость знает всё до {@code known}, а потом много говорили. */
  final class Talk {
    final Admission host = create();
    final Admission guest = join(host);
    final long known = rooms.read(host.roomId()).sequence;
    long last;

    Talk(int messages) {
      for (int i = 0; i < messages; i++) last = say(host, i + "ю".repeat(1000) + "x".repeat(2000));
    }

    /**
     * Соединение гостя в ядре, когда вся первая досылка уже в его очереди. Ждать первого пакета
     * мало: сокет, отпущенный посреди досылки, остатка не получит, и прощание кончится раньше
     * срока.
     */
    RoomSocket.Connection behind() {
      RoomSocketStallTest.until(
          () -> socket.connections().stream().anyMatch(c -> c.sequence() >= last),
          10_000,
          "первая досылка в очереди");
      return socket.connections().getFirst();
    }

    /** Ещё три сокета того же гостя, каждый читает: самый старый — лишний. */
    List<Reader> three() throws Exception {
      var readers = new ArrayList<Reader>();
      for (int i = 0; i < 3; i++) {
        // Самый старый — по миллисекундам: первый и следующий не должны оказаться ровесниками.
        Thread.sleep(2);
        readers.add(new Reader(client, guest, last));
      }
      return readers;
    }
  }

  /**
   * Читает не торопясь и на закрытие не отвечает: в срок одной отправки укладывается, в срок
   * прощания — нет.
   */
  final class Trickle extends Raw {
    Trickle(Admission who, long after) throws Exception {
      super(who, after, 4096);
      Thread.ofVirtual()
          .start(
              () -> {
                var some = new byte[4096];
                try {
                  while (raw.getInputStream().read(some) >= 0) Thread.sleep(20);
                } catch (Exception over) {
                  // Соединения больше нет.
                }
              });
    }

    /** Когда сервер закончил соединение. */
    long ended(long limitMs) throws Exception {
      long until = System.currentTimeMillis() + limitMs;
      while (!closedByServer()) {
        assertThat(System.currentTimeMillis()).as("соединение закончено").isLessThan(until);
        Thread.sleep(10);
      }
      return System.currentTimeMillis();
    }
  }

  @Test
  void slowReaderLosesQueueByDeadline() throws Exception {
    var talk = new Talk(LONG);
    try (var trickle = new Trickle(talk.guest, talk.known)) {
      var pushedOut = talk.behind();
      long before = System.currentTimeMillis();
      var live = talk.three();
      assertThat(socket.departing()).as("прощается").isEqualTo(1);
      assertThat(sockets("departing")).isEqualTo(1);
      assertThat(sockets("open")).isEqualTo(3);
      assertThat(pushedOut.outbox.pending()).as("ещё не дослано").isPositive();

      RoomSocketStallTest.until(() -> socket.departing() == 0, 30_000, "прощание кончилось");
      long cut = System.currentTimeMillis() - before;
      assertThat(cut).as("очередь закрыта").isBetween((long) SEND_TIMEOUT, (long) CUT);
      assertThat(pushedOut.outbox.closed()).isTrue();
      assertThat(pushedOut.outbox.pending()).isZero();
      // Ответа на закрытие он не пришлёт, и ждать его ядро не должно.
      long gone = trickle.ended(5000) - before;
      LoggerFactory.getLogger(getClass())
          .info("Очередь закрыта через {} мс, соединение — через {} мс", cut, gone);
      lost(1);

      // Остальные сокеты того же участника работают.
      long sequence = say(talk.host, "Дальше");
      for (var one : live) assertThat(one.latch(sequence).await(1, TimeUnit.SECONDS)).isTrue();
      assertThat(socket.open()).isEqualTo(3);
    }
  }

  /** Лишнему сокету адреса отказывают у двери: без единого пакета, кодом 1008. */
  void refused() throws Exception {
    var extra = new Reader(client);
    assertThat(extra.closed.get(5, TimeUnit.SECONDS)).isEqualTo(1008);
    assertThat(extra.received).isEmpty();
  }

  @Test
  void departingCountsTowardAddressLimit() throws Exception {
    var talk = new Talk(LONG);
    try (var _ = new Trickle(talk.guest, talk.known)) {
      talk.behind();
      talk.three();
      refused();
      assertThat(socket.departing()).as("прощание ещё идёт").isEqualTo(1);
      assertThat(socket.open()).isEqualTo(3);

      RoomSocketStallTest.until(() -> socket.departing() == 0, CUT + 5000, "прощание кончилось");
      new Reader(client, talk.host, talk.last);
      assertThat(socket.open()).isEqualTo(4);
      // Так же, как отказывают, когда все четыре живые.
      refused();
    }
  }

  /** Всё, что сервер прислал до конца, и код, с которым он закрыл. */
  record Rest(List<JsonNode> packets, int code) {}

  static Rest rest(Raw from) throws Exception {
    var in = new DataInputStream(from.raw.getInputStream());
    var packets = new ArrayList<JsonNode>();
    var text = new ByteArrayOutputStream();
    while (true) {
      int head = in.readUnsignedByte();
      long length = in.readUnsignedByte();
      if (length == 126) length = in.readUnsignedShort();
      else if (length == 127) length = in.readLong();
      var body = in.readNBytes((int) length);
      switch (head & 0xF) {
        case 0, 1 -> {
          text.writeBytes(body);
          if ((head & 0x80) != 0) {
            packets.add(Json.tree(text.toString(StandardCharsets.UTF_8)));
            text.reset();
          }
        }
        case 8 -> {
          return new Rest(packets, (body[0] & 0xFF) << 8 | body[1] & 0xFF);
        }
        default -> {}
      }
    }
  }

  @Test
  void farewellOfAHealthyPeerIsUntouched() throws Exception {
    var talk = new Talk(60);
    try (var healthy = new Raw(talk.guest, talk.known, 32_768)) {
      var pushedOut = talk.behind();
      talk.three();
      assertThat(socket.departing()).as("прощается").isEqualTo(1);
      assertThat(pushedOut.outbox.pending()).as("ещё не дослано").isPositive();

      var rest = rest(healthy);
      assertThat(rest.code()).isEqualTo(1008);
      assertThat(rest.packets().getFirst().path("type").asText()).isEqualTo("authenticated");
      assertThat(
              rest.packets().stream().skip(1).map(p -> p.path("event").path("sequence").asLong()))
          .isEqualTo(LongStream.rangeClosed(talk.known + 1, talk.last).boxed().toList());
      RoomSocketStallTest.until(() -> socket.departing() == 0, 5000, "прощание кончилось");
      lost(0);
    }
  }

  /**
   * Досылать нечего — очередь закрывается сразу и в другом потоке, может быть, раньше, чем ядро
   * дошло до следующей строчки. Прощание и тогда не оставляет следа: записано оно до того, как
   * очередь начали закрывать. Чтобы не ловить это по случаю, сессия здесь уступает закрытию: пока
   * отпускающий поток спрашивает её номер, начатое закрытие успевает кончиться.
   */
  @Test
  void emptyFarewellLeavesNothingBehind() throws Exception {
    var dropping = Thread.currentThread();
    var closed = new CountDownLatch(1);
    var session = mock(WebSocketSession.class);
    when(session.isOpen()).thenReturn(true);
    when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
    when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.18.0.1", 4000));
    when(session.getId())
        .thenAnswer(
            _ -> {
              if (Thread.currentThread() == dropping) closed.await(200, TimeUnit.MILLISECONDS);
              return "empty-farewell";
            });
    doAnswer(
            call -> {
              socket.afterConnectionClosed(session, call.getArgument(0));
              closed.countDown();
              return null;
            })
        .when(session)
        .close(any(CloseStatus.class));
    socket.afterConnectionEstablished(session);
    socket.handleMessage(session, new TextMessage("мусор"));
    assertThat(closed.await(5, TimeUnit.SECONDS)).as("закрыт").isTrue();
    assertThat(socket.departing()).isZero();
    assertThat(socket.open()).isZero();
    lost(0);
  }
}
