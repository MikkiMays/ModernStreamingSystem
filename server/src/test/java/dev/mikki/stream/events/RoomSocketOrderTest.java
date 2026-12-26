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
import java.net.InetSocketAddress;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Номера сокета идут только вперёд: проход, прочитавший комнату раньше, чем сокет ушёл дальше, ему
 * ничего не шлёт — ни снимка, ни событий. Человек не видит встречу, какой она была секунду назад.
 *
 * <p>Контекст тот же, что у {@link RoomSocketDeliveryTest}, — Spring поднимает его один раз.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:delivery;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-ip.chat-messages=off"
    })
@ActiveProfiles("local")
class RoomSocketOrderTest {
  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired JdbcClient jdbc;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());
  static final AtomicInteger sessions = new AtomicInteger();
  final List<Client> opened = new ArrayList<>();

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
  }

  @AfterEach
  void closeSockets() {
    for (var client : opened) socket.afterConnectionClosed(client.session, CloseStatus.NORMAL);
  }

  /** Сокет участника: что ему пришло. */
  final class Client {
    final WebSocketSession session = mock(WebSocketSession.class);
    final List<JsonNode> received = new CopyOnWriteArrayList<>();

    Client(Admission who, long after) throws Exception {
      when(session.getId()).thenReturn("o" + sessions.incrementAndGet());
      when(session.isOpen()).thenReturn(true);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.13", 4000));
      doAnswer(
              call -> {
                received.add(Json.tree(((TextMessage) call.getArgument(0)).getPayload()));
                return null;
              })
          .when(session)
          .sendMessage(any());
      opened.add(this);
      socket.afterConnectionEstablished(session);
      packet(
          Map.of(
              "type",
              "auth",
              "roomId",
              who.roomId(),
              "credential",
              who.credential(),
              "after",
              after));
      delivered();
    }

    void packet(Map<String, ?> packet) throws Exception {
      socket.handleMessage(session, new TextMessage(Json.write(packet)));
    }

    RoomSocket.Connection connection() {
      return socket.connection(session.getId());
    }

    /** Что пришло после первых {@code count} сообщений — видом и номером. */
    List<String> since(int count) {
      return received.stream()
          .skip(count)
          .map(
              m ->
                  m.path("type").asText()
                      + " "
                      + m.path(m.path("type").asText()).path("sequence").asText())
          .toList();
    }
  }

  void delivered() {
    long until = System.currentTimeMillis() + 5000;
    while (!socket.quiet()) {
      if (System.currentTimeMillis() > until) throw new AssertionError("Рассылка не закончилась");
      Thread.onSpinWait();
    }
  }

  Admission create(boolean approval) {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", approval));
  }

  Admission join(Admission host, String name) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], name));
  }

  long say(Admission by, String text) {
    return rooms
        .command(
            by.roomId(),
            by.credential(),
            new Command(UUID.randomUUID(), "message.send", text, null, 0))
        .sequence();
  }

  /** Событие, о котором память этого процесса не знает: записано прямо в базу. */
  long foreignEvent(String roomId) {
    var room = rooms.read(roomId);
    room.sequence++;
    var event =
        new Event(
            1,
            UUID.randomUUID().toString(),
            room.sequence,
            "room.changed",
            EventPayload.changed(),
            now.get());
    jdbc.sql("UPDATE rooms SET state=? WHERE id=?").params(Json.write(room), room.id).update();
    jdbc.sql("INSERT INTO room_events(room_id,sequence,body,expires_at) VALUES(?,?,?,?)")
        .params(room.id, room.sequence, Json.write(event), now.get() + 3_600_000L)
        .update();
    return room.sequence;
  }

  /** Своя команда дослала сокету больше, чем знает проход, прочитавший комнату до неё. */
  @Test
  void stalePassSendsNothing() throws Exception {
    var host = create(false);
    var guest = join(host, "Гость");
    var client = new Client(guest, -1);
    long before = rooms.read(host.roomId()).sequence;
    var stale = rooms.pass(host.roomId());
    client.packet(
        Map.of(
            "type",
            "command",
            "command",
            Map.of("commandId", UUID.randomUUID(), "type", "message.send", "text", "Своё")));
    delivered();
    assertThat(client.connection().sequence()).isEqualTo(before + 1);
    int count = client.received.size();

    socket.flushRoom(host.roomId(), () -> stale);
    delivered();
    assertThat(client.since(count)).isEmpty();
    assertThat(client.connection().sequence()).isEqualTo(before + 1);

    say(host, "Чужое");
    delivered();
    assertThat(client.since(count)).containsExactly("event " + (before + 2));
  }

  /** Ожидающему у двери каждый проход несёт снимок — но не старее того, что у него уже есть. */
  @Test
  void stalePassDoesNotRewindDoorView() throws Exception {
    var host = create(true);
    var waiting = join(host, "За дверью");
    var client = new Client(waiting, -1);
    var stale = rooms.pass(host.roomId());
    long sequence = say(host, "Без него");
    delivered();
    assertThat(client.received.getLast().path("snapshot").path("sequence").asLong())
        .isEqualTo(sequence);
    int count = client.received.size();

    socket.flushRoom(host.roomId(), () -> stale);
    delivered();
    assertThat(client.since(count)).isEmpty();
    assertThat(client.connection().sequence()).isEqualTo(sequence);
  }

  /**
   * После подъёма резерва браузер приходит с номером больше, чем есть у комнаты: первая досылка ему
   * не верит и отдаёт снимок. «Не старее отправленного» — только про то, что отправил этот сокет.
   */
  @Test
  void firstFlushTrustsNobody() throws Exception {
    var host = create(false);
    long sequence = rooms.read(host.roomId()).sequence;
    var client = new Client(host, sequence + 100);
    assertThat(client.received)
        .extracting(message -> message.path("type").asText())
        .containsExactly("authenticated", "snapshot");
    assertThat(client.received.getLast().path("snapshot").path("sequence").asLong())
        .isEqualTo(sequence);
    assertThat(client.connection().sequence()).isEqualTo(sequence);
    long next = say(host, "Дальше по порядку");
    delivered();
    assertThat(client.since(2)).containsExactly("event " + next);
  }

  /** Проход досылает ровно до своей комнаты: событие новее разошлёт тот, кто за ним и придёт. */
  @Test
  void feedStopsAtPassSequence() throws Exception {
    var host = create(false);
    var client = new Client(host, -1);
    var connection = client.connection();
    int count = client.received.size();
    // Под замком сокета: его собственные проходы по расписанию подождут конца опыта.
    synchronized (connection) {
      long own = foreignEvent(host.roomId());
      var pass = rooms.pass(host.roomId());
      long newer = foreignEvent(host.roomId());
      socket.flushRoom(host.roomId(), () -> pass);
      delivered();
      assertThat(client.since(count)).containsExactly("event " + own);
      assertThat(connection.sequence()).isEqualTo(own);
      socket.flushRoom(host.roomId());
      delivered();
      assertThat(client.since(count)).containsExactly("event " + own, "event " + newer);
    }
  }
}
