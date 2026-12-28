package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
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
import java.util.concurrent.Callable;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Рассылка большой встречи: комната читается один раз на всех, а не на каждого, — и при этом никто
 * не получает чужого, не остаётся со старым и не видит событий не по порядку.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:fanout;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.max-participants=50",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off"
    })
@ActiveProfiles("local")
class RoomFanOutTest {
  static final int PEOPLE = 12;

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired JdbcClient jdbc;
  @Autowired tools.jackson.databind.json.JsonMapper http;
  @MockitoSpyBean RoomRepository repository;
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
    for (var client : opened) socket.afterConnectionClosed(client.session, CloseStatus.NORMAL);
  }

  /** Сокет участника: что ему пришло. */
  final class Client {
    final Admission who;
    final WebSocketSession session = mock(WebSocketSession.class);
    final List<JsonNode> received = new CopyOnWriteArrayList<>();

    Client(Admission who, long after) throws Exception {
      this.who = who;
      when(session.getId()).thenReturn("f" + sessions.incrementAndGet());
      when(session.isOpen()).thenReturn(true);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.11", 4000));
      doAnswer(
              call -> {
                received.add(Json.tree(((TextMessage) call.getArgument(0)).getPayload()));
                return null;
              })
          .when(session)
          .sendMessage(any());
      opened.add(this);
      socket.afterConnectionEstablished(session);
      socket.handleMessage(
          session,
          new TextMessage(
              Json.write(
                  Map.of(
                      "type",
                      "auth",
                      "roomId",
                      who.roomId(),
                      "credential",
                      who.credential(),
                      "after",
                      after))));
    }

    List<Long> events() {
      return received.stream()
          .filter(m -> m.path("type").asText().equals("event"))
          .map(m -> m.path("event").path("sequence").asLong())
          .toList();
    }

    List<JsonNode> snapshots() {
      return received.stream()
          .filter(m -> m.path("type").asText().equals("snapshot"))
          .map(m -> m.path("snapshot"))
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

  void command(Admission by, String type, String text, String target) {
    rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, text, target, 0));
  }

  void settled() {
    long until = System.currentTimeMillis() + 20_000;
    while (!socket.quiet()) {
      if (System.currentTimeMillis() > until) throw new AssertionError("Рассылка не кончилась");
      Thread.onSpinWait();
    }
  }

  <T> List<T> together(List<Callable<T>> work) throws Exception {
    var gate = new CountDownLatch(1);
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      var running =
          work.stream()
              .map(
                  one ->
                      pool.submit(
                          () -> {
                            gate.await();
                            return one.call();
                          }))
              .toList();
      gate.countDown();
      var results = new ArrayList<T>();
      for (var one : running) results.add(one.get(30, TimeUnit.SECONDS));
      return results;
    }
  }

  @Test
  void oneChangeReadsTheRoomOnceForEverySocket() throws Exception {
    var host = create();
    var people = new ArrayList<Client>();
    for (int i = 0; i < PEOPLE; i++) people.add(new Client(join(host, "Гость " + i), -1));
    settled();
    clearInvocations(repository);
    command(host, "message.send", "Привет", null);
    settled();
    // Чтение до замка (пропуск ведущего) и проходы рассылки — но не по чтению на сокет.
    verify(repository, atMost(4)).get(host.roomId(), false);
    for (var one : people)
      assertThat(one.received.getLast().path("event").toString()).contains("Привет");
  }

  @Test
  void simultaneousSnapshotRequestsShareTheRead() throws Exception {
    var host = create();
    var people = new ArrayList<Admission>();
    for (int i = 0; i < PEOPLE; i++) people.add(join(host, "Гость " + i));
    clearInvocations(repository);
    // Первое чтение держится, пока не придут остальные: дальше им хватает одного общего.
    var held = new CountDownLatch(1);
    var first = new AtomicBoolean(true);
    doAnswer(
            call -> {
              var room = call.callRealMethod();
              if (first.getAndSet(false)) held.await(5, TimeUnit.SECONDS);
              return room;
            })
        .when(repository)
        .get(eq(host.roomId()), eq(false));
    var work = new ArrayList<Callable<Snapshot>>();
    for (var one : people) work.add(() -> rooms.snapshot(host.roomId(), one.credential()));
    work.add(
        () -> {
          Thread.sleep(400);
          held.countDown();
          return null;
        });
    var seen = together(work);
    verify(repository, atMost(3)).get(host.roomId(), false);
    for (int i = 0; i < PEOPLE; i++) assertThat(seen.get(i).participants()).hasSize(PEOPLE + 1);
    reset(repository);
  }

  /**
   * Одновременные запросы делят чтение, но не права: ожидающий у двери не видит ни людей, ни
   * переписки, ни стола; каждый за столом — только свои карты; права у каждого свои.
   */
  @Test
  void sharedReadNeverSharesWhatIsPersonal() throws Exception {
    var host = create();
    var guest = join(host, "Гость");
    var watcher = join(host, "Зритель");
    command(host, "message.send", "Тайна переписки", null);
    var room = rooms.read(host.roomId());
    room.approvalRequired = true;
    room.poker = dealt(host.participantId(), guest.participantId());
    repository.save(room, System.currentTimeMillis());
    var waiting = join(host, "За дверью");
    assertThat(rooms.read(host.roomId()).members.get(waiting.participantId()).status)
        .isEqualTo(RoomState.Status.WAITING);

    var viewers = List.of(host, guest, watcher, waiting);
    var alone =
        viewers.stream().map(v -> plain(rooms.snapshot(v.roomId(), v.credential()))).toList();
    for (int round = 0; round < 15; round++) {
      var work = new ArrayList<Callable<JsonNode>>();
      for (int copy = 0; copy < 4; copy++)
        for (var v : viewers) work.add(() -> plain(rooms.snapshot(v.roomId(), v.credential())));
      var seen = together(work);
      for (int i = 0; i < seen.size(); i++) assertThat(seen.get(i)).isEqualTo(alone.get(i % 4));
    }
    var hostCards = alone.get(0).path("poker").path("you").path("cards");
    var guestCards = alone.get(1).path("poker").path("you").path("cards");
    assertThat(hostCards).hasSize(2).isNotEqualTo(guestCards);
    assertThat(guestCards).hasSize(2);
    for (int i = 0; i < 3; i++) {
      var seats = alone.get(i).path("poker").path("seats");
      var me = viewers.get(i).participantId();
      for (var seat : seats)
        if (!seat.path("memberId").asText().equals(me)) assertThat(seat.path("cards")).isEmpty();
    }
    var door = alone.get(3);
    assertThat(door.toString()).doesNotContain("Тайна переписки").doesNotContain("Ведущий");
    assertThat(door.path("participants")).hasSize(1);
    assertThat(door.path("poker").isNull()).isTrue();
    assertThat(alone.get(0).path("you")).isNotEqualTo(alone.get(1).path("you"));

    // И рассылкой: сокету у двери — снимок двери, ни одного события встречи.
    var outside = new Client(waiting, -1);
    var inside = new Client(guest, -1);
    command(host, "message.send", "Ещё тайна", null);
    settled();
    assertThat(outside.events()).isEmpty();
    assertThat(outside.received.toString()).doesNotContain("тайна").doesNotContain("Тайна");
    assertThat(outside.received.toString()).doesNotContain("Ведущий");
    assertThat(inside.received.toString()).contains("Ещё тайна");
  }

  /** Стол, за которым двоим раздали карты. */
  private static dev.mikki.stream.game.Table dealt(String first, String second) {
    long now = System.currentTimeMillis();
    var table = dev.mikki.stream.game.Table.open(first, "friendly", now);
    table.sit(first, "Ведущий", 0, now);
    table.sit(second, "Гость", 1, now);
    table.deal(now);
    return table;
  }

  /** Снимок без часов сервера: одно и то же состояние спрошено в разные миллисекунды. */
  private static JsonNode plain(Snapshot snapshot) {
    var tree = (com.fasterxml.jackson.databind.node.ObjectNode) Json.tree(Json.write(snapshot));
    tree.remove("serverTime");
    return tree;
  }

  /** Сообщение чата — одно событие: второе, «комната изменилась», заставляло всех перечитывать. */
  @Test
  void chatMessageIsOneEvent() throws Exception {
    var host = create();
    var guest = new Client(join(host, "Гость"), -1);
    settled();
    long before = rooms.read(host.roomId()).sequence;
    command(host, "message.send", "Раз", null);
    settled();
    assertThat(rooms.read(host.roomId()).sequence).isEqualTo(before + 1);
    assertThat(guest.received.getLast().path("event").path("type").asText())
        .isEqualTo("message.created");
    // Снимок с тем же номером это сообщение содержит — кто перечитал, не разойдётся.
    var snapshot = rooms.snapshot(host.roomId(), host.credential());
    assertThat(snapshot.sequence()).isEqualTo(before + 1);
    assertThat(snapshot.messages()).extracting(RoomState.Message::text).containsExactly("Раз");
  }

  /**
   * Правки со всех сторон сразу: каждый сокет получает каждое событие ровно один раз и по порядку,
   * и последним — последнее. Склеенный проход ничего не теряет.
   */
  @Test
  void concurrentChangesReachEverySocketInOrderWithoutGaps() throws Exception {
    var host = create();
    var admitted = new ArrayList<Admission>();
    for (int i = 0; i < PEOPLE; i++) admitted.add(join(host, "Гость " + i));
    var clients = new ArrayList<Client>();
    for (var one : admitted) clients.add(new Client(one, -1));
    settled();
    long from = rooms.read(host.roomId()).sequence;
    var work = new ArrayList<Callable<Void>>();
    for (var client : clients)
      work.add(
          () -> {
            for (int i = 0; i < 10; i++) {
              var type = i % 2 == 0 ? "message.send" : "self.deafen";
              var text =
                  i % 2 == 0 ? "от " + client.who.participantId() + " " + i : "" + (i % 4 == 1);
              socket.handleMessage(
                  client.session,
                  new TextMessage(
                      Json.write(
                          Map.of(
                              "type",
                              "command",
                              "command",
                              Map.of(
                                  "commandId", UUID.randomUUID(), "type", type, "text", text)))));
            }
            return null;
          });
    together(work);
    settled();
    long to = rooms.read(host.roomId()).sequence;
    assertThat(to).isGreaterThanOrEqualTo(from + PEOPLE * 10L);
    var expected = java.util.stream.LongStream.rangeClosed(from + 1, to).boxed().toList();
    for (var client : clients)
      assertThat(client.events().stream().filter(s -> s > from).toList()).isEqualTo(expected);
    for (var client : clients)
      assertThat(client.snapshots()).allMatch(s -> s.path("sequence").asLong() <= from);
  }

  /**
   * Убранный участник после своего исключения не получает ничего: сокет закрыт на ближайшем
   * проходе.
   */
  @Test
  void removedParticipantGetsNothingMore() throws Exception {
    var host = create();
    var guest = join(host, "Гость");
    var out = new Client(guest, -1);
    var stays = new Client(join(host, "Остался"), -1);
    settled();
    command(host, "participant.remove", null, guest.participantId());
    command(host, "message.send", "Уже без него", null);
    settled();
    // Закрытие — после всего, что сокету дослали: дальше прийти уже нечему.
    verify(out.session, timeout(5000).atLeastOnce()).close(CloseStatus.NORMAL);
    assertThat(out.received.toString()).doesNotContain("Уже без него");
    assertThat(stays.received.toString()).contains("Уже без него");
    assertThatThrownBy(() -> rooms.snapshot(host.roomId(), guest.credential()))
        .isInstanceOf(dev.mikki.stream.shared.Problem.class);
  }

  /** Снимок, спрошенный после ответа на команду, её содержит — сколько бы чтений ни шло рядом. */
  @Test
  void snapshotAskedAfterTheAckContainsTheChange() throws Exception {
    var host = create();
    var guests = new ArrayList<Admission>();
    for (int i = 0; i < 6; i++) guests.add(join(host, "Гость " + i));
    var work = new ArrayList<Callable<Boolean>>();
    for (var guest : guests)
      work.add(
          () -> {
            for (int i = 0; i < 25; i++) {
              var ack =
                  rooms.command(
                      host.roomId(),
                      guest.credential(),
                      new Command(
                          UUID.randomUUID(), "message.send", guest.participantId() + i, null, 0));
              var snapshot = rooms.snapshot(host.roomId(), guest.credential());
              if (snapshot.sequence() < ack.sequence()) return false;
              var wanted = guest.participantId() + i;
              if (snapshot.messages().stream().noneMatch(m -> m.text().equals(wanted)))
                return false;
            }
            return true;
          });
    assertThat(together(work)).containsOnly(true);
  }

  /** Готовая запись людей и переписки — тот же JSON, что был: и в ответе HTTP, и в сокете. */
  @Test
  void preparedListsAreWrittenExactlyAsBefore() throws Exception {
    var host = create();
    join(host, "Гость \"кавычки\" \u2028 <b>ё</b> 🎄");
    command(host, "message.send", "Строка\nс \\ переносом, \"кавычками\" и 🎄", null);
    var ready = rooms.snapshot(host.roomId(), host.credential());
    var plain =
        new Snapshot(
            ready.id(),
            ready.title(),
            ready.code(),
            ready.createdAt(),
            ready.closedAt(),
            ready.sequence(),
            ready.approvalRequired(),
            ready.integrationsAllowed(),
            new ArrayList<>(ready.participants()),
            new ArrayList<>(ready.messages()),
            ready.serverTime(),
            ready.watch(),
            ready.poker(),
            ready.durak(),
            ready.pokerGamesAt(),
            ready.durakGamesAt(),
            ready.chess(),
            ready.gartic(),
            ready.you(),
            ready.startedAt(),
            ready.endsAt(),
            ready.cinemaTraffic(),
            ready.board(),
            ready.endReason(),
            ready.mediaNode(),
            ready.mediaMoves(),
            ready.titleLocked(),
            ready.e2ee(),
            ready.chat());
    assertThat(Json.write(ready)).isEqualTo(Json.write(plain));
    assertThat(http.readTree(http.writeValueAsBytes(ready)))
        .isEqualTo(http.readTree(http.writeValueAsBytes(plain)));
    assertThat(http.readTree(http.writeValueAsString(ready)))
        .isEqualTo(http.readTree(http.writeValueAsString(plain)));
    assertThat(Json.read(Json.write(ready), Snapshot.class)).isEqualTo(plain);
  }
}
