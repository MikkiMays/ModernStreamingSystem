package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.E2eeMeetings;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.net.InetSocketAddress;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

/**
 * Пересылаемое одних участников не задерживает получателю ни событий встречи, ни пересылаемого
 * других.
 *
 * <p>Сеть подставная и идёт по шагам: шаг отпускает одно сообщение, и следующее входит на его
 * место. Между шагами получатель стоит, а остальные делают что хотят. Поэтому здесь считают
 * сообщения, а не время: ни часов, ни ожиданий на глаз в опыте нет.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:relay-lane;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.socket.send-timeout-ms=3600000",
      "stream.max-participants=12",
      "stream.socket.relay-bytes=" + RoomSocketRelayLaneTest.LANE,
      "stream.abuse.human-check=off",
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off",
      "stream.abuse.per-member.chat-messages=off",
      "stream.abuse.per-ip.chat-messages=off",
      "stream.e2ee=optin",
      "stream.e2ee-chat=on"
    })
@ActiveProfiles("local")
@Timeout(60)
class RoomSocketRelayLaneTest {
  /** Полоса теснее, чем в жизни: в опытах она должна переполняться. */
  static final int LANE = 300_000;

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired MeterRegistry registry;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  static final AtomicInteger sessions = new AtomicInteger();
  final List<Client> opened = new ArrayList<>();
  int happened;

  /** Часы встречи стоят: ничего здесь не кончается само. */
  @BeforeEach
  void stopTheClock() {
    when(clock.millis()).thenReturn(1_800_000_000_000L);
  }

  @AfterEach
  void closeSockets() {
    for (var client : opened) client.release();
    for (var client : opened) socket.afterConnectionClosed(client.session, CloseStatus.NORMAL);
  }

  /** Сокет участника и его сеть. */
  final class Client {
    final WebSocketSession session = mock(WebSocketSession.class);
    private final Assembly assembly = new Assembly();

    /** Что вошло в сеть и ещё не разобрано тестом. */
    private final BlockingQueue<String> entering = new LinkedBlockingQueue<>();

    /** Сколько сообщений сеть отпустит. */
    private final Semaphore steps = new Semaphore(0);

    /** Всё, что вошло в сеть, — по порядку; последнее ещё в ней. */
    final List<JsonNode> log = new ArrayList<>();

    /** Участник вошёл: в сети у него первый снимок. */
    Client(Admission who) throws Exception {
      when(session.getId()).thenReturn("l" + sessions.incrementAndGet());
      when(session.isOpen()).thenReturn(true);
      when(session.getHandshakeHeaders()).thenReturn(new HttpHeaders());
      when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("198.51.100.41", 4000));
      doAnswer(
              call -> {
                var text = assembly.add(call.getArgument(0));
                if (text == null) return null;
                entering.put(text);
                steps.acquire();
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
                      -1))));
      assertThat(next().path("type").asText()).isEqualTo("authenticated");
      assertThat(step().path("type").asText()).isEqualTo("snapshot");
    }

    /** Следующее сообщение, вошедшее в сеть. */
    private JsonNode next() throws InterruptedException {
      var message = Json.tree(entering.take());
      log.add(message);
      return message;
    }

    /** Шаг: сообщение, которое в сети, ушло; ответ — то, что вошло следом. */
    JsonNode step() throws InterruptedException {
      steps.release();
      return next();
    }

    /** Сеть больше не стоит: дочитать всё, что ждёт. */
    void finish() {
      release();
      RoomSocketStallTest.until(socket::quiet, 20_000, "очередь разобрана");
      for (String text; (text = entering.poll()) != null; ) log.add(Json.tree(text));
    }

    /** Сеть, которая больше не стоит. */
    void release() {
      steps.release(1_000_000);
    }

    /** Дождаться этого пересылаемого; ответ — номера всех, что вошли до него и с ним. */
    List<String> until(String data) throws InterruptedException {
      while (!data.equals(log.getLast().path("data").asText())) next();
      return posts(0, log.size());
    }

    /** Номера пересылаемых сообщений на этом отрезке. */
    List<String> posts(int from, int to) {
      return log.subList(from, to).stream()
          .filter(RoomSocketRelayLaneTest::relayed)
          .map(message -> head(message.path("data").asText()))
          .toList();
    }

    /** Места в сети, на которых вошли сообщения этого вида. */
    List<Integer> places(String kind) {
      return IntStream.range(0, log.size())
          .filter(i -> log.get(i).path("kind").asText().equals(kind))
          .boxed()
          .toList();
    }

    /** Место в очереди сети того сообщения, которое в ней сейчас. */
    int now() {
      return log.size() - 1;
    }

    boolean open() {
      var connection = socket.connection(session.getId());
      return connection != null && !connection.outbox.closed();
    }
  }

  static boolean relayed(JsonNode message) {
    return message.path("type").asText().equals("e2ee");
  }

  /** Участник, который пересылает одному получателю без остановки. */
  final class Sender {
    final Admission from;
    final List<String> to;
    int sent;

    Sender(Admission from, Admission to) {
      this.from = from;
      this.to = List.of(to.participantId());
    }

    /** Очередная пачка: больше, чем сеть отпустит за шаг. */
    void send() {
      for (int i = 0; i < 2; i++)
        relay(
            from, E2eeMeetings.post("hist", numbered(E2eePost.HIST, 'H', ++sent), null, null, to));
    }
  }

  /** Тело наибольшей длины со своим номером в начале. */
  static String numbered(E2eePost kind, char letter, int number) {
    return RoomSocketE2eeTest.longest(kind, letter + "%06d".formatted(number));
  }

  /** Номер из начала тела — вместо него самого: иначе отказ теста печатал бы мегабайты. */
  static String head(String data) {
    return data.substring(0, 7);
  }

  void relay(Admission by, Command command) {
    assertThat(rooms.command(by.roomId(), by.credential(), command).ok()).isTrue();
  }

  /** Во встрече что-то случилось, и событие уже в очереди каждого сокета; ответ — его номер. */
  long happens(Admission by) {
    long sequence =
        rooms
            .command(
                by.roomId(),
                by.credential(),
                E2eeMeetings.message("e1:%06d".formatted(++happened), null))
            .sequence();
    socket.flushRoom(by.roomId());
    return sequence;
  }

  double lost(String reason) {
    return RoomSocketE2eeTest.lost(registry, reason);
  }

  /** Сколько пакетов положено в очереди сокетов. */
  double taken() {
    return registry.find("cord.e2ee.packets").functionCounters().stream()
        .mapToDouble(one -> one.count())
        .sum();
  }

  double skipped() {
    return registry.get("cord.room.flushes.skipped").functionCounter().count();
  }

  /**
   * События, случившиеся по ходу опыта: где была сеть получателя, когда событие положили. Сколько
   * его обогнало, видно по тому, где оно в неё вошло.
   */
  static final class Events {
    final Map<Long, Integer> put = new LinkedHashMap<>();

    /** Каждое ушло, пропустив вперёд не больше одного пересылаемого — того, что уже было в сети. */
    void allWentAhead(Client client) {
      assertThat(put).isNotEmpty();
      put.forEach(
          (sequence, at) -> {
            int entered =
                IntStream.range(0, client.log.size())
                    .filter(
                        i ->
                            client.log.get(i).path("event").path("sequence").asLong(-1) == sequence)
                    .findFirst()
                    .orElse(-1);
            assertThat(entered).as("событие %d дошло", sequence).isPositive();
            assertThat(client.posts(at, entered))
                .as("пересылаемое, ушедшее раньше события %d", sequence)
                .hasSizeLessThanOrEqualTo(1);
          });
    }
  }

  @Test
  void eventsDoNotWaitForWhatOneSenderRelays() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var vera = E2eeMeetings.join(rooms, anna, "Вера");
    var client = new Client(boris);
    var sender = new Sender(anna, boris);
    var events = new Events();
    double closed = lost("closed"), crowded = lost("crowded"), skipped = skipped();
    for (int turn = 0; turn < 60; turn++) {
      sender.send();
      if (turn % 5 == 4) events.put.put(happens(vera), client.now());
      client.step();
    }
    events.allWentAhead(client);
    assertThat(client.open()).as("сокет открыт").isTrue();
    assertThat(lost("closed")).isEqualTo(closed);
    assertThat(lost("crowded")).as("слали больше, чем уходило").isGreaterThan(crowded);
    assertThat(skipped()).as("досылка событий не откладывалась").isEqualTo(skipped);
    // Остальное место в сети — у пересылаемого, и порядок отправителя цел.
    assertThat(client.posts(0, client.log.size()))
        .hasSize(60 - 12)
        .isSorted()
        .doesNotHaveDuplicates();
  }

  /**
   * Полоса полна, а ключ доходит: место ему уступает тот, от кого ждёт больше всех. Перед ключом
   * каждый из остальных успевает не больше одного сообщения, а вместе — столько знаков, сколько
   * даёт круг: чужие длинные темпа ключам не задают.
   */
  @Test
  void aKeyWaitsOneTurnOfEveryOtherSender() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var vera = E2eeMeetings.join(rooms, anna, "Вера");
    var senders = new ArrayList<Sender>();
    for (int i = 0; i < 8; i++)
      senders.add(new Sender(E2eeMeetings.join(rooms, anna, "Гость " + i), boris));
    var client = new Client(boris);
    var events = new Events();
    double closed = lost("closed"), crowded = lost("crowded"), skipped = skipped();
    // Где была сеть, когда ключ положили; следующий идёт, когда предыдущий дошёл.
    var keys = new ArrayList<Integer>();
    for (int turn = 0; turn < 80; turn++) {
      for (var one : senders) one.send();
      if (turn >= 10 && client.places("key").size() == keys.size()) {
        relay(anna, E2eeMeetings.post("key", numbered(E2eePost.KEY, 'K', keys.size())));
        keys.add(client.now());
      }
      if (turn % 5 == 4) events.put.put(happens(vera), client.now());
      client.step();
    }
    var entered = client.places("key");
    assertThat(entered).as("ключи доходят").hasSizeGreaterThan(10);
    long others = 0;
    for (int key = 0; key < entered.size(); key++) {
      // То, что было в сети, когда ключ положили, не в счёт: оно вошло в неё раньше.
      var ahead = new HashMap<String, Integer>();
      for (var message : client.log.subList(keys.get(key) + 1, entered.get(key)))
        if (relayed(message)) {
          ahead.merge(message.path("from").asText(), 1, Integer::sum);
          others += message.path("data").asText().length();
        }
      assertThat(ahead.values()).as("не больше одного от каждого").allMatch(count -> count == 1);
    }
    assertThat(others)
        .as("знаков за круг — по ходу от каждого, и ещё накопленный кредит")
        .isLessThanOrEqualTo(
            senders.size() * (entered.size() * 4096L + E2eePost.HIST.packetChars()));
    events.allWentAhead(client);
    assertThat(client.open()).as("сокет открыт").isTrue();
    assertThat(lost("closed")).isEqualTo(closed);
    assertThat(lost("crowded")).as("слали больше, чем уходило").isGreaterThan(crowded);
    assertThat(skipped()).as("досылка событий не откладывалась").isEqualTo(skipped);
  }

  /** События, которые не кончаются: пока ключ ждёт, надёжное время от времени его пропускает. */
  @Test
  void aKeyDoesNotWaitForTheEventsToRunDry() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var vera = E2eeMeetings.join(rooms, anna, "Вера");
    var client = new Client(boris);
    var outbox = socket.connection(client.session.getId()).outbox;
    int length = 20_000;
    var keys = new ArrayList<Integer>();
    for (int turn = 0; turn < 40; turn++) {
      // Больше, чем сеть отпустит за шаг.
      for (int i = 0; i < 2; i++) {
        var head = "e1:%06d".formatted(++happened);
        rooms.command(
            vera.roomId(),
            vera.credential(),
            E2eeMeetings.message(head + "A".repeat(length - head.length()), null));
      }
      socket.flushRoom(vera.roomId());
      if (client.places("key").size() == keys.size()) {
        relay(anna, E2eeMeetings.post("key", numbered(E2eePost.KEY, 'K', keys.size())));
        keys.add(client.now());
      }
      client.step();
      assertThat(outbox.pending()).as("надёжное ждёт всё время").isPositive();
    }
    var entered = client.places("key");
    assertThat(entered).as("ключи доходят").hasSizeGreaterThan(5);
    for (int key = 0; key < entered.size(); key++)
      assertThat(entered.get(key) - keys.get(key))
          .as("событий впереди ключа — на один пробег, не больше")
          .isLessThanOrEqualTo(65_536 / length + 2);
    assertThat(client.open()).isTrue();
  }

  /**
   * Потеряно то, что не дошло, и ни сообщением больше или меньше: и пришедшее, которому не нашлось
   * места, и ждавшее, которое место уступило. Сокет открыт, и лишнего в нём не копится.
   */
  @Test
  void everythingThatDoesNotArriveIsCounted() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var senders = new ArrayList<Sender>();
    for (int i = 0; i < 8; i++)
      senders.add(new Sender(E2eeMeetings.join(rooms, anna, "Гость " + i), boris));
    var client = new Client(boris);
    double closed = lost("closed"), crowded = lost("crowded"), taken = taken();
    // Сначала полосу занимают двое, потом приходят остальные — место им уступают те двое.
    for (int i = 0; i < 5; i++) for (var one : senders.subList(0, 2)) one.send();
    assertThat(lost("crowded")).as("не вместилось своё").isGreaterThan(crowded);
    for (int i = 0; i < 5; i++) {
      for (var one : senders) one.send();
      relay(anna, E2eeMeetings.post("key", numbered(E2eePost.KEY, 'K', i)));
      client.step();
    }
    client.finish();
    int sent = 5 + senders.stream().mapToInt(one -> one.sent).sum();
    int arrived = client.posts(0, client.log.size()).size();
    assertThat(client.places("key")).as("ключи дошли все").hasSize(5);
    assertThat(lost("crowded") - crowded).as("потеряно").isEqualTo(sent - arrived);
    assertThat(taken() - taken).as("положено — и то, что потом уступило").isGreaterThan(arrived);
    assertThat(lost("closed")).isEqualTo(closed);
    assertThat(client.open()).isTrue();
  }

  /** Одно длинное вытесняет несколько коротких — и потеряны все они, а не одно. */
  @Test
  void everyDisplacedMessageIsCounted() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var guests = new ArrayList<Admission>();
    for (int i = 0; i < 3; i++) guests.add(E2eeMeetings.join(rooms, anna, "Гость " + i));
    var to = List.of(boris.participantId());
    var client = new Client(boris);
    double crowded = lost("crowded"), taken = taken();
    int fit = LANE / 3 / E2eePost.ASK.packetChars();
    for (int i = 0; i < fit; i++)
      for (var guest : guests)
        relay(guest, E2eeMeetings.post("ask", numbered(E2eePost.ASK, 'A', i), null, null, to));
    assertThat(lost("crowded")).as("полоса полна, но вместилось всё").isEqualTo(crowded);
    relay(anna, E2eeMeetings.post("hist", numbered(E2eePost.HIST, 'H', 0), null, null, to));
    client.finish();
    int gone = fit * guests.size() - client.places("ask").size();
    assertThat(client.places("hist")).as("длинное дошло").hasSize(1);
    assertThat(gone).as("место уступили несколько").isGreaterThan(1);
    assertThat(lost("crowded")).isEqualTo(crowded + gone);
    assertThat(taken()).as("взяты были все").isEqualTo(taken + fit * guests.size() + 1);
  }

  @Test
  void whatOneSocketLosesTheOthersGet() throws Exception {
    var anna = E2eeMeetings.create(rooms, false);
    var boris = E2eeMeetings.join(rooms, anna, "Борис");
    var vera = E2eeMeetings.join(rooms, anna, "Вера");
    var gleb = E2eeMeetings.join(rooms, anna, "Глеб");
    var client = new Client(boris);
    var healthy = List.of(new Client(vera), new Client(gleb));
    for (var one : healthy) one.release();
    double closed = lost("closed"), crowded = lost("crowded");
    var sent = new ArrayList<String>();
    while (lost("crowded") < crowded + 20) {
      assertThat(sent.size()).as("предел у отправителя есть").isLessThan(500);
      sent.add(numbered(E2eePost.KEY, 'K', sent.size()));
      relay(anna, E2eeMeetings.post("key", sent.getLast()));
      for (var one : healthy) one.until(sent.getLast());
    }
    var numbers = sent.stream().map(RoomSocketRelayLaneTest::head).toList();
    for (var one : healthy) assertThat(one.posts(0, one.log.size())).isEqualTo(numbers);
    assertThat(lost("crowded")).as("потерял один сокет").isEqualTo(crowded + 20);
    assertThat(lost("closed")).isEqualTo(closed);
    assertThat(client.open()).isTrue();
    // Что вставшему положено, то дойдёт: потеряны последние двадцать.
    int kept = sent.size() - 20;
    client.release();
    assertThat(client.until(sent.get(kept - 1))).isEqualTo(numbers.subList(0, kept));
  }
}
