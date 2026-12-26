package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.E2eeMeetings;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.board.Outbox;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.net.InetSocketAddress;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Сокет встречи доставляет сообщения шифрования: каждому адресату — общее тело и только его пакет,
 * от одного отправителя — в порядке отправки. Кто не читает, никому не мешает; кто ещё входит,
 * пакета не получает.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2ee-socket;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.socket.backlog-bytes=8192",
      "stream.abuse.human-check=off",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off",
      "stream.e2ee=optin"
    })
@ActiveProfiles("local")
@ExtendWith(OutputCaptureExtension.class)
class RoomSocketE2eeTest {
  static final int BACKLOG = 8192;

  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired RoomSocket socket;
  @Autowired RequestGuard guard;
  @Autowired StreamProperties config;
  @Autowired JdbcClient jdbc;
  @Autowired MeterRegistry registry;
  @Autowired WebApplicationContext web;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  static final AtomicInteger sessions = new AtomicInteger();
  final List<Client> opened = new CopyOnWriteArrayList<>();

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> System.currentTimeMillis());
  }

  @AfterEach
  void closeSockets() {
    for (var client : opened) client.release();
    for (var client : opened) socket.afterConnectionClosed(client.session, CloseStatus.NORMAL);
  }

  /** Сокет участника: что ему пришло — и стоит ли у него сеть. */
  final class Client {
    final WebSocketSession session = mock(WebSocketSession.class);
    final List<String> texts = new CopyOnWriteArrayList<>();
    final CountDownLatch entered = new CountDownLatch(1);
    private volatile CountDownLatch stall;

    /** Сокет открыт; входит — отдельно ({@link #enter}). */
    Client() throws Exception {
      when(session.getId()).thenReturn("e" + sessions.incrementAndGet());
      when(session.isOpen()).thenReturn(true);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.31", 4000));
      doAnswer(
              call -> {
                var gate = stall;
                if (gate != null) {
                  entered.countDown();
                  gate.await();
                }
                texts.add(((TextMessage) call.getArgument(0)).getPayload());
                return null;
              })
          .when(session)
          .sendMessage(any());
      opened.add(this);
      socket.afterConnectionEstablished(session);
    }

    Client(Admission who) throws Exception {
      this(who.roomId(), who.credential());
    }

    Client(String roomId, String credential) throws Exception {
      this();
      enter(roomId, credential);
      until(() -> !of("snapshot").isEmpty(), 5000, "первый снимок");
    }

    void enter(String roomId, String credential) throws Exception {
      say(Map.of("type", "auth", "roomId", roomId, "credential", credential, "after", -1));
    }

    void say(Map<String, ?> packet) throws Exception {
      socket.handleMessage(session, new TextMessage(Json.write(packet)));
    }

    void send(Command command) throws Exception {
      say(Map.of("type", "command", "command", command));
    }

    RoomSocket.Connection connection() {
      return socket.connection(session.getId());
    }

    List<JsonNode> received() {
      return texts.stream().map(Json::tree).toList();
    }

    List<JsonNode> of(String type) {
      return received().stream().filter(m -> m.path("type").asText().equals(type)).toList();
    }

    /** Пакеты шифрования, которые пришли. */
    List<JsonNode> posts() {
      return of("e2ee");
    }

    List<String> data() {
      return posts().stream().map(m -> m.path("data").asText()).toList();
    }

    void stall() {
      stall = new CountDownLatch(1);
    }

    void release() {
      var gate = stall;
      stall = null;
      if (gate != null) gate.countDown();
    }

    void awaitStalled() throws InterruptedException {
      assertThat(entered.await(5, TimeUnit.SECONDS)).as("отправка вошла в сеть").isTrue();
    }
  }

  static void until(BooleanSupplier done, long timeoutMs, String what) {
    RoomSocketStallTest.until(done, timeoutMs, what);
  }

  void settled() {
    until(socket::quiet, 20_000, "рассылка кончилась");
  }

  /** Встреча на четверых, все внутри и с сокетами. */
  final class Meeting {
    final Admission anna = E2eeMeetings.create(rooms, false);
    final Admission boris = E2eeMeetings.join(rooms, anna, "Борис");
    final Admission vera = E2eeMeetings.join(rooms, anna, "Вера");
    final Admission gleb = E2eeMeetings.join(rooms, anna, "Глеб");
    final Client a = new Client(anna), b = new Client(boris);
    final Client v = new Client(vera), g = new Client(gleb);

    Meeting() throws Exception {
      settled();
    }

    /** Сеть Бориса встала, и отправка ему уже стоит. */
    void stallBoris() throws Exception {
      b.stall();
      relay(anna, "need", "QQQQ", List.of(boris.participantId()));
      b.awaitStalled();
    }
  }

  Ack relay(Admission by, String kind, String data, List<String> to) {
    return relay(by, E2eeMeetings.post(kind, data, null, null, to));
  }

  Ack relay(Admission by, Command command) {
    return rooms.command(by.roomId(), by.credential(), command);
  }

  /** Сколько насчитал счётчик с таким видом; нет его — ноль. */
  double counted(String name, String kind) {
    return registry.find(name).tag("kind", kind).functionCounters().stream()
            .mapToDouble(one -> one.count())
            .sum()
        + registry.find(name).tag("kind", kind).counters().stream()
            .mapToDouble(one -> one.count())
            .sum();
  }

  double skipped() {
    return registry.get("cord.room.flushes.skipped").functionCounter().count();
  }

  double lost() {
    var counter = registry.find("cord.e2ee.packets.lost").functionCounter();
    return counter == null ? 0 : counter.count();
  }

  @Test
  void everyoneGetsTheKeyAndOnlyTheirOwnBox() throws Exception {
    var meeting = new Meeting();
    double posts = counted("cord.e2ee.posts", "key");
    double packets = counted("cord.e2ee.packets", "key");
    int before = meeting.a.texts.size();
    var boxes =
        Map.of(
            meeting.boris.participantId(), "BOXOFBORIS", meeting.vera.participantId(), "BOXOFVERA");
    meeting.a.send(E2eeMeetings.post("key", "KEYDATA", boxes, null, null));
    settled();

    var toBoris = meeting.b.posts();
    assertThat(toBoris).hasSize(1);
    assertThat(toBoris.getFirst())
        .isEqualTo(
            Json.tree(
                Json.write(
                    Map.of(
                        "type",
                        "e2ee",
                        "kind",
                        "key",
                        "from",
                        meeting.anna.participantId(),
                        "data",
                        "KEYDATA",
                        "box",
                        "BOXOFBORIS"))));
    assertThat(meeting.b.texts).noneMatch(text -> text.contains("BOXOFVERA"));
    assertThat(meeting.v.posts().getFirst().path("box").asText()).isEqualTo("BOXOFVERA");
    assertThat(meeting.v.texts).noneMatch(text -> text.contains("BOXOFBORIS"));
    assertThat(meeting.g.data()).containsExactly("KEYDATA");
    assertThat(meeting.g.posts().getFirst().has("box")).isFalse();
    assertThat(meeting.g.texts).noneMatch(text -> text.contains("BOXOF"));
    // Отправителю — только ответ на команду.
    assertThat(meeting.a.received().subList(before, meeting.a.texts.size()))
        .extracting(message -> message.path("type").asText())
        .containsExactly("ack");

    assertThat(counted("cord.e2ee.posts", "key")).isEqualTo(posts + 1);
    assertThat(counted("cord.e2ee.packets", "key")).isEqualTo(packets + 3);
  }

  @Test
  void onlyTheNamedRowHearsARequest() throws Exception {
    var meeting = new Meeting();
    var vera = List.of(meeting.vera.participantId());
    for (var kind : List.of("need", "ask", "hist"))
      meeting.a.send(E2eeMeetings.post(kind, "AAAA", null, null, vera));
    settled();
    assertThat(meeting.v.posts())
        .extracting(post -> post.path("kind").asText())
        .containsExactly("need", "ask", "hist");
    for (var other : List.of(meeting.a, meeting.b, meeting.g)) assertThat(other.posts()).isEmpty();
  }

  @Test
  void theOneAtTheDoorHearsNothing() throws Exception {
    var anna = E2eeMeetings.create(rooms, true);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var vera = E2eeMeetings.join(rooms, anna, "Вера");
    rooms.command(
        anna.roomId(),
        anna.credential(),
        new Command(UUID.randomUUID(), "participant.approve", null, vera.participantId(), 0));
    var door = new Client(boris);
    var inside = new Client(vera);
    settled();
    relay(
        anna,
        E2eeMeetings.post("key", "AAAA", Map.of(boris.participantId(), "BOXOFBORIS"), null, null));
    relay(anna, "beat", "BBBB", null);
    relay(anna, "need", "CCCC", List.of(boris.participantId()));
    settled();
    assertThat(inside.data()).containsExactlyInAnyOrder("AAAA", "BBBB");
    assertThat(door.posts()).isEmpty();
    assertThat(door.texts).noneMatch(text -> text.contains("BOXOFBORIS"));
  }

  /** Вторая вкладка того же участника — такой же получатель. */
  @Test
  void everySocketOfARowGetsThePacket() throws Exception {
    var meeting = new Meeting();
    var second = new Client(meeting.boris);
    settled();
    relay(
        meeting.anna,
        E2eeMeetings.post(
            "key", "AAAA", Map.of(meeting.boris.participantId(), "BOXOFBORIS"), true, null));
    settled();
    for (var one : List.of(meeting.b, second)) {
      assertThat(one.data()).containsExactly("AAAA");
      assertThat(one.posts().getFirst().path("box").asText()).isEqualTo("BOXOFBORIS");
    }
    assertThat(meeting.v.posts()).isEmpty();
  }

  @Test
  void messagesOfOneSenderKeepTheirOrder() throws Exception {
    var meeting = new Meeting();
    var sent = IntStream.range(0, 50).mapToObj("N%03d"::formatted).toList();
    for (var data : sent) meeting.a.send(E2eeMeetings.post("key", data));
    settled();
    for (var one : List.of(meeting.b, meeting.v, meeting.g))
      assertThat(one.data()).containsExactlyElementsOf(sent);
  }

  @Test
  void aStalledRecipientDelaysNobodyAndCatchesUpInOrder() throws Exception {
    var meeting = new Meeting();
    meeting.stallBoris();
    var held = meeting.b.connection();
    var sent = IntStream.range(0, 20).mapToObj("N%03d"::formatted).toList();
    for (var data : sent) {
      long began = System.nanoTime();
      long waiting = held.outbox.pending();
      meeting.a.send(E2eeMeetings.post("key", data));
      // Порядок держит поток команды: к её ответу сообщение уже в очереди каждого.
      assertThat(held.outbox.pending()).isGreaterThan(waiting);
      until(
          () -> meeting.v.data().contains(data) && meeting.g.data().contains(data),
          1000,
          "остальные получили " + data);
      assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - began)).isLessThan(1000);
    }
    until(() -> meeting.a.of("ack").size() == 20, 1000, "ответы отправителю");
    assertThat(meeting.b.posts()).isEmpty();
    meeting.b.release();
    settled();
    assertThat(meeting.b.data().subList(1, 21)).containsExactlyElementsOf(sent);
  }

  /** Отметка «я здесь» не копится: вставший получит ту, что уже уходила, и последнюю. */
  @Test
  void beatsOfAStalledRecipientAreCoalesced() throws Exception {
    var meeting = new Meeting();
    meeting.b.stall();
    for (int i = 1; i <= 10; i++) {
      relay(meeting.anna, "beat", "B%03d".formatted(i), null);
      meeting.b.awaitStalled();
    }
    // Отметки другого отправителя — отдельно: он тоже здесь.
    relay(meeting.vera, "beat", "VERA", null);
    meeting.b.release();
    settled();
    var annas =
        meeting.b.posts().stream()
            .filter(post -> post.path("from").asText().equals(meeting.anna.participantId()))
            .map(post -> post.path("data").asText())
            .toList();
    assertThat(annas).hasSizeLessThanOrEqualTo(2).endsWith("B010");
    assertThat(meeting.b.data()).contains("VERA");
    assertThat(meeting.v.data()).endsWith("B010");
  }

  /** По HTTP — то же сообщение и та же доставка; фильтр запросов здесь настоящий. */
  @Test
  void theSameMessageOverHttpIsDeliveredTheSame() throws Exception {
    var meeting = new Meeting();
    var boxes = Map.of(meeting.boris.participantId(), "BOXOFBORIS");
    http(meeting.anna, E2eeMeetings.post("key", "AAAA", boxes, null, null));
    settled();
    assertThat(meeting.b.posts().getFirst().path("box").asText()).isEqualTo("BOXOFBORIS");
    assertThat(meeting.v.data()).containsExactly("AAAA");
    assertThat(meeting.a.posts()).isEmpty();
  }

  void http(Admission by, Command command) throws Exception {
    MockMvcBuilders.webAppContextSetup(web)
        .addFilters(guard)
        .build()
        .perform(
            post("/api/v1/rooms/" + by.roomId() + "/commands")
                .header("Authorization", "Bearer " + by.credential())
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(command)))
        .andExpect(status().isOk());
  }

  /** Ключ на пределе договора: наибольшее тело и пакеты шестидесяти четырём. */
  @Test
  void aKeyOfTheLargestSizeReachesSixtyFourRows() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var room = repository.get(anna.roomId(), false);
    var member = Json.write(room.members.get(anna.participantId()));
    var clients = new LinkedHashMap<String, Client>();
    var ids = IntStream.range(0, 64).mapToObj(_ -> UUID.randomUUID().toString()).toList();
    for (var id : ids) {
      var row = Json.read(member, RoomState.Member.class);
      row.id = id;
      row.owner = false;
      row.secretHash = Secrets.hash("secret-" + id);
      room.members.put(id, row);
    }
    repository.save(room, System.currentTimeMillis());
    for (var id : ids) clients.put(id, new Client(anna.roomId(), id + ".secret-" + id));
    settled();
    var boxes = new HashMap<String, String>();
    for (var id : ids) boxes.put(id, id + "B".repeat(342 - id.length()));
    var command = E2eeMeetings.post("key", "D".repeat(E2eePost.KEY.maxChars), boxes, null, null);
    assertThat(Json.write(command).length()).isBetween(27_000, 29_000);
    http(anna, command);
    settled();
    clients.forEach(
        (id, client) -> {
          assertThat(client.posts()).hasSize(1);
          assertThat(client.posts().getFirst().path("box").asText()).isEqualTo(boxes.get(id));
          assertThat(client.data().getFirst()).hasSize(E2eePost.KEY.maxChars);
        });
  }

  /**
   * Сокет, которому ещё не ушёл первый снимок, пакета не получает — как не получил бы сокет,
   * открытый мгновением позже; недостающее клиент просит сам.
   */
  @Test
  void anEnteringSocketGetsNothingBeforeItsSnapshot() throws Exception {
    var meeting = new Meeting();
    var late = E2eeMeetings.join(rooms, meeting.anna, "Поздний");
    settled();
    var client = new Client();
    var reading = new CountDownLatch(1);
    var go = new CountDownLatch(1);
    var entering =
        new Thread(
            () -> {
              try {
                client.enter(late.roomId(), late.credential());
              } catch (Exception e) {
                throw new IllegalStateException(e);
              }
            });
    // Вход уже принят, а комната для первого снимка ещё читается.
    when(clock.millis())
        .thenAnswer(
            _ -> {
              var connection = client.connection();
              if (Thread.currentThread() == entering
                  && connection != null
                  && connection.participantId != null) {
                reading.countDown();
                go.await(10, TimeUnit.SECONDS);
              }
              return System.currentTimeMillis();
            });
    entering.start();
    assertThat(reading.await(5, TimeUnit.SECONDS)).as("чтение комнаты началось").isTrue();
    until(() -> client.of("authenticated").size() == 1, 5000, "вход принят");
    relay(meeting.anna, "need", "EARLY", List.of(late.participantId()));
    relay(meeting.anna, "beat", "EARLY", null);
    until(() -> meeting.b.data().contains("EARLY"), 1000, "остальные получили");
    go.countDown();
    entering.join(5000);
    settled();
    assertThat(client.of("snapshot")).isNotEmpty();
    assertThat(client.posts()).isEmpty();
    relay(meeting.anna, "need", "LATER", List.of(late.participantId()));
    settled();
    assertThat(client.data()).containsExactly("LATER");
  }

  /** Вход и пересылка одновременно, тысячу раз: пакет ни разу не встал раньше первого снимка. */
  @Test
  void aPacketNeverOvertakesTheFirstSnapshot() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    int delivered = 0;
    try (var threads = Executors.newFixedThreadPool(2)) {
      for (int guest = 0; guest < 20; guest++) {
        var boris = E2eeMeetings.join(rooms, anna, "Гость " + guest);
        var to = List.of(boris.participantId());
        for (int turn = 0; turn < 50; turn++) {
          var client = new Client();
          var start = new CyclicBarrier(2);
          var entering =
              threads.submit(
                  () -> {
                    start.await();
                    client.enter(boris.roomId(), boris.credential());
                    return null;
                  });
          var relaying =
              threads.submit(
                  () -> {
                    start.await();
                    while (!entering.isDone()) relay(anna, "need", "AAAA", to);
                    return null;
                  });
          entering.get(10, TimeUnit.SECONDS);
          relaying.get(10, TimeUnit.SECONDS);
          settled();
          var types = client.received().stream().map(m -> m.path("type").asText()).toList();
          assertThat(types.subList(0, 2)).containsExactly("authenticated", "snapshot");
          if (types.contains("e2ee")) delivered++;
          socket.afterConnectionClosed(client.session, CloseStatus.NORMAL);
          opened.remove(client);
        }
      }
    }
    // Гонка настоящая: часть пакетов пришлась на самый конец входа.
    assertThat(delivered).isPositive();
  }

  /**
   * История шифрованной встречи на потолке — самый тяжёлый её снимок — помещается в очередь сокета
   * и доходит до входящего.
   */
  @Test
  void aSnapshotWithAFullHistoryReachesTheOneWhoEnters() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    long bytes = config.chat().roomHistoryBytes();
    int fits = (int) (bytes / 32_771);
    for (int i = 0; i < fits + 3; i++) {
      var head = "e1:%05d".formatted(i);
      relay(anna, E2eeMeetings.message(head + "A".repeat(32_771 - head.length()), null));
    }
    var client = new Client(boris);
    settled();
    var messages = client.of("snapshot").getFirst().path("snapshot").path("messages");
    assertThat(messages).hasSize(fits);
    assertThat(messages.get(fits - 1).path("text").asText())
        .startsWith("e1:%05dA".formatted(fits + 2));
    assertThat((long) client.texts.get(1).length())
        .isGreaterThan(bytes - 32_771)
        .isLessThan(config.socket().outboxBytes() / 2);
    assertThat(client.connection().outbox.closed()).isFalse();
  }

  /**
   * Порог досылки пересылку не задерживает: события сокет догонит по журналу встречи, а сообщение
   * шифрования нигде не хранится — отложить его некуда.
   */
  @Test
  void aSocketAboveTheBacklogStillGetsEncryptionMessages() throws Exception {
    var meeting = new Meeting();
    meeting.stallBoris();
    var held = meeting.b.connection();
    assertThat(held.outbox.reliable("{\"type\":\"x\",\"x\":\"" + "x".repeat(BACKLOG) + "\"}"))
        .isTrue();
    long sequence = held.sequence();
    long pending = held.outbox.pending();
    double skipped = skipped();
    rooms.command(
        meeting.vera.roomId(),
        meeting.vera.credential(),
        E2eeMeetings.post("card", E2eeMeetings.card(meeting.vera.participantId(), "карточка")));
    until(() -> !meeting.g.of("event").isEmpty(), 2000, "остальным событие дошло");
    until(() -> skipped() > skipped, 2000, "досылка пропущена");
    assertThat(held.sequence()).as("событие отложено").isEqualTo(sequence);
    assertThat(held.outbox.pending()).isEqualTo(pending);
    relay(meeting.anna, "key", "AAAA", null);
    assertThat(held.outbox.pending()).as("сообщение шифрования — нет").isGreaterThan(pending);
    meeting.b.release();
    settled();
    assertThat(meeting.b.data()).contains("AAAA");
  }

  /** Очередь не вместила пакета: этот сокет закрыт и сосчитан, остальные и отправитель — в деле. */
  @Test
  void anOverflowedRecipientIsClosedAndCounted() throws Exception {
    var meeting = new Meeting();
    meeting.stallBoris();
    var held = meeting.b.connection();
    long limit = config.socket().outboxBytes();
    assertThat(held.outbox.reliable("x".repeat((int) limit - 10))).isTrue();
    double lost = lost();
    double overflowed = RoomSocketStallTest.lost(registry, "overflow");
    int acks = meeting.a.of("ack").size();
    meeting.a.send(E2eeMeetings.post("key", "AAAA"));
    until(() -> meeting.a.of("ack").size() == acks + 1, 1000, "ответ отправителю");
    until(
        () -> meeting.v.data().contains("AAAA") && meeting.g.data().contains("AAAA"),
        1000,
        "остальные получили");
    assertThat(held.outbox.closed()).isTrue();
    assertThat(lost()).isEqualTo(lost + 1);
    assertThat(RoomSocketStallTest.lost(registry, "overflow")).isEqualTo(overflowed + 1);
    // Закрытый сокет забыт; второй раз его не считают.
    relay(meeting.anna, "key", "BBBB", null);
    assertThat(lost()).isEqualTo(lost + 1);
    verify(meeting.b.session, timeout(5000)).close(RoomSocket.SLOW);
  }

  /** Сбой одного соединения не срывает ни команды, ни доставки остальным — и не болтает. */
  @Test
  void aBrokenConnectionStopsNobody(CapturedOutput output) throws Exception {
    var meeting = new Meeting();
    var held = meeting.b.connection();
    var healthy = held.outbox;
    var broken =
        mock(
            Outbox.class,
            _ -> {
              throw new IllegalStateException("не положено: SECRETDATA SECRETBOX");
            });
    ReflectionTestUtils.setField(held, "outbox", broken);
    try {
      int acks = meeting.a.of("ack").size();
      var boxes = Map.of(meeting.boris.participantId(), "SECRETBOX");
      meeting.a.send(E2eeMeetings.post("key", "SECRETDATA", boxes, null, null));
      meeting.a.send(E2eeMeetings.post("beat", "SECRETDATA"));
      until(() -> meeting.a.of("ack").size() == acks + 2, 1000, "ответы отправителю");
      until(
          () -> meeting.v.posts().size() == 2 && meeting.g.posts().size() == 2,
          1000,
          "остальные получили");
    } finally {
      ReflectionTestUtils.setField(held, "outbox", healthy);
    }
    assertThat(output.getAll())
        .contains("IllegalStateException", "key", "beat")
        .doesNotContain("SECRET");
  }

  /** Числа — по видам и только по ним: ни встречи, ни строки в метках нет. */
  @Test
  void everyKindIsCountedWithoutNamingAnyone() throws Exception {
    var meeting = new Meeting();
    var card = E2eeMeetings.card(meeting.anna.participantId(), "карточка");
    var to = List.of(meeting.boris.participantId());
    var before = new HashMap<String, Double>();
    for (var kind : E2eePost.values()) before.put(kind.word, counted("cord.e2ee.posts", kind.word));
    meeting.a.send(E2eeMeetings.post("card", card));
    meeting.a.send(E2eeMeetings.post("profile", "AAAA"));
    meeting.a.send(E2eeMeetings.post("key", "AAAA"));
    for (var kind : List.of("need", "ask", "hist"))
      meeting.a.send(E2eeMeetings.post(kind, "AAAA", null, null, to));
    meeting.a.send(E2eeMeetings.post("beat", "AAAA"));
    // Отказ — не принятое сообщение.
    meeting.a.send(E2eeMeetings.post("need", "AAAA"));
    settled();
    for (var kind : E2eePost.values())
      assertThat(counted("cord.e2ee.posts", kind.word))
          .as(kind.word)
          .isEqualTo(before.get(kind.word) + 1);
    assertThat(registry.getMeters())
        .filteredOn(meter -> meter.getId().getName().startsWith("cord.e2ee."))
        .isNotEmpty()
        .allSatisfy(
            meter ->
                assertThat(meter.getId().getTags())
                    .allSatisfy(tag -> assertThat(tag.getKey()).isEqualTo("kind")));
  }
}
