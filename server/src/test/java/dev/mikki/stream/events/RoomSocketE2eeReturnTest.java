package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.E2eeMeetings;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.Contracts.Admission;
import dev.mikki.stream.room.Contracts.Command;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.shared.Json;
import java.net.InetSocketAddress;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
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
 * Сокет вернувшегося в шифрованную встречу: вместо длинной ленты — один снимок, а дальше события,
 * как у всех. Очередь и рассылка — настоящие.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2ee-socket-return;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off",
      "stream.chat.room-history-bytes=1048576",
      "stream.e2ee=optin",
      "stream.e2ee-chat=on"
    })
@ActiveProfiles("local")
class RoomSocketE2eeReturnTest {
  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired JdbcClient jdbc;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;

  @Test
  void whoReturnsGetsOneSnapshotAndStays() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    long after = rooms.read(anna.roomId()).sequence;
    for (int i = 0; weight(anna.roomId(), after) <= 262_144; i++) {
      var head = "e1:%06d".formatted(i);
      rooms.command(
          anna.roomId(),
          anna.credential(),
          E2eeMeetings.message(head + "A".repeat(32_771 - head.length()), null));
    }
    RoomSocketStallTest.until(socket::quiet, 20_000, "рассылка кончилась");

    var texts = new CopyOnWriteArrayList<String>();
    var session = session("return", texts);
    try {
      enter(session, boris, after);
      RoomSocketStallTest.until(socket::quiet, 20_000, "очередь разобрана");
      assertThat(types(texts)).containsExactly("authenticated", "snapshot");
      assertThat(Json.tree(texts.get(1)).path("snapshot").path("sequence").asLong())
          .isEqualTo(rooms.read(anna.roomId()).sequence);
      var connection = socket.connection(session.getId());
      assertThat(connection.outbox.closed()).isFalse();

      rooms.command(anna.roomId(), anna.credential(), E2eeMeetings.message("e1:NEXT", null));
      RoomSocketStallTest.until(() -> texts.size() == 3, 5000, "следующее событие");
      assertThat(types(texts)).endsWith("event");
      assertThat(socket.connection(session.getId())).isSameAs(connection);
    } finally {
      socket.afterConnectionClosed(session, CloseStatus.NORMAL);
    }
  }

  /**
   * Конец встречи стирает её журнал (Р-202), и узнаёт о конце каждый: сокет, который всё получил, —
   * событием, а отставший — снимком завершённой встречи. Сказанного в ней ни тот, ни другой уже не
   * получит.
   */
  @Test
  void theEndReachesBothTheCurrentAndTheLate() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var vera = E2eeMeetings.join(rooms, anna, "Вера");
    long after = rooms.read(anna.roomId()).sequence;
    var heard = new CopyOnWriteArrayList<String>();
    var missed = new CopyOnWriteArrayList<String>();
    var current = session("current", heard);
    var late = session("late", missed);
    try {
      enter(current, boris, after);
      RoomSocketStallTest.until(() -> heard.size() == 1, 5000, "вход");
      rooms.command(anna.roomId(), anna.credential(), E2eeMeetings.message("e1:SAID", null));
      RoomSocketStallTest.until(() -> heard.size() == 2, 5000, "сообщение");
      rooms.command(
          anna.roomId(), anna.credential(), new Command(UUID.randomUUID(), "close", null, null, 0));
      long last = rooms.read(anna.roomId()).sequence;
      RoomSocketStallTest.until(() -> heard.size() == 3, 5000, "конец");
      assertThat(types(heard)).containsExactly("authenticated", "event", "event");
      var end = Json.tree(heard.getLast()).path("event");
      assertThat(end.path("type").asText()).isEqualTo("room.changed");
      assertThat(end.path("sequence").asLong()).isEqualTo(last);

      enter(late, vera, after);
      RoomSocketStallTest.until(() -> missed.size() == 2, 5000, "снимок");
      assertThat(types(missed)).containsExactly("authenticated", "snapshot");
      var snapshot = Json.tree(missed.getLast()).path("snapshot");
      assertThat(snapshot.path("sequence").asLong()).isEqualTo(last);
      assertThat(snapshot.path("closedAt").asLong()).isPositive();
      assertThat(snapshot.path("chat").toString()).isEqualTo("{\"count\":0,\"last\":null}");
      assertThat(missed.getLast()).doesNotContain("SAID");
    } finally {
      socket.afterConnectionClosed(current, CloseStatus.NORMAL);
      socket.afterConnectionClosed(late, CloseStatus.NORMAL);
    }
  }

  private void enter(WebSocketSession session, Admission who, long after) throws Exception {
    socket.afterConnectionEstablished(session);
    say(
        session,
        Map.of(
            "type",
            "auth",
            "roomId",
            who.roomId(),
            "credential",
            who.credential(),
            "after",
            after));
  }

  private static WebSocketSession session(String id, List<String> texts) throws Exception {
    var session = mock(WebSocketSession.class);
    when(session.getId()).thenReturn(id);
    when(session.isOpen()).thenReturn(true);
    when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
    when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.32", 4000));
    var assembly = new Assembly();
    doAnswer(
            call -> {
              var text = assembly.add(call.getArgument(0));
              if (text != null) texts.add(text);
              return null;
            })
        .when(session)
        .sendMessage(any());
    return session;
  }

  private void say(WebSocketSession session, Map<String, ?> packet) throws Exception {
    socket.handleMessage(session, new TextMessage(Json.write(packet)));
  }

  private static List<String> types(List<String> texts) {
    return texts.stream().map(Json::tree).map((JsonNode m) -> m.path("type").asText()).toList();
  }

  private long weight(String roomId, long after) {
    return jdbc.sql(
            "SELECT COALESCE(SUM(OCTET_LENGTH(body)), 0) FROM room_events"
                + " WHERE room_id=? AND sequence>?")
        .params(roomId, after)
        .query(Long.class)
        .single();
  }
}
