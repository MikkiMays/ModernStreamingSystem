package dev.mikki.stream.events;

import static java.time.Duration.ofSeconds;
import static org.assertj.core.api.Assertions.*;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.net.InetSocketAddress;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.stream.LongStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Участник, у которого встала сеть, никому не мешает: ни своей встрече, ни секундному проходу по
 * всем сокетам. Он либо догоняет — по порядку и без дыр, — либо закрывается. «Вставший» сокет здесь
 * подставной: его отправка, а за ней и закрытие стоят на защёлке, как стоят в Tomcat, пока буфер
 * отправки не освободится.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:stall;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.socket.backlog-bytes=8192",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off"
    })
@ActiveProfiles("local")
class RoomSocketStallTest {
  static final int BACKLOG = 8192;

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired JdbcClient jdbc;
  @Autowired MeterRegistry registry;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  static final AtomicInteger sessions = new AtomicInteger();
  final List<Client> opened = new ArrayList<>();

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

  /** Сокет участника: что ему пришло, когда — и стоит ли у него сеть. */
  final class Client {
    final WebSocketSession session = mock(WebSocketSession.class);
    final List<JsonNode> received = new CopyOnWriteArrayList<>();

    /** Событие с этим номером дошло. */
    final Map<Long, CountDownLatch> events = new ConcurrentHashMap<>();

    /** Отправка вошла в стоящую сеть. */
    final CountDownLatch entered = new CountDownLatch(1);

    private volatile CountDownLatch stall;

    Client(String roomId, String credential, boolean stalled) throws Exception {
      when(session.getId()).thenReturn("t" + sessions.incrementAndGet());
      when(session.isOpen()).thenReturn(true);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.12", 4000));
      doAnswer(
              call -> {
                var gate = stall;
                if (gate != null) {
                  entered.countDown();
                  gate.await();
                }
                arrived(Json.tree(((TextMessage) call.getArgument(0)).getPayload()));
                return null;
              })
          .when(session)
          .sendMessage(any());
      doAnswer(
              _ -> {
                var gate = stall;
                if (gate != null) gate.await();
                return null;
              })
          .when(session)
          .close(any());
      if (stalled) stall();
      opened.add(this);
      socket.afterConnectionEstablished(session);
      say(
          Map.of(
              "type", "auth", "roomId", roomId, "credential", credential, "after", (Object) (-1)));
    }

    Client(Admission who) throws Exception {
      this(who.roomId(), who.credential(), false);
    }

    void arrived(JsonNode message) {
      received.add(message);
      if (message.path("type").asText().equals("event"))
        latch(message.path("event").path("sequence").asLong()).countDown();
    }

    CountDownLatch latch(long sequence) {
      return events.computeIfAbsent(sequence, _ -> new CountDownLatch(1));
    }

    /** Пакет от браузера. Поток входящих сообщений сети не ждёт никогда. */
    void say(Map<String, ?> packet) {
      assertTimeoutPreemptively(
          ofSeconds(5),
          () -> socket.handleMessage(session, new TextMessage(Json.write(packet))),
          "поток входящих сообщений ждёт сети");
    }

    /** Дальше сеть этого сокета стоит. */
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

    List<Long> sequences() {
      return received.stream()
          .filter(m -> m.path("type").asText().equals("event"))
          .map(m -> m.path("event").path("sequence").asLong())
          .toList();
    }

    List<String> frames() {
      return received.stream()
          .filter(m -> m.path("type").asText().equals("preview"))
          .map(m -> m.path("image").asText())
          .toList();
    }
  }

  Admission create() {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
  }

  Admission join(Admission host, String name) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], name));
  }

  /** Сообщение чата мимо сокетов; номер его события. */
  long say(Admission by, String text) {
    return rooms
        .command(
            by.roomId(),
            by.credential(),
            new Command(UUID.randomUUID(), "message.send", text, null, 0))
        .sequence();
  }

  static void until(BooleanSupplier done, long timeoutMs, String what) {
    long until = System.currentTimeMillis() + timeoutMs;
    while (!done.getAsBoolean()) {
      if (System.currentTimeMillis() > until) throw new AssertionError("Не дождались: " + what);
      Thread.onSpinWait();
    }
  }

  /** Сколько сокетов закрыто за отставание — по причине. */
  static double lost(MeterRegistry registry, String reason) {
    var counter = registry.find("cord.room.sockets.closed").tag("reason", reason).functionCounter();
    return counter == null ? 0 : counter.count();
  }

  /** Сколько досылок пропущено: очередь сокета выше порога. */
  double skipped() {
    var counter = registry.find("cord.room.flushes.skipped").functionCounter();
    return counter == null ? 0 : counter.count();
  }

  /** Рассылок нет ни в очереди, ни в работе, и всё принятое сокетами ушло в сеть. */
  void settled() {
    until(socket::quiet, 20_000, "рассылка кончилась");
  }

  /** Рассылок не осталось, хотя чья-то сеть ещё стоит: поздний проход ничего уже не пропустит. */
  static void spread(RoomSocket socket) {
    var deliveries = (AtomicInteger) ReflectionTestUtils.getField(socket, "deliveries");
    until(() -> deliveries.get() == 0, 5000, "рассылка кончилась");
  }

  /** Встреча на шестерых: первый — тот, у кого встанет сеть, остальные здоровы. */
  final class Meeting {
    final Admission host = create();
    final Client stalled = new Client(join(host, "Вставший"));
    final List<Client> healthy = new ArrayList<>();

    Meeting() throws Exception {
      healthy.add(new Client(host));
      for (int i = 0; i < 4; i++) healthy.add(new Client(join(host, "Гость " + i)));
      settled();
    }

    /** Сеть первого встала, и отправка ему уже стоит. */
    void stall() throws Exception {
      stalled.stall();
      say(host, "После этого он ничего не прочтёт");
      stalled.awaitStalled();
    }
  }

  /** Секундный проход идёт по сокетам всех встреч: вставший сокет одной не держит его. */
  @Test
  void stalledSocketDoesNotHoldCatchUp() throws Exception {
    var meeting = new Meeting();
    meeting.stall();
    assertTimeoutPreemptively(ofSeconds(1), socket::catchUp);
    assertTimeoutPreemptively(ofSeconds(1), socket::sweep);
  }

  @Test
  void stalledSocketDoesNotDelayOthers() throws Exception {
    var meeting = new Meeting();
    meeting.stall();
    var said = new ArrayList<Long>();
    for (int i = 0; i < 20; i++) {
      long sequence = say(meeting.host, "Сообщение " + i);
      said.add(sequence);
      long until = System.currentTimeMillis() + 1000;
      for (var one : meeting.healthy)
        assertThat(
                one.latch(sequence)
                    .await(Math.max(0, until - System.currentTimeMillis()), TimeUnit.MILLISECONDS))
            .as("сообщение %d дошло до здорового за секунду", i)
            .isTrue();
    }
    for (var one : meeting.healthy) {
      assertThat(one.sequences()).endsWith(said.toArray(Long[]::new));
      assertThat(one.sequences()).isSorted().doesNotHaveDuplicates();
    }
  }

  /** Отдельный контекст: срок отправки и место в очереди — такие, чтобы дождаться их в тесте. */
  @Nested
  @TestPropertySource(
      properties = {"stream.socket.send-timeout-ms=1000", "stream.socket.outbox-bytes=65536"})
  class PatienceEnds {
    @Test
    void stalledSocketIsDroppedAndFreed() throws Exception {
      var meeting = new Meeting();
      var held = socket.connection(meeting.stalled.session.getId());
      int open = socket.open();
      double slow = lost(registry, "slow"), overflow = lost(registry, "overflow");
      meeting.stall();
      long since = System.currentTimeMillis();
      say(meeting.host, "Ждёт в очереди");
      until(
          () -> {
            assertTimeoutPreemptively(ofSeconds(1), socket::catchUp);
            return socket.open() < open;
          },
          3000,
          "вставший сокет закрыт");
      assertThat(System.currentTimeMillis() - since).as("но не раньше срока").isGreaterThan(900);
      assertThat(socket.open()).isEqualTo(open - 1);
      assertThat(socket.connection(meeting.stalled.session.getId())).isNull();
      assertThat(held.outbox.closed()).isTrue();
      assertThat(held.outbox.pending()).as("память отдана, хотя отправка ещё стоит").isZero();
      verify(meeting.stalled.session, timeout(5000)).close(new CloseStatus(4009, "SLOW"));
      assertThat(lost(registry, "slow")).as("закрытый сосчитан").isEqualTo(slow + 1);
      // Остальные продолжают, как ни в чём не бывало.
      long sequence = say(meeting.host, "Дальше без него");
      for (var one : meeting.healthy)
        assertThat(one.latch(sequence).await(1, TimeUnit.SECONDS)).isTrue();
      // Ушедший сам — не отставший.
      socket.afterConnectionClosed(meeting.healthy.getLast().session, CloseStatus.GOING_AWAY);
      assertThat(lost(registry, "slow")).isEqualTo(slow + 1);
      assertThat(lost(registry, "overflow")).isEqualTo(overflow);
    }

    /** Место в очереди кончилось раньше срока: сокет закрыт и забыт сразу, не дожидаясь сети. */
    @Test
    void overflowedSocketIsDroppedAndCounted() throws Exception {
      var meeting = new Meeting();
      var held = socket.connection(meeting.stalled.session.getId());
      double slow = lost(registry, "slow"), overflow = lost(registry, "overflow");
      meeting.stall();
      assertThat(held.outbox.reliable("x".repeat(40_000))).isTrue();
      assertThat(held.outbox.reliable("x".repeat(40_000))).isFalse();
      assertThat(held.outbox.pending()).isZero();
      long sequence = say(meeting.host, "Дальше без него");
      for (var one : meeting.healthy)
        assertThat(one.latch(sequence).await(1, TimeUnit.SECONDS)).isTrue();
      until(() -> socket.connection(meeting.stalled.session.getId()) == null, 1000, "сокет забыт");
      verify(meeting.stalled.session, timeout(5000)).close(new CloseStatus(4009, "SLOW"));
      assertThat(lost(registry, "overflow")).as("закрытый сосчитан").isEqualTo(overflow + 1);
      assertThat(lost(registry, "slow")).isEqualTo(slow);
    }
  }

  static boolean refusal(TextMessage message, String code) {
    var packet = Json.tree(message.getPayload());
    return packet.path("type").asText().equals("error")
        && packet.path("code").asText().equals(code);
  }

  /**
   * Отказ — пакетом {@code error}, и только потом закрытие: по коду страница говорит «доступ
   * закрыт», а без него переподключалась бы по кругу. Сеть здесь медленная: закрытие, обогнавшее
   * отправку, было бы видно.
   */
  void refusedThenClosed(Client client, String code) throws Exception {
    client.awaitStalled();
    verify(client.session, after(200).never()).close(any());
    client.release();
    verify(client.session, timeout(5000)).close(CloseStatus.POLICY_VIOLATION);
    var order = inOrder(client.session);
    order.verify(client.session).sendMessage(argThat(m -> refusal((TextMessage) m, code)));
    order.verify(client.session).close(CloseStatus.POLICY_VIOLATION);
    assertThat(client.received.getLast().path("code").asText()).isEqualTo(code);
  }

  @Test
  void refusalReachesClientBeforeClose() throws Exception {
    var host = create();
    var stranger = new Client(host.roomId(), create().credential(), true);
    refusedThenClosed(stranger, "FORBIDDEN");
    assertThat(stranger.received).hasSize(1);

    // Вышедшего: тому, кто во встрече, отказ одной команде сокета не стоит (Р-201).
    var left = join(host, "Гость");
    var guest = new Client(left);
    rooms.command(
        left.roomId(), left.credential(), new Command(UUID.randomUUID(), "leave", null, null, 0));
    settled();
    guest.stall();
    guest.say(
        Map.of(
            "type", "command", "command", Map.of("commandId", UUID.randomUUID(), "type", "close")));
    refusedThenClosed(guest, "FORBIDDEN");
  }

  /** Кадры превью не копятся: вставший зритель получит тот, что уже уходил, и последний. */
  @Test
  void previewIsCoalescedForSlowSocket() throws Exception {
    var meeting = new Meeting();
    var showing = join(meeting.host, "Показывающий");
    settled();
    meeting.stalled.stall();
    assertTimeoutPreemptively(
        ofSeconds(5),
        () -> {
          for (int i = 1; i <= 10; i++) {
            socket.sendPreview(
                new ScreenPreview(meeting.host.roomId(), showing.participantId(), "кадр " + i));
            meeting.stalled.awaitStalled();
          }
        });
    for (var one : meeting.healthy)
      until(() -> one.frames().contains("кадр 10"), 5000, "последний кадр у здорового");
    meeting.stalled.release();
    settled();
    assertThat(meeting.stalled.frames()).hasSizeLessThanOrEqualTo(2).endsWith("кадр 10");
    for (var one : meeting.healthy) assertThat(one.frames()).isNotEmpty().endsWith("кадр 10");
  }

  /**
   * Сокет, который не выбирает очередь, нового не получает: ждёт не больше порога и одной досылки.
   * Ожил — догоняет по журналу событий, по порядку, без дыр и повторов.
   */
  @Test
  void backlogStopsNewFlushes() throws Exception {
    var meeting = new Meeting();
    var held = socket.connection(meeting.stalled.session.getId());
    long from = meeting.stalled.sequences().isEmpty() ? 0 : meeting.stalled.sequences().getLast();
    long first = rooms.read(meeting.host.roomId()).sequence + 1;
    assertThat(from).isLessThan(first);
    double skipped = skipped();
    meeting.stall();
    var text = "ю".repeat(1000);
    long last = 0;
    long most = 0;
    for (int i = 0; i < 40; i++) {
      last = say(meeting.host, i + text);
      for (var one : meeting.healthy)
        assertThat(one.latch(last).await(2, TimeUnit.SECONDS)).isTrue();
      most = Math.max(most, held.outbox.pending());
    }
    // Одна досылка несёт одно-два события: каждое сообщение дождалось здоровых.
    assertThat(most).isGreaterThan(BACKLOG / 2).isLessThan(BACKLOG + 5000);
    assertThat(held.sequence()).as("номер отстал").isLessThan(last);
    assertThat(skipped()).as("пропуски сосчитаны").isGreaterThan(skipped);
    assertThat(meeting.stalled.sequences()).allMatch(sequence -> sequence < first);

    meeting.stalled.release();
    long end = last;
    until(
        () -> {
          socket.catchUp();
          return meeting.stalled.sequences().contains(end);
        },
        10_000,
        "оживший догнал");
    settled();
    assertThat(meeting.stalled.sequences().stream().filter(s -> s >= first).toList())
        .isEqualTo(LongStream.rangeClosed(first, last).boxed().toList());
    assertThat(held.sequence()).isEqualTo(last);
  }

  /**
   * Встреча кончилась, пока очередь сокета стояла выше порога. Номер завершённой встречи ядро уже
   * забыло, но что сокет пропустили, помнит: ожив, он узнаёт о конце первым же секундным проходом,
   * а не редким.
   */
  @Test
  void theEndReachesTheOneWhoWasSkippedAtOnce() throws Exception {
    var meeting = new Meeting();
    var held = socket.connection(meeting.stalled.session.getId());
    meeting.stall();
    var text = "ю".repeat(3000);
    for (int i = 0; held.outbox.pending() <= BACKLOG; i++) {
      long sequence = say(meeting.host, i + text);
      for (var one : meeting.healthy)
        assertThat(one.latch(sequence).await(2, TimeUnit.SECONDS)).isTrue();
    }
    spread(socket);
    double skipped = skipped();
    rooms.command(
        meeting.host.roomId(),
        meeting.host.credential(),
        new Command(UUID.randomUUID(), "close", null, null, 0));
    long end = rooms.read(meeting.host.roomId()).sequence;
    until(() -> skipped() > skipped, 2000, "досылка пропущена");
    spread(socket);
    assertThat(rooms.latest(meeting.host.roomId())).as("номер забыт").isNegative();

    meeting.stalled.release();
    settled();
    assertThat(held.sequence()).isLessThan(end);
    socket.catchUp();
    settled();
    assertThat(held.sequence()).isEqualTo(end);
    assertThat(meeting.stalled.sequences()).endsWith(end).isSorted().doesNotHaveDuplicates();
  }

  /**
   * Секундный проход ради сокета с невыбранной очередью в базу не ходит. Доказательство то же, что
   * у простаивающих: комнаты в базе уже нет — прочитавший её проход закрыл бы сокет.
   */
  @Test
  void fullQueueCostsNoReads() throws Exception {
    var meeting = new Meeting();
    var id = meeting.stalled.session.getId();
    var held = socket.connection(id);
    meeting.stall();
    var text = "ю".repeat(3000);
    for (int i = 0; i < 6; i++) {
      long sequence = say(meeting.host, i + text);
      for (var one : meeting.healthy)
        assertThat(one.latch(sequence).await(2, TimeUnit.SECONDS)).isTrue();
    }
    until(() -> held.outbox.pending() > BACKLOG, 2000, "очередь выше порога");
    until(() -> rooms.latest(meeting.host.roomId()) > held.sequence(), 2000, "сокет отстал");
    jdbc.sql("DELETE FROM rooms WHERE id=?").param(meeting.host.roomId()).update();
    for (int i = 0; i < 3; i++) socket.catchUp();
    assertThat(socket.connection(id)).as("сокет на месте").isSameAs(held);
  }
}
