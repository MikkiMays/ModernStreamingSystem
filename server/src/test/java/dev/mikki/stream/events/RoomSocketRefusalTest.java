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
import dev.mikki.stream.game.Cards;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import jakarta.validation.Validator;
import java.net.InetSocketAddress;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.AdditionalAnswers;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.QueryTimeoutException;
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
import org.springframework.web.socket.handler.ExceptionWebSocketHandlerDecorator;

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
    /** Пропуск отозван: вместе с отказом уходит и сокет. */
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
      case BY_THE_PASS ->
          // Прямо в записи: выход и исключение закрыли бы сокет раньше его команды.
          rewrite(
              host,
              room -> room.members.get(host.participantId()).status = RoomState.Status.REMOVED);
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

  /** Переписать запись встречи мимо ядра. */
  void rewrite(Admission who, Consumer<RoomState> change) {
    var room = rooms.read(who.roomId());
    change.accept(room);
    jdbc.sql("UPDATE rooms SET state=? WHERE id=?").params(Json.write(room), room.id).update();
  }

  /** Отказали одной команде, а человек во встрече или у её двери: пропуск его при нём. */
  enum OnlyTheCommand {
    /** Карта уже вышла из руки: страница нажала дважды. */
    A_CARD_ALREADY_PLAYED(403, "FORBIDDEN"),
    /** Право только у организатора. */
    A_RIGHT_OF_THE_HOST(403, "FORBIDDEN"),
    /** Ждёт допуска, а говорить уже хочет. */
    A_WORD_FROM_THE_DOOR(410, "SESSION_ENDED");

    final int status;
    final String code;

    OnlyTheCommand(int status, String code) {
      this.status = status;
      this.code = code;
    }
  }

  /** Отказ одной команде сокета не стоит (Р-201): связь та же, и следующие команды идут по ней. */
  @ParameterizedTest
  @EnumSource(OnlyTheCommand.class)
  void aRefusalOfOneCommandKeepsTheSocket(OnlyTheCommand why) throws Exception {
    var host = meeting();
    var id = UUID.randomUUID();
    Admission who;
    Map<String, Object> command;
    switch (why) {
      case A_CARD_ALREADY_PLAYED -> {
        who = attacker(host, join(host));
        var table = rooms.read(host.roomId()).durak;
        var move = new HashMap<>(command(UUID.randomUUID(), "durak.act"));
        move.put("option", "attack");
        move.put("card", Cards.text(table.seats.get(table.attacker).hand.getFirst()));
        rooms.command(
            who.roomId(), who.credential(), Json.read(Json.write(move), Contracts.Command.class));
        command = move;
      }
      case A_RIGHT_OF_THE_HOST -> {
        who = join(host);
        command = new HashMap<>(command(id, "close"));
      }
      default -> {
        rooms.roomSettings(host.roomId(), host.credential(), new RoomSettings("Встреча", true));
        who = join(host);
        command = new HashMap<>(command(id, "message.send"));
        command.put("text", "Впустите");
      }
    }
    command.put("commandId", id);
    var page = client(who);
    page.send(frame(command));
    assertThat(page.refusals()).hasSize(1);
    var refusal = page.refusals().getFirst();
    assertThat(refusal.path("code").asText()).isEqualTo(why.code);
    assertThat(refusal.path("status").asInt()).isEqualTo(why.status);
    assertThat(refusal.path("commandId").asText()).isEqualTo(id.toString());
    var next = UUID.randomUUID();
    page.send(frame(command(next, "leave")));
    assertThat(page.received)
        .filteredOn(m -> m.path("type").asText().equals("ack"))
        .extracting(m -> m.path("ack").path("commandId").asText())
        .containsExactly(next.toString());
    page.open();
  }

  /** За столом двое, карты розданы: тот из них, чей ход. */
  Admission attacker(Admission host, Admission guest) {
    play(host, "durak.open", "podkidnoy", null);
    play(host, "durak.sit", null, 0);
    play(guest, "durak.sit", null, 1);
    play(host, "durak.deal", null, null);
    var table = rooms.read(host.roomId()).durak;
    return table.seats.get(table.attacker).memberId.equals(host.participantId()) ? host : guest;
  }

  void play(Admission who, String type, String option, Integer seat) {
    rooms.command(
        who.roomId(),
        who.credential(),
        new Command(
            UUID.randomUUID(), type, null, null, 0, null, null, null, null, option, seat, null));
  }

  Admission join(Admission host) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
  }

  /** Всё, чем пропуск или место за ним кончаются. */
  enum Lost {
    REMOVED(403, "FORBIDDEN"),
    /** Вернулся с другого устройства: прежний пропуск сменён. */
    REPLACED(403, "FORBIDDEN"),
    /** Личность Telegram забыта: пропуск погашен. */
    FORGOTTEN(403, "FORBIDDEN"),
    LEFT(410, "SESSION_ENDED"),
    /** Вышел из встречи беседы: её за дверью не читают вовсе. */
    LEFT_THE_CHAT(410, "SESSION_ENDED"),
    /** Срок входа или восстановления вышел. */
    LAPSED(410, "SESSION_ENDED"),
    CLOSED(410, "ROOM_CLOSED"),
    /** Само ядро так не пишет: завершение выводит и ждущих. Но место у двери кончилось и тут. */
    CLOSED_WHILE_WAITING(410, "ROOM_CLOSED"),
    HISTORY_EXPIRED(410, "HISTORY_EXPIRED");

    final int status;
    final String code;

    Lost(int status, String code) {
      this.status = status;
      this.code = code;
    }
  }

  /**
   * Команда того, кто пропуск или место потерял: отказ, и сокет закрыт сразу. Сокет здесь в стороне
   * от рассылки — иначе исключённого и сменённого она отпустила бы раньше его команды.
   */
  @ParameterizedTest
  @EnumSource(Lost.class)
  void aLostPassClosesTheSocket(Lost how) throws Exception {
    socket = apart(rooms);
    var identity = Secrets.hash("identity:" + UUID.randomUUID());
    boolean chat = how == Lost.FORGOTTEN || how == Lost.LEFT_THE_CHAT;
    var host = chat ? chatMeeting() : meeting();
    var guest = chat ? enter(host, identity) : join(host);
    var page = client(guest);
    switch (how) {
      case REMOVED ->
          rooms.command(
              host.roomId(),
              host.credential(),
              new Command(UUID.randomUUID(), "participant.remove", null, guest.participantId(), 0));
      case REPLACED ->
          rooms.rejoin(guest.roomId(), guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));
      case FORGOTTEN -> rooms.forgetIdentity(identity);
      case LEFT, LEFT_THE_CHAT -> play(guest, "leave", null, null);
      case LAPSED -> later(Duration.ofSeconds(config().joinSeconds() + 1));
      case CLOSED -> play(host, "close", null, null);
      case CLOSED_WHILE_WAITING ->
          rewrite(
              host,
              room -> {
                room.closedAt = rooms.now();
                room.members.get(guest.participantId()).status = RoomState.Status.WAITING;
              });
      case HISTORY_EXPIRED -> {
        play(host, "close", null, null);
        later(config().retention().closedHistory().plusSeconds(1));
      }
    }
    int before = page.received.size();
    var id = UUID.randomUUID();
    var command = new HashMap<>(command(id, "message.send"));
    command.put("text", "Слышно?");
    page.send(frame(command));
    page.closed(CloseStatus.POLICY_VIOLATION);
    assertThat(page.received).hasSize(before + 1);
    var refusal = page.received.getLast();
    assertThat(refusal.path("code").asText()).isEqualTo(how.code);
    assertThat(refusal.path("status").asInt()).isEqualTo(how.status);
    assertThat(refusal.path("commandId").asText()).isEqualTo(id.toString());
    page.send(frame(command(UUID.randomUUID(), "leave")));
    assertThat(page.received).as("закрытый сокет команд не читает").hasSize(before + 1);
  }

  /** Сокет остался, но запретное без конца не шлют: предел участника считает и отказанные. */
  @Test
  void forbiddenCommandsMeetTheLimitOfTheMember() throws Exception {
    var watched = watched();
    socket = apart(watched);
    var guest = join(meeting());
    var page = client(guest);
    for (int i = 0; i < 118; i++) limits.hit(commands(guest), Rate.perMinute(120));
    for (int i = 0; i < 5; i++) page.send(frame(command(UUID.randomUUID(), "close")));
    assertThat(page.refusals())
        .extracting(m -> m.path("status").asInt())
        .containsExactly(403, 403, 429, 429, 429);
    page.open();
    verify(watched, times(1 + 2)).reader(any(), any());
    // Простым чтением: замка строки отказ не ждёт и другим его не держит.
    verify(watched, times(1 + 2)).read(any());
    verify(watched, never()).lock(any());
  }

  /** Встречу удалили между отказом и вопросом о пропуске: спрашивать не о чем, и сокет закрыт. */
  @Test
  void aRoomErasedBeforeThePassIsReadAgainClosesTheSocket() throws Exception {
    var watched = watched();
    socket = apart(watched);
    var guest = join(meeting());
    var page = client(guest);
    doAnswer(
            _ -> {
              jdbc.sql("DELETE FROM rooms").update();
              return rooms.read(guest.roomId());
            })
        .when(watched)
        .read(guest.roomId());
    page.send(frame(command(UUID.randomUUID(), "close")));
    assertThat(page.refusals()).extracting(m -> m.path("status").asInt()).containsExactly(403);
    page.closed(CloseStatus.POLICY_VIOLATION);
  }

  /**
   * Пропуск не прочёлся — значит, цел он или нет, неизвестно, и сокет не остаётся. Закрывает его
   * обёртка Spring, в которой обработчик стоит и у настоящего соединения.
   */
  @Test
  void aPassThatCannotBeReadAgainDoesNotKeepTheSocket() throws Exception {
    var watched = watched();
    socket = apart(watched);
    var guest = join(meeting());
    var page = client(guest);
    doThrow(new QueryTimeoutException("база не ответила")).when(watched).read(guest.roomId());
    new ExceptionWebSocketHandlerDecorator(socket)
        .handleMessage(
            page.session, new TextMessage(Json.write(frame(command(UUID.randomUUID(), "close")))));
    verify(page.session, timeout(5000)).close(any());
    Deliveries.settled(socket);
    assertThat(page.refusals()).extracting(m -> m.path("status").asInt()).containsExactly(403);
  }

  /** Пропуск перечитывают только после такого отказа: обычная дорога в базу лишний раз не ходит. */
  @Test
  void thePassIsReadAgainOnlyAfterSuchARefusal() throws Exception {
    var watched = watched();
    socket = apart(watched);
    var host = meeting();
    var page = client(host);
    var said = new HashMap<>(command(UUID.randomUUID(), "message.send"));
    said.put("text", "Слышно?");
    page.send(frame(said));
    page.send(frame(command(UUID.randomUUID(), "нет такой")));
    page.send(frame(command(UUID.randomUUID(), "board.close")));
    assertThat(page.refusals()).extracting(m -> m.path("status").asInt()).containsExactly(400, 409);
    // Вышел из встречи беседы: отказала уже досылка — самому пропуску, спрашивать о нём нечего.
    var gone = client(enter(chatMeeting(), Secrets.hash("identity:" + UUID.randomUUID())));
    gone.send(frame(command(UUID.randomUUID(), "leave")));
    gone.closed(CloseStatus.POLICY_VIOLATION);
    verify(watched, times(2)).read(any());
    verify(watched, times(2)).reader(any(), any());
  }

  RoomService watched() {
    return mock(RoomService.class, AdditionalAnswers.delegatesTo(rooms));
  }

  StreamProperties config() {
    return web.getBean(StreamProperties.class);
  }

  void later(Duration ahead) {
    when(clock.millis()).thenAnswer(_ -> System.currentTimeMillis() + ahead.toMillis());
  }

  static final RoomService.Look TELEGRAM = new RoomService.Look("telegram", null);

  Admission chatMeeting() {
    return rooms.createByIdentity(
        new Create(UUID.randomUUID(), "Встреча беседы", "Организатор", false),
        TELEGRAM,
        new Entrant(Secrets.hash("identity:" + UUID.randomUUID()), null));
  }

  Admission enter(Admission chat, String identity) {
    return rooms.enterByIdentity(
        chat.roomId(),
        new Rejoin(UUID.randomUUID(), "Участник беседы"),
        true,
        TELEGRAM,
        new Entrant(identity, null));
  }

  /** Сокеты в стороне от рассылки: о чужих переменах во встрече им никто не скажет. */
  RoomSocket apart(RoomService rooms) {
    return new RoomSocket(
        rooms,
        limits,
        web.getBean(Validator.class),
        web.getBean(StringRedisTemplate.class),
        config(),
        web.getBean(CommandDispatcher.class),
        web.getBean(ClientAddress.class),
        web.getBean(InsightFacts.class));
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
    var erased = watched();
    // Встречу стёрли между входом и рассылкой.
    doAnswer(
            _ -> {
              jdbc.sql("DELETE FROM rooms").update();
              return rooms.pass(who.roomId());
            })
        .when(erased)
        .pass(who.roomId());
    socket = apart(erased);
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
    var page = client(enter(chatMeeting(), Secrets.hash("identity:" + UUID.randomUUID())));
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
