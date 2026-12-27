package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.activity.InsightFacts;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.application.CommandDispatcher;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import jakarta.validation.Validator;
import java.net.InetSocketAddress;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.AdditionalAnswers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Отказ на команду по сокету называет её номер и статус — тот же, что у этого отказа по HTTP. Без
 * них страница не знала бы, которой из её команд отказали: ждала бы ответа и слала бы ту же ещё
 * раз.
 *
 * <p>Контекст тот же, что у {@link RoomSocketDeliveryTest}, — те же свойства и подмены, — поэтому
 * Spring поднимает его один раз на оба класса.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:delivery;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off"
    })
@ActiveProfiles("local")
class RoomSocketRefusalTest {
  static final AtomicInteger sessions = new AtomicInteger();

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired RateLimits limits;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> System.currentTimeMillis());
  }

  /** Сокет вошедшего: что ему пришло после входа. */
  final class Client {
    final WebSocketSession session = mock(WebSocketSession.class);
    final List<JsonNode> received = new CopyOnWriteArrayList<>();

    Client(String roomId, String credential) throws Exception {
      var id = "r" + sessions.incrementAndGet();
      when(session.getId()).thenReturn(id);
      when(session.isOpen()).thenReturn(true);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.9", 4000));
      doAnswer(
              call -> {
                received.add(Json.tree(((TextMessage) call.getArgument(0)).getPayload()));
                return null;
              })
          .when(session)
          .sendMessage(any());
      socket.afterConnectionEstablished(session);
      send(Map.of("type", "auth", "roomId", roomId, "credential", credential, "after", -1));
    }

    void send(Object packet) throws Exception {
      socket.handleMessage(session, new TextMessage(Json.write(packet)));
      Deliveries.settled(socket);
    }

    /** Отказы, которые ушли этому сокету. */
    List<JsonNode> refusals() {
      return received.stream().filter(m -> m.path("type").asText().equals("error")).toList();
    }

    void closed(CloseStatus status) throws Exception {
      verify(session, timeout(5000)).close(status);
    }

    void open() throws Exception {
      verify(session, after(100).never()).close(any());
    }
  }

  Admission meeting() {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
  }

  Client client(Admission who) throws Exception {
    var client = new Client(who.roomId(), who.credential());
    assertThat(client.received)
        .extracting(m -> m.path("type").asText())
        .containsExactly("authenticated", "snapshot");
    return client;
  }

  static Map<String, Object> frame(Object command) {
    return Map.of("type", "command", "command", command);
  }

  static Map<String, Object> command(Object id, String type) {
    return Map.of("commandId", id, "type", type, "generation", 0);
  }

  /** Ответ на ту же команду запросом по HTTP. */
  int overHttp(Admission who, Object command) throws Exception {
    return MockMvcBuilders.webAppContextSetup(web)
        .build()
        .perform(
            post("/api/v1/rooms/{id}/commands", who.roomId())
                .header("Authorization", "Bearer " + who.credential())
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(command)))
        .andReturn()
        .getResponse()
        .getStatus();
  }

  enum Refused {
    /** Слишком часто. */
    BY_THE_LIMIT(429, "RATE_LIMITED", "message.send"),
    /** Команда не по форме. */
    BY_THE_FORM(400, "INVALID_COMMAND", "нет такой"),
    /** Встреча против. */
    BY_THE_ROOM(409, "BOARD_CLOSED", "board.close"),
    /** Пропуск отозван: сокет, как и раньше, отпускают. */
    BY_THE_PASS(403, "FORBIDDEN", "message.send");

    final int status;
    final String code;
    final String type;

    Refused(int status, String code, String type) {
      this.status = status;
      this.code = code;
      this.type = type;
    }
  }

  @ParameterizedTest
  @EnumSource(Refused.class)
  void aRefusedCommandIsNamed(Refused why) throws Exception {
    var host = meeting();
    var page = client(host);
    switch (why) {
      case BY_THE_LIMIT -> {
        for (int i = 0; i < 120; i++) limits.hit(commands(host), Rate.perMinute(120));
      }
      case BY_THE_PASS -> {
        // Прямо в записи: выход и исключение закрыли бы сокет раньше его команды.
        var room = rooms.read(host.roomId());
        room.members.get(host.participantId()).status = RoomState.Status.REMOVED;
        jdbc.sql("UPDATE rooms SET state=? WHERE id=?").params(Json.write(room), room.id).update();
      }
      default -> {}
    }
    var id = UUID.randomUUID();
    var command = new HashMap<>(command(id, why.type));
    command.put("text", "Слышно?");
    page.send(frame(command));
    assertThat(page.refusals()).hasSize(1);
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo(why.code);
    assertThat(refusal.path("message").asText()).isNotBlank();
    assertThat(refusal.path("commandId").asText()).isEqualTo(id.toString());
    assertThat(refusal.path("status").isInt()).isTrue();
    assertThat(refusal.path("status").asInt())
        .isEqualTo(why.status)
        .isEqualTo(overHttp(host, command));
    assertThat(refusal.properties()).hasSize(5);
    if (why == Refused.BY_THE_PASS) page.closed(CloseStatus.POLICY_VIOLATION);
    else page.open();
  }

  static String commands(Admission who) {
    return "command:" + Secrets.hash(who.credential());
  }

  /** Отказ не на команду номера не несёт, даже если он в пакете есть: отвечают не на неё. */
  @ParameterizedTest
  @CsvSource({"ping, INVALID_PING", "нет такого, UNKNOWN_COMMAND"})
  void aFrameThatIsNoCommandGetsNoNumber(String type, String code) throws Exception {
    var page = client(meeting());
    var id = UUID.randomUUID();
    page.send(
        Map.of(
            "type",
            type,
            "requestId",
            "x".repeat(65),
            "commandId",
            id,
            "command",
            command(id, "message.send")));
    assertThat(page.refusals()).hasSize(1);
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo(code);
    assertThat(refusal.path("status").asInt()).isEqualTo(400);
    assertThat(refusal.has("commandId")).isFalse();
    page.open();
  }

  /** Отказ входа — тоже не на команду. */
  @Test
  void aRefusedAuthGetsNoNumber() throws Exception {
    var page = new Client(meeting().roomId(), "чужой.пропуск");
    assertThat(page.received).hasSize(1);
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo("FORBIDDEN");
    assertThat(refusal.path("status").asInt()).isEqualTo(403);
    assertThat(refusal.has("commandId")).isFalse();
    page.closed(CloseStatus.POLICY_VIOLATION);
  }

  /** Вошёл, а первая рассылка отказала: статус есть и тут, и сокет остаётся. */
  @Test
  void aRefusalAfterTheEntryCarriesItsStatus() throws Exception {
    var who = meeting();
    var erased = mock(RoomService.class, AdditionalAnswers.delegatesTo(rooms));
    // Встречу стёрли между входом и рассылкой.
    doAnswer(
            _ -> {
              jdbc.sql("DELETE FROM rooms").update();
              return rooms.pass(who.roomId());
            })
        .when(erased)
        .pass(who.roomId());
    socket =
        new RoomSocket(
            erased,
            limits,
            web.getBean(Validator.class),
            web.getBean(StringRedisTemplate.class),
            web.getBean(StreamProperties.class),
            web.getBean(CommandDispatcher.class),
            web.getBean(ClientAddress.class),
            web.getBean(InsightFacts.class));
    var page = new Client(who.roomId(), who.credential());
    assertThat(page.received)
        .extracting(m -> m.path("type").asText())
        .containsExactly("authenticated", "error");
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo("ROOM_NOT_FOUND");
    assertThat(refusal.path("status").asInt()).isEqualTo(404);
    assertThat(refusal.has("commandId")).isFalse();
    page.open();
  }

  /** Номер не прочёлся — и назвать нечего: чужой текст обратно не уходит. */
  @ParameterizedTest
  @ValueSource(
      strings = {
        "17",
        "true",
        "{\"id\":1}",
        "\"не номер\"",
        "\"0b4bbd6e-0f3c-4a0b-9d53-6a8f2d1c7e90-\"",
        "\"0b4bbd6e-0f3c-4a0b-9d53-6a8f2d1c7e900b4bbd6e-0f3c-4a0b-9d53-6a8f2d1c7e90\""
      })
  void anUnreadableNumberIsNotEchoed(String id) throws Exception {
    var page = client(meeting());
    int before = page.received.size();
    page.send(frame(command(Json.tree(id), "message.send")));
    assertThat(page.received).hasSize(before);
    page.closed(CloseStatus.BAD_DATA);
  }

  /** Номера нет — команда не по форме, и отказ так и говорит: без номера. */
  @ParameterizedTest
  @ValueSource(strings = {"{}", "{\"commandId\":null}", "{\"commandId\":\"\"}"})
  void aCommandWithoutANumberIsRefusedWithoutOne(String body) throws Exception {
    var page = client(meeting());
    page.send(frame(Json.tree(body)));
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo("INVALID_COMMAND");
    assertThat(refusal.path("status").asInt()).isEqualTo(400);
    assertThat(refusal.has("commandId")).isFalse();
    page.open();
  }

  /**
   * Команду приняли, а досылка после неё отказала: вышедшему встреча беседы больше не отвечает.
   * Отказ — не на команду, и номера в нём нет: иначе страница сочла бы отвергнутым уже сделанное.
   */
  @Test
  void aRefusalAfterTheAckDoesNotNameTheCommand() throws Exception {
    var look = new RoomService.Look("telegram", null);
    var host =
        rooms.createByIdentity(
            new Create(UUID.randomUUID(), "Встреча беседы", "Организатор", false),
            look,
            new Entrant(Secrets.hash("identity:" + UUID.randomUUID()), null));
    var guest =
        rooms.enterByIdentity(
            host.roomId(),
            new Rejoin(UUID.randomUUID(), "Участник беседы"),
            true,
            look,
            new Entrant(Secrets.hash("identity:" + UUID.randomUUID()), null));
    var page = client(guest);
    var id = UUID.randomUUID();
    page.send(frame(command(id, "leave")));
    var ack = page.received.get(2);
    assertThat(ack.path("type").asText()).isEqualTo("ack");
    assertThat(ack.path("ack").path("commandId").asText()).isEqualTo(id.toString());
    assertThat(page.refusals()).hasSize(1);
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo("TELEGRAM_ONLY");
    assertThat(refusal.path("status").asInt()).isEqualTo(403);
    assertThat(refusal.has("commandId")).isFalse();
  }
}
