package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.attachment.AttachmentService;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.events.BoardSocket;
import dev.mikki.stream.events.RoomSocket;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.Stream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.event.ApplicationEvents;
import org.springframework.test.context.event.RecordApplicationEvents;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;

/**
 * Пока у содержимого нет запечатанных видов, в шифрованной встрече ядро не принимает его открытым
 * (Р-176): ни сообщения, ни превью показа, ни файла, ни доски — по HTTP и по сокету одинаково, и
 * следа отказ не оставляет. В открытой встрече всё как было.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:modecontent;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.e2ee=optin",
      "stream.e2ee-chat=on"
    })
@ActiveProfiles("local")
@RecordApplicationEvents
class RoomModeContentTest {
  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaService media;
  @Autowired AttachmentService files;
  @Autowired StreamProperties config;
  @Autowired RoomSocket roomSocket;
  @Autowired BoardSocket boardSocket;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @Autowired ApplicationEvents published;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());
  static final AtomicInteger sessions = new AtomicInteger();
  MockMvc mvc;

  static final byte[] PNG = {(byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 1, 2, 3};

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(any())).thenReturn(true);
    mvc = MockMvcBuilders.webAppContextSetup(web).build();
  }

  /**
   * Встреча режима: 0 — открытая, 1 — шифрованная без чата (её создаёт прежняя страница), 2 — с
   * ним.
   */
  Admission meeting(int mode) {
    var host =
        rooms.create(
            new Create(
                UUID.randomUUID(), "Планёрка", "Анна", false, null, null, null, null, mode > 0),
            Entrant.UNKNOWN.able(mode == 2 ? E2eeMeetings.WITH_CHAT : Set.of(ClientCaps.E2EE1)));
    assertThat(rooms.read(host.roomId()).mode()).isEqualTo(mode);
    return host;
  }

  /** Браузер за сокетом ядра: что ему пришло и чем сокет закрыли. */
  static final class Client {
    final WebSocketSession session = mock(WebSocketSession.class);
    final List<JsonNode> received = new CopyOnWriteArrayList<>();
    final AtomicReference<CloseStatus> closed = new AtomicReference<>();
    final WebSocketHandler socket;

    Client(WebSocketHandler socket, Admission who) throws Exception {
      this.socket = socket;
      when(session.getId()).thenReturn("m" + sessions.incrementAndGet());
      when(session.isOpen()).thenAnswer(_ -> closed.get() == null);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.21", 4000));
      doAnswer(
              call -> {
                received.add(Json.tree(((TextMessage) call.getArgument(0)).getPayload()));
                return null;
              })
          .when(session)
          .sendMessage(any());
      doAnswer(
              call -> {
                if (closed.compareAndSet(null, call.getArgument(0)))
                  socket.afterConnectionClosed(session, call.getArgument(0));
                return null;
              })
          .when(session)
          .close(any(CloseStatus.class));
      socket.afterConnectionEstablished(session);
      send(Map.of("type", "auth", "roomId", who.roomId(), "credential", who.credential()));
    }

    void send(Object message) throws Exception {
      socket.handleMessage(session, new TextMessage(Json.write(message)));
    }

    JsonNode await(String type) {
      long until = System.currentTimeMillis() + 5000;
      while (System.currentTimeMillis() < until) {
        for (var message : received) if (message.path("type").asText().equals(type)) return message;
        Thread.onSpinWait();
      }
      throw new AssertionError("Не пришло " + type + ": " + received);
    }

    CloseStatus awaitClosed() {
      long until = System.currentTimeMillis() + 5000;
      while (closed.get() == null && System.currentTimeMillis() < until) Thread.onSpinWait();
      return closed.get();
    }
  }

  long count(String table) {
    return jdbc.sql("SELECT COUNT(*) FROM " + table).query(Long.class).single();
  }

  /** Всё, где содержимое могло бы осесть, — и сама запись встречи. */
  Map<String, Object> trace(Admission who) {
    var trace = new LinkedHashMap<String, Object>();
    trace.put(
        "запись",
        jdbc.sql("SELECT state FROM rooms WHERE id=?")
            .param(who.roomId())
            .query(String.class)
            .single());
    for (var table :
        List.of(
            "messages",
            "attachments",
            "room_events",
            "room_boards",
            "room_board_files",
            "command_receipts")) trace.put(table, count(table));
    trace.put("превью", published.stream(ScreenPreview.class).count());
    return trace;
  }

  /**
   * Команды с содержимым — тем, что люди говорят и показывают друг другу. В шифрованной встрече они
   * отвергаются, пока у содержимого нет запечатанного вида; каждая отсюда уходит в такую встречу на
   * деле ({@link #anEncryptedMeetingRefusesOpenContent}). Остальные типы — в {@link #ALLOWED}.
   */
  static List<Command> carriers() {
    return List.of(
        new Command(UUID.randomUUID(), "message.send", "Никому не показывай", null, 0),
        new Command(
            UUID.randomUUID(),
            "screen.preview",
            null,
            null,
            0,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            "AAAA"),
        new Command(UUID.randomUUID(), "board.open", null, null, 0));
  }

  ResultActions overHttp(Admission who, Command command) throws Exception {
    return mvc.perform(
        post("/api/v1/rooms/{id}/commands", who.roomId())
            .header("Authorization", "Bearer " + who.credential())
            .contentType(MediaType.APPLICATION_JSON)
            .content(Json.write(command)));
  }

  static void refused(ResultActions answer) throws Exception {
    answer.andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("E2EE_CONTENT"));
  }

  /** Каждая команда с содержимым — в каждом режиме. */
  static List<Arguments> sealedCarriers() {
    return carriers().stream()
        .flatMap(command -> Stream.of(1, 2).map(mode -> Arguments.of(mode, command)))
        .toList();
  }

  @ParameterizedTest
  @MethodSource("sealedCarriers")
  void anEncryptedMeetingRefusesOpenContent(int mode, Command command) throws Exception {
    var host = meeting(mode);
    media.screen(host.roomId(), host.credential(), UUID.randomUUID(), true);
    var browser = new Client(roomSocket, host);
    var before = trace(host);

    refused(overHttp(host, command));
    assertThat(trace(host)).isEqualTo(before);

    browser.send(Map.of("type", "command", "command", Json.tree(Json.write(command))));
    assertThat(browser.await("error").path("code").asText()).isEqualTo("E2EE_CONTENT");
    // Отказ одному действию — не конец связи со встречей.
    assertThat(browser.closed.get()).isNull();
    assertThat(trace(host)).isEqualTo(before);
  }

  /**
   * Конверт чата берёт только встреча с чатом; во встрече без него читать его некому, и след от
   * него не остаётся (Р-202).
   */
  @Test
  void onlyAMeetingWithChatTakesAnEnvelope() throws Exception {
    var envelope = E2eeMeetings.message("e1:PRIMETNOE", null);
    var silent = meeting(1);
    var before = trace(silent);
    refused(overHttp(silent, envelope));
    assertThat(trace(silent)).isEqualTo(before);

    overHttp(meeting(2), envelope).andExpect(status().isOk());
    assertThat(jdbc.sql("SELECT content FROM messages").query(String.class).list())
        .containsExactly("e1:PRIMETNOE");
  }

  @ParameterizedTest
  @MethodSource("carriers")
  void anOpenMeetingTakesItAsBefore(Command command) throws Exception {
    var host = meeting(0);
    media.screen(host.roomId(), host.credential(), UUID.randomUUID(), true);
    var before = trace(host);
    overHttp(host, command).andExpect(status().isOk());
    var after = trace(host);
    switch (command.type()) {
      case "message.send" ->
          assertThat(after.get("messages")).isEqualTo((long) before.get("messages") + 1);
      case "screen.preview" ->
          assertThat(after.get("превью")).isEqualTo((long) before.get("превью") + 1);
      default -> assertThat(rooms.read(host.roomId()).board).isNotNull();
    }
  }

  // Все типы команд ----------------------------------------------------------------------------

  /** Команды, которые в шифрованной встрече работают, — и почему серверу можно их видеть. */
  static final Map<String, String> ALLOWED = new LinkedHashMap<>();

  static void allowed(String why, String... types) {
    for (var type : types)
      assertThat(ALLOWED.put(type, why)).as("тип назван дважды: %s", type).isNull();
  }

  static {
    allowed(
        "кто во встрече и по какой ссылке входят, решает сервер; слов в команде нет",
        "leave",
        "close",
        "invite.create",
        "invite.revoke",
        "participant.remove",
        "participant.approve",
        "presence.confirm",
        "microphone.mute");
    allowed(
        "состояние связи и устройства: поколение, номер или слово из готового набора",
        "media.lost",
        "media.restored",
        "media.stall",
        "media.decode",
        "camera.hold",
        "self.deafen");
    allowed(
        "только номер показа: сама картинка экрана идёт дорожкой",
        "screen.started",
        "view.open",
        "view.playing",
        "view.close");
    allowed(
        "картинка участника, как и имя, серверу видна; подлинность проверяет клиент",
        "profile.avatar");
    allowed(
        "кинозал: поток тянет сервер, площадку, ссылку и позицию он знает",
        "watch.open",
        "watch.play",
        "watch.pause",
        "watch.seek",
        "watch.close");
    allowed(
        "покер: сервер сдаёт, судит и считает фишки",
        "poker.open",
        "poker.close",
        "poker.sit",
        "poker.stand",
        "poker.deal",
        "poker.next",
        "poker.act",
        "poker.settings",
        "poker.rebuy",
        "poker.reveal");
    allowed(
        "дурак: сервер сдаёт и судит; реакция — слово из готового набора",
        "durak.open",
        "durak.close",
        "durak.sit",
        "durak.stand",
        "durak.deal",
        "durak.act",
        "durak.settings",
        "durak.react");
    allowed(
        "шахматы: сервер проверяет ходы и ведёт часы",
        "chess.open",
        "chess.close",
        "chess.sit",
        "chess.stand",
        "chess.start",
        "chess.settings",
        "chess.move",
        "chess.act");
    allowed(
        "Gartic: слова и рисунки раунда раздаёт и судит сервер",
        "gartic.open",
        "gartic.close",
        "gartic.join",
        "gartic.leave",
        "gartic.settings",
        "gartic.start",
        "gartic.choose",
        "gartic.draw",
        "gartic.canvas",
        "gartic.guess",
        "gartic.submit",
        "gartic.reveal");
    allowed(
        "доску в такой встрече не открыть: закрывать, настраивать и стирать нечего",
        "board.close",
        "board.settings",
        "board.clear");
    allowed(
        "сообщения шифрования: содержимого сервер не разбирает, а пересылаемого и не хранит",
        "e2ee.post");
  }

  /**
   * У содержимого нет растяжки, как у дверей: команда, забывшая {@code requirePlain}, молча приняла
   * бы открытое. Поэтому про каждый тип команды здесь сказано, что с ним в шифрованной встрече.
   */
  @Test
  void everyCommandTypeIsDecidedForAnEncryptedMeeting() {
    var refused = carriers().stream().map(Command::type).toList();
    for (var type : Contracts.commandTypes())
      assertThat(refused.contains(type) || ALLOWED.containsKey(type))
          .as(
              "Что делать с командой «%s» в шифрованной встрече, не решено. Несёт содержимое — текст,"
                  + " картинку, файл, рисунок людей — открытым: в её обработчик requirePlain(room), а"
                  + " сюда — в carriers(). Серверу можно это видеть: в ALLOWED — с причиной",
              type)
          .isTrue();
    assertThat(refused).doesNotHaveDuplicates().doesNotContainAnyElementsOf(ALLOWED.keySet());
    // Убранный тип уходит и отсюда: иначе его имя, вернувшись, было бы уже «решено».
    assertThat(Contracts.commandTypes()).containsAll(refused).containsAll(ALLOWED.keySet());
  }

  // Файлы --------------------------------------------------------------------------------------

  ResultActions reserve(Admission who) throws Exception {
    return mvc.perform(
        post("/api/v1/rooms/{id}/attachments", who.roomId())
            .header("Authorization", "Bearer " + who.credential())
            .contentType(MediaType.APPLICATION_JSON)
            .content(
                Json.write(
                    Map.of("commandId", UUID.randomUUID(), "name", "договор.pdf", "size", 4))));
  }

  ResultActions uploadAuth(Admission who, String file) throws Exception {
    return mvc.perform(
        get("/internal/upload-auth")
            .header("X-Original-Uri", "/uploads/" + file)
            .header("X-Original-Method", "PATCH")
            .header("Authorization", "Bearer " + who.credential())
            .header("X-Service-Secret", InternalKeys.service(config.internalSecret())));
  }

  ResultActions hook(String type, Admission who, String file) throws Exception {
    return mvc.perform(
        post("/internal/tus")
            .header("X-Service-Secret", InternalKeys.service(config.internalSecret()))
            .contentType(MediaType.APPLICATION_JSON)
            .content(
                Json.write(
                    Map.of(
                        "Type",
                        type,
                        "Event",
                        Map.of(
                            "Upload",
                            Map.of("ID", file, "Size", 4, "MetaData", Map.of("attachmentId", file)),
                            "HTTPRequest",
                            Map.of(
                                "Header",
                                Map.of(
                                    "Authorization", List.of("Bearer " + who.credential()))))))));
  }

  /** Строка вложения мимо резерва — как если бы её оставил кто-то другой. */
  String planted(Admission who, boolean begun) {
    var id = UUID.randomUUID().toString();
    jdbc.sql(
            "INSERT INTO attachments(id,room_id,owner_id,name,size_bytes,created_at,upload_id)"
                + " VALUES(?,?,?,?,?,?,?)")
        .params(
            id, who.roomId(), who.participantId(), "договор.pdf", 4, now.get(), begun ? id : null)
        .update();
    return id;
  }

  /** Файлы здесь не включены ({@code stream.e2ee-files}); включённые — в {@link E2eeFilesTest}. */
  @ParameterizedTest
  @ValueSource(ints = {1, 2})
  void anEncryptedMeetingTakesNoFiles(int mode) throws Exception {
    var host = meeting(mode);
    var before = trace(host);
    refused(reserve(host));
    assertThat(trace(host)).isEqualTo(before);
  }

  /** Во встрече без чата сказать о файле нечем: не берут и того, что прошло мимо резерва. */
  @Test
  void aMeetingWithoutChatTakesNothingPastTheReservation() throws Exception {
    var host = meeting(1);
    var before = trace(host);
    var fresh = planted(host, false);
    var answer =
        Json.tree(
            hook("pre-create", host, fresh)
                .andExpect(status().isOk())
                .andReturn()
                .getResponse()
                .getContentAsString(StandardCharsets.UTF_8));
    assertThat(answer.path("RejectUpload").asBoolean()).isTrue();
    assertThat(answer.path("HTTPResponse").path("StatusCode").asInt()).isEqualTo(409);
    assertThat(files.get(fresh).uploadId()).isNull();

    var begun = planted(host, true);
    refused(uploadAuth(host, begun));
    refused(hook("post-finish", host, begun));
    assertThat(files.get(begun).completedAt()).isNull();
    assertThat(count("room_events")).isEqualTo(before.get("room_events"));
  }

  @Test
  void anOpenMeetingTakesFilesAsBefore() throws Exception {
    var host = meeting(0);
    reserve(host).andExpect(status().isOk());
    assertThat(count("attachments")).isEqualTo(1);
    var fresh = planted(host, false);
    hook("pre-create", host, fresh).andExpect(jsonPath("$.ChangeFileInfo.ID").value(fresh));
    uploadAuth(host, fresh).andExpect(status().isOk());
  }

  // Доска --------------------------------------------------------------------------------------

  /** Доска на сцене мимо команды: командой в шифрованной встрече её не открыть. */
  void boardOnStage(Admission who) {
    var room = repository.get(who.roomId(), false);
    room.board = new RoomState.Board();
    room.board.openedBy = who.participantId();
    room.board.openedAt = now.get();
    room.board.drawers = RoomState.Board.ALL;
    repository.save(room, now.get());
  }

  ResultActions picture(Admission who) throws Exception {
    return mvc.perform(
        put("/api/v1/rooms/{id}/board/files/{file}", who.roomId(), "pic1")
            .header("Authorization", "Bearer " + who.credential())
            .contentType("image/png")
            .content(PNG));
  }

  @ParameterizedTest
  @ValueSource(ints = {1, 2})
  void anEncryptedMeetingHasNoOpenBoard(int mode) throws Exception {
    var host = meeting(mode);
    refused(picture(host));
    // Доски на сцене нет — сокет всё равно закрыт отказом (4003), а не «доска закрыта» (4001).
    assertThat(new Client(boardSocket, host).awaitClosed())
        .isNotNull()
        .extracting(CloseStatus::getCode)
        .isEqualTo(4003);

    boardOnStage(host);
    var before = trace(host);
    refused(picture(host));
    // Не висит до срока входа и не пускает: с этим кодом закрытия браузер не переподключается.
    var browser = new Client(boardSocket, host);
    assertThat(browser.awaitClosed()).isNotNull().extracting(CloseStatus::getCode).isEqualTo(4003);
    assertThat(browser.received).noneMatch(m -> m.path("type").asText().equals("hello"));
    assertThat(trace(host)).isEqualTo(before);
  }

  @Test
  void anOpenMeetingDrawsAsBefore() throws Exception {
    var host = meeting(0);
    boardOnStage(host);
    picture(host).andExpect(status().isNoContent());
    var browser = new Client(boardSocket, host);
    assertThat(browser.await("hello").path("canDraw").asBoolean()).isTrue();
    assertThat(browser.closed.get()).isNull();
  }

  /** Чужому доска шифрованной встречи отвечает как любая другая: режима он не узнаёт. */
  @Test
  void aStrangerAtTheBoardDoesNotLearnTheMode() throws Exception {
    var host = meeting(2);
    var forged =
        new Admission(
            host.roomId(), host.participantId(), host.participantId() + ".x", null, 0, null);
    var stranger = new Client(boardSocket, forged);
    assertThat(stranger.awaitClosed()).extracting(CloseStatus::getCode).isEqualTo(4003);
    assertThat(stranger.received).noneMatch(m -> m.path("code").asText().equals("E2EE_CONTENT"));
    mvc.perform(
            put("/api/v1/rooms/{id}/board/files/{file}", host.roomId(), "pic1")
                .header("Authorization", "Bearer " + forged.credential())
                .contentType("image/png")
                .content(PNG))
        .andExpect(status().isForbidden());
    reserve(forged).andExpect(status().isForbidden());
  }

  // Что остаётся -------------------------------------------------------------------------------

  /**
   * Игры, кино, показ экрана, картинка участника и чтение — как в открытой встрече: ходы и ссылку
   * кино ядро знает и так, картинку клиент сверяет с подписанной, а читать в шифрованной встрече
   * нечего.
   */
  @Test
  void theRestOfTheMeetingWorksAsBefore() {
    var host = meeting(2);
    command(host, new Command(UUID.randomUUID(), "poker.open", null, null, 0));
    command(host, new Command(UUID.randomUUID(), "poker.close", null, null, 0));
    command(host, new Command(UUID.randomUUID(), "gartic.open", null, null, 0));
    var game = rooms.read(host.roomId()).gartic.gameId;
    command(
        host,
        new Command(UUID.randomUUID(), "gartic.close", null, null, 0, null, null, game, null));
    command(
        host,
        new Command(
            UUID.randomUUID(), "watch.open", null, null, 0, "youtube", "video", "abc", null));
    command(host, new Command(UUID.randomUUID(), "watch.close", null, null, 0));
    command(
        host,
        new Command(
            UUID.randomUUID(), "profile.avatar", "data:image/png;base64,iVBORw0KGgo=", null, 0));
    media.screen(host.roomId(), host.credential(), UUID.randomUUID(), true);
    assertThat(rooms.addMusicService(host.roomId(), UUID.randomUUID()).roomId())
        .isEqualTo(host.roomId());
    assertThat(files.list(host.roomId(), host.credential())).isEmpty();
    assertThat(rooms.snapshot(host.roomId(), host.credential()).messages()).isEmpty();
    assertThat(rooms.games(host.roomId(), host.credential())).isNotNull();
  }

  void command(Admission who, Command command) {
    now.incrementAndGet();
    rooms.command(who.roomId(), who.credential(), command);
  }
}
