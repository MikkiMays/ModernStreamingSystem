package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.event.ApplicationEvents;
import org.springframework.test.context.event.RecordApplicationEvents;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Пересылка сообщений шифрования: ядро решает только, кто сейчас во встрече, и отдаёт сообщение
 * сокетам. Содержимое не остаётся нигде — ни в базе, ни в журнале приложения.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2ee-relay;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.e2ee=optin"
    })
@ActiveProfiles("local")
@RecordApplicationEvents
@ExtendWith(OutputCaptureExtension.class)
class E2eeRelayTest {
  /** Приметные строки: их не должно быть нигде, кроме самого события. */
  static final String DATA = "PRIMETNOE-telo-soobshcheniya";

  static final String BOX = "PRIMETNY-paket";

  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired JdbcClient jdbc;
  @Autowired PlatformTransactionManager transactions;
  @Autowired ApplicationEvents published;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
  }

  /**
   * Встреча с допуском: Анна, Борис и Вера внутри, Глеб ждёт у двери, Дина вышла, Егора исключили,
   * Жанна вошла заново с другого устройства, и музыка играет.
   */
  record Scene(
      Admission anna,
      Admission boris,
      Admission vera,
      Admission gleb,
      Admission dina,
      Admission egor,
      Admission zhanna,
      Admission music) {
    String id() {
      return anna.roomId();
    }

    List<String> everyone() {
      return java.util.stream.Stream.of(anna, boris, vera, gleb, dina, egor, zhanna, music)
          .map(Admission::participantId)
          .toList();
    }

    Set<String> inside() {
      return Set.of(boris.participantId(), vera.participantId());
    }

    Map<String, String> boxes() {
      var boxes = new HashMap<String, String>();
      for (var id : everyone()) boxes.put(id, BOX + id);
      return boxes;
    }
  }

  Ack send(Admission by, Command command) {
    return rooms.command(by.roomId(), by.credential(), command);
  }

  void command(Admission by, String type, Admission target) {
    send(
        by,
        new Command(
            UUID.randomUUID(), type, null, target == null ? null : target.participantId(), 0));
  }

  Scene scene() {
    var anna = create(rooms, true);
    var others = new ArrayList<Admission>();
    for (var name : List.of("Борис", "Вера", "Глеб", "Дина", "Егор", "Жанна"))
      others.add(join(rooms, anna, name));
    for (var one : others) if (one != others.get(2)) command(anna, "participant.approve", one);
    command(others.get(3), "leave", null);
    command(anna, "participant.remove", others.get(4));
    var music = rooms.addMusicService(anna.roomId(), UUID.randomUUID());
    var room = repository.get(anna.roomId(), false);
    room.members.get(others.get(5).participantId()).replacedBy = UUID.randomUUID().toString();
    repository.save(room, now.get());
    return new Scene(
        anna,
        others.get(0),
        others.get(1),
        others.get(2),
        others.get(3),
        others.get(4),
        others.get(5),
        music);
  }

  /** Верная команда этого вида; где адресаты называются — все строки встречи сразу. */
  static Command post(E2eePost kind, List<String> to) {
    return switch (kind) {
      case NEED, ASK, HIST -> E2eeMeetings.post(kind.word, DATA, null, null, to);
      default -> E2eeMeetings.post(kind.word, DATA);
    };
  }

  List<E2eeCast> casts() {
    return published.stream(E2eeCast.class).toList();
  }

  E2eeCast only() {
    assertThat(casts()).hasSize(1);
    return casts().getFirst();
  }

  /** Всё, что ядро хранит, — одной записью: сравнивается до и после. */
  Map<String, Object> everythingStored() {
    var all = new TreeMap<String, Object>();
    for (var table :
        jdbc.sql(
                "SELECT table_name FROM information_schema.tables WHERE table_schema=CURRENT_SCHEMA"
                    + " AND table_type='BASE TABLE'")
            .query(String.class)
            .list())
      all.put(table, jdbc.sql("SELECT * FROM \"" + table + "\"").query().listOfRows().toString());
    assertThat(all).containsKeys("rooms", "room_events", "command_receipts", "messages");
    return all;
  }

  void refused(int status, String code, Admission by, Command command) {
    var before = everythingStored();
    assertThatThrownBy(() -> send(by, command))
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.code()).isEqualTo(code);
              assertThat(problem.status()).isEqualTo(status);
              assertThat(problem.toString()).doesNotContain("PRIMETN");
              assertThat(problem.getCause()).isNull();
            });
    assertThat(casts()).isEmpty();
    assertThat(everythingStored()).isEqualTo(before);
  }

  @Test
  void aKeyGoesToEveryoneInsideAndEachBoxIsFromTheListOfRecipients() {
    var scene = scene();
    var ack = send(scene.anna(), E2eeMeetings.post("key", DATA, scene.boxes(), null, null));
    assertThat(ack.ok()).isTrue();
    assertThat(ack.sequence()).isEqualTo(rooms.read(scene.id()).sequence);
    var cast = only();
    assertThat(cast.roomId()).isEqualTo(scene.id());
    assertThat(cast.from()).isEqualTo(scene.anna().participantId());
    assertThat(cast.kind()).isEqualTo("key");
    assertThat(cast.data()).isEqualTo(DATA);
    assertThat(cast.to()).isEqualTo(scene.inside());
    assertThat(cast.boxes())
        .containsOnly(
            Map.entry(scene.boris().participantId(), BOX + scene.boris().participantId()),
            Map.entry(scene.vera().participantId(), BOX + scene.vera().participantId()));
  }

  /** Пакета у строки нет — общее тело она получает всё равно. */
  @Test
  void aKeyWithoutABoxStillReachesThoseInside() {
    var scene = scene();
    send(scene.anna(), E2eeMeetings.post("key", DATA));
    assertThat(only().to()).isEqualTo(scene.inside());
    assertThat(only().boxes()).isEmpty();
  }

  @Test
  void aKeyForSomeGoesOnlyToThoseWithABox() {
    var scene = scene();
    var boxes = new HashMap<>(scene.boxes());
    boxes.remove(scene.boris().participantId());
    send(scene.anna(), E2eeMeetings.post("key", DATA, boxes, true, null));
    assertThat(only().to()).containsExactly(scene.vera().participantId());
    assertThat(only().boxes()).containsOnlyKeys(scene.vera().participantId());
  }

  @Test
  void aBeatGoesToEveryoneInside() {
    var scene = scene();
    send(scene.boris(), post(E2eePost.BEAT, null));
    assertThat(only().kind()).isEqualTo("beat");
    assertThat(only().to())
        .containsExactlyInAnyOrder(scene.anna().participantId(), scene.vera().participantId());
    assertThat(only().boxes()).isEmpty();
  }

  @Test
  void aNeedGoesToTheNamedRowsThatAreInside() {
    var scene = scene();
    send(scene.anna(), post(E2eePost.NEED, scene.everyone()));
    assertThat(only().to()).isEqualTo(scene.inside());
    assertThat(only().boxes()).isEmpty();
  }

  @ParameterizedTest
  @EnumSource(
      value = E2eePost.class,
      names = {"ASK", "HIST"})
  void aPersonalMessageGoesToItsOnlyRow(E2eePost kind) {
    var scene = scene();
    send(scene.anna(), post(kind, List.of(scene.vera().participantId())));
    assertThat(only().kind()).isEqualTo(kind.word);
    assertThat(only().to()).containsExactly(scene.vera().participantId());
  }

  /** Адресат не во встрече — не ошибка отправителя: ответ обычный, пересылать некому. */
  @Test
  void nobodyInsideIsNotAnError() {
    var scene = scene();
    for (var absent :
        List.of(
            scene.anna(),
            scene.gleb(),
            scene.dina(),
            scene.egor(),
            scene.zhanna(),
            scene.music())) {
      var id = absent.participantId();
      assertThat(send(scene.anna(), post(E2eePost.ASK, List.of(id))).ok()).isTrue();
      assertThat(send(scene.anna(), post(E2eePost.NEED, List.of(id))).ok()).isTrue();
      assertThat(
              send(scene.anna(), E2eeMeetings.post("key", DATA, Map.of(id, BOX), true, null)).ok())
          .isTrue();
    }
    assertThat(send(scene.anna(), post(E2eePost.ASK, List.of(UUID.randomUUID().toString()))).ok())
        .isTrue();
    assertThat(casts()).isEmpty();
  }

  @ParameterizedTest
  @EnumSource(
      value = E2eePost.class,
      names = {"KEY", "NEED", "ASK", "HIST", "BEAT"})
  void aRelayedMessageLeavesNothingBehind(E2eePost kind, CapturedOutput output) {
    var scene = scene();
    var before = everythingStored();
    var command =
        kind == E2eePost.KEY
            ? E2eeMeetings.post("key", DATA, scene.boxes(), null, null)
            : post(kind, List.of(scene.boris().participantId()));
    send(scene.anna(), command);
    assertThat(only().data()).isEqualTo(DATA);
    assertThat(everythingStored()).isEqualTo(before);
    assertThat(output.getAll()).doesNotContain("PRIMETN");
  }

  /** Сначала — кто прислал, потом — что: чужому ядро не разбирает его сообщение. */
  @Test
  void aStrangerIsRefusedBeforeHisMessageIsRead() {
    var anna = create(rooms, false);
    var stranger = create(rooms, false);
    for (var malformed :
        List.of(
            E2eeMeetings.post("zzz", DATA),
            E2eeMeetings.post(null, DATA),
            E2eeMeetings.post("ask", DATA),
            E2eeMeetings.post("card", E2eeMeetings.card(anna.participantId(), "чужая")))) {
      refused(400, "INVALID_COMMAND", stranger, malformed);
      assertThatThrownBy(() -> rooms.command(anna.roomId(), stranger.credential(), malformed))
          .isInstanceOfSatisfying(
              Problem.class, problem -> assertThat(problem.status()).isEqualTo(403));
    }
  }

  /** Каждый отказ — без события, без записи и без содержимого в журнале приложения. */
  @Test
  void aRefusedMessageLeavesNothingBehind(CapturedOutput output) {
    var scene = scene();
    var boris = List.of(scene.boris().participantId());
    for (var kind : List.of(E2eePost.KEY, E2eePost.NEED, E2eePost.HIST, E2eePost.BEAT)) {
      var command = post(kind, boris);
      refused(410, "SESSION_ENDED", scene.gleb(), command);
      refused(410, "SESSION_ENDED", scene.dina(), command);
      refused(403, "FORBIDDEN", scene.egor(), command);
      refused(403, "FORBIDDEN", scene.zhanna(), command);
      refused(410, "SESSION_ENDED", scene.music(), command);
      refused(400, "INVALID_COMMAND", scene.anna(), overweight(command, kind.maxChars + 1));
    }
    refused(400, "INVALID_COMMAND", scene.anna(), E2eeMeetings.post("zzz", DATA));
    refused(400, "INVALID_COMMAND", scene.anna(), E2eeMeetings.post(null, DATA));
    refused(400, "INVALID_COMMAND", scene.anna(), E2eeMeetings.post("ask", DATA));

    var open = rooms.create(new Create(UUID.randomUUID(), "Открытая", "Анна", false));
    for (var kind : E2eePost.values())
      refused(400, "INVALID_COMMAND", open, post(kind, List.of(open.participantId())));

    command(scene.anna(), "close", null);
    refused(410, "ROOM_CLOSED", scene.anna(), E2eeMeetings.post("key", DATA));
    assertThat(output.getAll()).doesNotContain("PRIMETN");
  }

  static Command overweight(Command command, int length) {
    var data = DATA + "A".repeat(length - DATA.length());
    return E2eeMeetings.post(command.option(), data, command.boxes(), command.only(), command.to());
  }

  /** Двое подряд — два события в том же порядке; повтор той же команды уходит ещё раз. */
  @Test
  void messagesKeepTheirOrderAndARepeatIsSentAgain() {
    var scene = scene();
    var first = E2eeMeetings.post("key", "AAAA");
    send(scene.anna(), first);
    send(scene.anna(), E2eeMeetings.post("key", "BBBB"));
    send(scene.anna(), first);
    assertThat(casts()).extracting(E2eeCast::data).containsExactly("AAAA", "BBBB", "AAAA");
  }

  /** Событие могут напечатать — содержимого в напечатанном нет. */
  @Test
  void aPrintedCastHidesItsContents() {
    var scene = scene();
    send(scene.anna(), E2eeMeetings.post("key", DATA, scene.boxes(), null, null));
    assertThat(only().toString()).contains("key", scene.id()).doesNotContain("PRIMETN");
  }

  /** Негодная форма отвергнута до замка: занятая встреча её не задерживает. */
  @Test
  void aMalformedMessageDoesNotWaitForTheMeeting() throws Exception {
    var scene = scene();
    var held = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    try (var threads = Executors.newFixedThreadPool(2)) {
      threads.submit(
          () ->
              new TransactionTemplate(transactions)
                  .execute(
                      _ -> {
                        rooms.lock(scene.id());
                        held.countDown();
                        try {
                          return release.await(10, TimeUnit.SECONDS);
                        } catch (InterruptedException e) {
                          throw new IllegalStateException(e);
                        }
                      }));
      try {
        assertThat(held.await(5, TimeUnit.SECONDS)).isTrue();
        for (var bad :
            List.of(
                overweight(E2eeMeetings.post("key", DATA), E2eePost.KEY.maxChars + 1),
                E2eeMeetings.post("zzz", DATA),
                E2eeMeetings.post("card", E2eeMeetings.card(scene.boris().participantId(), ""))))
          assertThat(
                  threads
                      .submit(
                          () -> {
                            try {
                              send(scene.anna(), bad);
                              return "ok";
                            } catch (Problem problem) {
                              return problem.code();
                            }
                          })
                      .get(3, TimeUnit.SECONDS))
              .isEqualTo("INVALID_COMMAND");
      } finally {
        release.countDown();
      }
    }
  }

  /** Записанная комната — та же и в пересчёте на байты: номер не вырос, записи не было. */
  @Test
  void theRoomIsNotSaved() {
    var scene = scene();
    var row = "SELECT state, updated_at FROM rooms WHERE id=?";
    var before = jdbc.sql(row).param(scene.id()).query().singleRow().toString();
    var state = Json.write(rooms.read(scene.id()));
    now.addAndGet(5_000);
    send(scene.anna(), E2eeMeetings.post("key", DATA, scene.boxes(), null, null));
    assertThat(jdbc.sql(row).param(scene.id()).query().singleRow().toString()).isEqualTo(before);
    assertThat(Json.write(rooms.read(scene.id()))).isEqualTo(state);
  }
}
