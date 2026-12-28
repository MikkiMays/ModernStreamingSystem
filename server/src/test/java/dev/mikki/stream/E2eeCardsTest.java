package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.stream.IntStream;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Карточки участников шифрованной встречи: место карточки принадлежит строке, первая карточка
 * побеждает, читает их тот, кто во встрече. Содержимого ядро не разбирает — кроме номера строки.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2ee-cards;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.e2ee=optin"
    })
@ActiveProfiles("local")
@ExtendWith(OutputCaptureExtension.class)
class E2eeCardsTest {
  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaService media;
  @Autowired FavoriteService favorites;
  @Autowired Lifecycle lifecycle;
  @Autowired RetentionMeter retention;
  @Autowired StreamProperties config;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());
  MockMvc mvc;

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
    mvc = MockMvcBuilders.webAppContextSetup(web).build();
  }

  Ack send(Admission by, Command command) {
    return rooms.command(by.roomId(), by.credential(), command);
  }

  Ack command(Admission by, String type, String target) {
    return send(by, new Command(UUID.randomUUID(), type, null, target, 0));
  }

  String card(Admission by, String tail) {
    var card = E2eeMeetings.card(by.participantId(), tail);
    send(by, post("card", card));
    return card;
  }

  long sequence(Admission meeting) {
    return rooms.read(meeting.roomId()).sequence;
  }

  /** События журнала встречи с этого номера. */
  List<Event> events(Admission meeting, long after) {
    return jdbc
        .sql("SELECT body FROM room_events WHERE room_id=? AND sequence>? ORDER BY sequence")
        .params(meeting.roomId(), after)
        .query(String.class)
        .list()
        .stream()
        .map(body -> Json.read(body, Event.class))
        .toList();
  }

  Map<String, String> stored(Admission meeting) {
    var cards = new HashMap<String, String>();
    jdbc.sql("SELECT member_id, card FROM e2ee_cards WHERE room_id=?")
        .param(meeting.roomId())
        .query((row, _) -> cards.put(row.getString(1), row.getString(2)))
        .list();
    return cards;
  }

  long receipts() {
    return jdbc.sql("SELECT COUNT(*) FROM command_receipts").query(Long.class).single();
  }

  static void refused(int status, String code, ThrowingCallable step) {
    assertThatThrownBy(step)
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.code()).isEqualTo(code);
              assertThat(problem.status()).isEqualTo(status);
            });
  }

  static List<String> owners(E2eeCards cards) {
    return cards.cards().stream().map(E2eeCard::participantId).toList();
  }

  @Test
  void theFirstCardIsStoredAndAnnouncedOnce() {
    var anna = create(rooms, false);
    long before = sequence(anna);
    var card = card(anna, "первая");
    assertThat(sequence(anna)).isEqualTo(before + 1);
    assertThat(stored(anna)).containsExactly(Map.entry(anna.participantId(), card));
    assertThat(events(anna, before))
        .singleElement()
        .satisfies(
            event -> {
              assertThat(event.type()).isEqualTo("e2ee.card");
              assertThat(event.payload().participantId()).isEqualTo(anna.participantId());
              assertThat(event.payload().data()).isEqualTo(card);
            });
  }

  @Test
  void theSameCardAgainChangesNothing() {
    var anna = create(rooms, false);
    var card = card(anna, "первая");
    long before = sequence(anna);
    assertThat(send(anna, post("card", card)).sequence()).isEqualTo(before);
    assertThat(sequence(anna)).isEqualTo(before);
    assertThat(events(anna, before)).isEmpty();
  }

  @Test
  void anotherCardOfTheSameRowIsRefused() {
    var anna = create(rooms, false);
    var first = card(anna, "первая");
    long before = sequence(anna);
    refused(409, "E2EE_CARD_TAKEN", () -> card(anna, "вторая"));
    assertThat(stored(anna)).containsExactly(Map.entry(anna.participantId(), first));
    assertThat(events(anna, before)).isEmpty();
  }

  /** Карточка на чужое имя, короче номера строки или не base64url — отказ до всякой записи. */
  @Test
  void aCardThatIsNotOfItsSenderLeavesNoTrace(CapturedOutput output) {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    long before = sequence(anna);
    long receipts = receipts();
    var alien = E2eeMeetings.card(boris.participantId(), "на чужое имя");
    var whole = Base64.getUrlDecoder().decode(E2eeMeetings.card(anna.participantId(), ""));
    var shorter = base64(Arrays.copyOf(whole, 36));
    var broken = E2eeMeetings.card(anna.participantId(), "не раскодировать!") + "Q";
    assertThat(broken.length() % 4).isEqualTo(1);
    for (var data : List.of(alien, shorter, broken))
      refused(400, "INVALID_COMMAND", () -> send(anna, post("card", data)));
    assertThat(stored(anna)).isEmpty();
    assertThat(events(anna, before)).isEmpty();
    assertThat(sequence(anna)).isEqualTo(before);
    assertThat(receipts()).isEqualTo(receipts);
    assertThat(output.getAll())
        .doesNotContain(alien, shorter, broken)
        .doesNotContain("Base64", "Illegal", "Last unit", "Input byte");
    // Ровно 37 байт — уже карточка своей строки.
    send(anna, post("card", base64(whole)));
    assertThat(stored(anna)).containsKey(anna.participantId());
  }

  /**
   * Карточку присылают ещё у двери: допущенный ведущим сразу видит, кому слать ключи. Кто внутри —
   * получает событие; ожидающий — вид из-за двери, как и раньше.
   */
  @Test
  void theOneAtTheDoorSendsACardAndSeesNobodys() {
    var anna = create(rooms, true);
    var boris = join(rooms, anna, "Борис");
    long before = sequence(anna);
    var card = card(boris, "у двери");
    assertThat(stored(anna)).containsEntry(boris.participantId(), card);
    var inside = rooms.replay(anna.roomId(), anna.credential(), before);
    assertThat(inside.reset()).isFalse();
    assertThat(inside.events())
        .singleElement()
        .satisfies(event -> assertThat(event.payload().data()).isEqualTo(card));
    var door = rooms.replay(boris.roomId(), boris.credential(), before);
    assertThat(door.reset()).isTrue();
    assertThat(door.events()).isEmpty();
    assertThat(Json.write(door)).doesNotContain(card);
  }

  @Test
  void whoLeftAndTheServiceHaveNoCard() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    command(boris, "leave", null);
    refused(410, "SESSION_ENDED", () -> card(boris, "вышел"));
    var music = rooms.addMusicService(anna.roomId(), UUID.randomUUID());
    refused(410, "SESSION_ENDED", () -> card(music, "бот"));
    command(anna, "close", null);
    refused(410, "ROOM_CLOSED", () -> card(anna, "встреча кончилась"));
    assertThat(stored(anna)).isEmpty();
  }

  /** Срок восстановления вышел — человек уже не во встрече, хотя запись ещё не прибрана. */
  @Test
  void whoseTermIsOverHasNoCard() {
    var anna = create(rooms, false);
    var room = repository.get(anna.roomId(), false);
    room.members.get(anna.participantId()).recoveryDeadline = now.get() - 1;
    repository.save(room, now.get());
    now.addAndGet(3_600_000);
    refused(410, "SESSION_ENDED", () -> card(anna, "поздно"));
  }

  @Test
  void aProfileFollowsItsCard() {
    var anna = create(rooms, false);
    refused(400, "INVALID_COMMAND", () -> send(anna, post("profile", "AAAA")));
    card(anna, "первая");
    long before = sequence(anna);
    send(anna, post("profile", "AAAA"));
    send(anna, post("profile", "AAAA"));
    assertThat(events(anna, before))
        .singleElement()
        .satisfies(
            event -> {
              assertThat(event.type()).isEqualTo("e2ee.profile");
              assertThat(event.payload().participantId()).isEqualTo(anna.participantId());
              assertThat(event.payload().data()).isEqualTo("AAAA");
            });
    send(anna, post("profile", "BBBB"));
    assertThat(rooms.cards(anna.roomId(), anna.credential(), null).cards())
        .singleElement()
        .satisfies(one -> assertThat(one.profile()).isEqualTo("BBBB"));
    assertThat(sequence(anna)).isEqualTo(before + 2);
  }

  /** Повтор той же команды, чей ответ потерялся, — тот же ответ; в расписке карточки нет. */
  @Test
  void aRetriedCardGetsItsReceipt() {
    var anna = create(rooms, false);
    var command = post("card", E2eeMeetings.card(anna.participantId(), "первая"));
    var first = send(anna, command);
    assertThat(send(anna, command)).isEqualTo(first);
    assertThat(
            jdbc.sql("SELECT fingerprint, response FROM command_receipts")
                .query((row, _) -> row.getString(1) + row.getString(2))
                .list())
        .noneMatch(row -> row.contains(command.data()));
  }

  /** Без номеров — те, кто сейчас занимает место; по номерам — и вышедшие: их сообщения читают. */
  @Test
  void cardsAreReadByThoseInside() {
    var anna = create(rooms, true);
    var boris = join(rooms, anna, "Борис");
    var vera = join(rooms, anna, "Вера");
    for (var one : List.of(anna, boris, vera)) card(one, "своя");
    command(anna, "participant.approve", boris.participantId());
    assertThat(owners(rooms.cards(anna.roomId(), boris.credential(), null)))
        .containsExactlyInAnyOrder(
            anna.participantId(), boris.participantId(), vera.participantId());
    command(boris, "leave", null);
    assertThat(owners(rooms.cards(anna.roomId(), anna.credential(), null)))
        .containsExactlyInAnyOrder(anna.participantId(), vera.participantId());
    assertThat(
            rooms
                .cards(anna.roomId(), anna.credential(), List.of(boris.participantId()))
                .cards()
                .getFirst()
                .card())
        .isEqualTo(stored(anna).get(boris.participantId()));
    // Чужой номер и номер без карточки — просто нет в ответе.
    assertThat(
            owners(
                rooms.cards(
                    anna.roomId(),
                    anna.credential(),
                    List.of(UUID.randomUUID().toString(), anna.participantId()))))
        .containsExactly(anna.participantId());

    var stranger = create(rooms, false);
    for (var reader : List.of(vera, boris, stranger))
      refused(
          403, "FORBIDDEN", () -> rooms.cards(anna.roomId(), reader.credential(), null).cards());
    refused(403, "FORBIDDEN", () -> rooms.cards(anna.roomId(), null, null));
  }

  /** Строки другой встречи — не этой: номера её участников ничего не дают, хоть карточки и есть. */
  @Test
  void cardsOfAnotherMeetingAreNotGiven() {
    var anna = create(rooms, false);
    var own = card(anna, "своя");
    var neighbour = create(rooms, false);
    card(neighbour, "соседняя");
    var asked = List.of(neighbour.participantId(), anna.participantId());
    assertThat(rooms.cards(anna.roomId(), anna.credential(), asked).cards())
        .containsExactly(new E2eeCard(anna.participantId(), own, null));
  }

  /**
   * «Забудьте меня» во время встречи: картинка и связь с личностью уходят сразу, а карточка — со
   * встречей. По ней проверяют то, что человек уже прислал, и подмена карточки строки выглядела бы
   * для остальных нападением.
   */
  @Test
  void whoAsksToBeForgottenLeavesTheCardUntilTheEnd() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    var card = card(boris, "Борис");
    var identity = "I".repeat(43);
    var photo = "/api/v1/telegram/media/" + "F".repeat(22);
    rooms.linkByPass(
        anna.roomId(), identity, boris.credential(), new RoomService.Look("telegram", photo));
    assertThat(links(identity)).containsExactly(boris.participantId());
    assertThat(row(boris).avatar).isEqualTo(photo);

    rooms.forgetIdentity(identity);
    assertThat(links(identity)).isEmpty();
    assertThat(row(boris).avatar).isNull();
    assertThat(row(boris).occupiesSeat()).isFalse();
    var asked = List.of(boris.participantId());
    assertThat(rooms.cards(anna.roomId(), anna.credential(), asked).cards())
        .containsExactly(new E2eeCard(boris.participantId(), card, null));

    command(anna, "close", null);
    assertThat(stored(anna)).isEmpty();
  }

  RoomState.Member row(Admission one) {
    return rooms.read(one.roomId()).members.get(one.participantId());
  }

  /** Строки, с которыми связана личность. */
  List<String> links(String identity) {
    return jdbc.sql("SELECT member_id FROM room_identities WHERE identity_hash=?")
        .param(identity)
        .query(String.class)
        .list();
  }

  /**
   * Карточки не переживают встречу, каким бы путём она ни кончилась: комната живёт дольше — её
   * сохраняют и открывают заново, — и карточки прежних встреч копились бы в ней. Копий в журнале
   * событий не остаётся тоже (Р-202): в нём одно событие — сам конец.
   */
  @Test
  void cardsEndWithTheMeeting() {
    Map<String, Consumer<Admission>> ends =
        Map.of(
            "ведущий", anna -> command(anna, "close", null),
            "владелец сервера", anna -> rooms.closeByServer(anna.roomId(), Duration.ZERO),
            "уборка",
                anna -> {
                  now.addAndGet(config.unusedRoomSeconds() * 1000L);
                  lifecycle.sweepRoom(anna.roomId());
                });
    ends.forEach(
        (who, end) -> {
          var anna = create(rooms, false);
          var boris = join(rooms, anna, "Борис");
          card(anna, "Анна");
          card(boris, "Борис");
          favorites.save("V".repeat(43), anna.roomId(), anna.credential());
          var neighbour = create(rooms, false);
          var foreign = card(neighbour, "соседняя");
          double counted = retention.deleted("e2ee_card");
          end.accept(anna);
          assertThat(rooms.read(anna.roomId()).closedAt).as(who).isNotNull();
          assertThat(stored(anna)).as(who).isEmpty();
          assertThat(retention.deleted("e2ee_card") - counted).as(who).isEqualTo(2);
          assertThat(
                  jdbc.sql("SELECT sequence FROM room_events WHERE room_id=?")
                      .param(anna.roomId())
                      .query(Long.class)
                      .list())
              .as(who)
              .containsExactly(rooms.read(anna.roomId()).sequence);
          assertThat(stored(neighbour)).containsOnly(entry(neighbour.participantId(), foreign));
        });
  }

  /** Кто был при завершении, встречу ещё читает — карточек в ней уже нет. */
  @Test
  void aClosedMeetingHasNoCardsToRead() {
    var anna = create(rooms, false);
    card(anna, "Анна");
    command(anna, "close", null);
    assertThat(rooms.cards(anna.roomId(), anna.credential(), List.of(anna.participantId())))
        .isEqualTo(new E2eeCards(List.of()));
  }

  /** Открытая заново встреча — новая: о карточках прежней в ней не узнать и по номерам строк. */
  @Test
  void aReopenedMeetingStartsWithoutCards() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    card(anna, "Анна");
    card(boris, "Борис");
    var profile = "V".repeat(43);
    favorites.save(profile, anna.roomId(), anna.credential());
    command(anna, "close", null);
    // Карточка, которую оставил образ ядра, ещё не знавший об этой уборке.
    leftBehind(anna.roomId(), boris.participantId());

    var again = favorites.join(profile, anna.roomId(), new Rejoin(UUID.randomUUID(), "Анна"), ABLE);
    assertThat(rooms.read(anna.roomId()).closedAt).isNull();
    assertThat(stored(anna)).isEmpty();
    var card = card(again, "новая встреча");
    assertThat(stored(anna)).containsOnly(entry(again.participantId(), card));
    var earlier = List.of(anna.participantId(), boris.participantId());
    assertThat(rooms.cards(anna.roomId(), again.credential(), earlier).cards()).isEmpty();
    assertThat(owners(rooms.cards(anna.roomId(), again.credential(), null)))
        .containsExactly(again.participantId());
  }

  void leftBehind(String roomId, String memberId) {
    jdbc.sql("INSERT INTO e2ee_cards(room_id, member_id, card, created_at) VALUES(?, ?, 'AAAA', 1)")
        .params(roomId, memberId)
        .update();
  }

  static final List<String> IN_ORDER =
      List.of(
          "11111111-1111-4111-8111-111111111111",
          "22222222-2222-4222-7f22-222222222222",
          "22222222-2222-4222-8022-222222222222",
          "7fffffff-1111-4111-8111-111111111111",
          "80000000-1111-4111-8111-111111111111",
          "ffffffff-1111-4111-8111-111111111111");

  /**
   * Клиенты разбирают карточки в одном порядке — по байтам номера строки, без знака. {@code
   * UUID.compareTo} ставит {@code 80…} раньше {@code 11…}, а порядок текста у каждой базы свой.
   */
  @Test
  void cardsComeInTheOrderOfUnsignedBytes() {
    var anna = create(rooms, false);
    var room = repository.get(anna.roomId(), false);
    var member = Json.write(room.members.get(anna.participantId()));
    for (var id : IN_ORDER) {
      var row = Json.read(member, RoomState.Member.class);
      row.id = id;
      row.owner = false;
      room.members.put(id, row);
    }
    repository.save(room, now.get());
    for (var id : IN_ORDER.reversed())
      jdbc.sql(
              "INSERT INTO e2ee_cards(room_id, member_id, card, created_at) VALUES(?, ?, 'AAAA', 1)")
          .params(anna.roomId(), id)
          .update();
    // Со свежей статистикой база читает малую таблицу подряд — в порядке записи, а не по ключу.
    jdbc.sql("ANALYZE").update();
    assertThat(owners(rooms.cards(anna.roomId(), anna.credential(), null)))
        .containsExactlyElementsOf(IN_ORDER);
    assertThat(owners(rooms.cards(anna.roomId(), anna.credential(), IN_ORDER.reversed())))
        .containsExactlyElementsOf(IN_ORDER);
  }

  @Test
  void anOpenMeetingHasNoCards() {
    var anna = rooms.create(new Create(UUID.randomUUID(), "Планёрка", "Анна", false));
    long before = sequence(anna);
    long receipts = receipts();
    refused(400, "INVALID_COMMAND", () -> card(anna, "открытая"));
    refused(400, "INVALID_COMMAND", () -> send(anna, post("profile", "AAAA")));
    refused(
        400, "INVALID_COMMAND", () -> rooms.cards(anna.roomId(), anna.credential(), null).cards());
    assertThat(stored(anna)).isEmpty();
    assertThat(sequence(anna)).isEqualTo(before);
    assertThat(receipts()).isEqualTo(receipts);
  }

  /**
   * Поля шифрования в открытой встрече — отказ у любой команды, а не молчаливый пропуск: клиент,
   * который их прислал, ошибся встречей.
   */
  @Test
  void anOpenMeetingRefusesEncryptionFieldsOfAnyCommand() {
    var anna = rooms.create(new Create(UUID.randomUUID(), "Планёрка", "Анна", false));
    long before = sequence(anna);
    long receipts = receipts();
    var fields = new LinkedHashMap<String, Object>();
    fields.put("data", "AAAA");
    fields.put("boxes", Map.of(anna.participantId(), "AAAA"));
    fields.put("only", true);
    fields.put("to", List.of(anna.participantId()));
    fields.put("envelope", "e1:AAAA");
    for (var type : List.of("message.send", "presence.confirm", "media.stall", "microphone.mute"))
      fields.forEach(
          (name, value) -> {
            var command = new LinkedHashMap<String, Object>();
            command.put("commandId", UUID.randomUUID().toString());
            command.put("type", type);
            command.put("text", "Привет");
            command.put("targetId", anna.participantId());
            command.put(name, value);
            var sent = Json.read(Json.write(command), Command.class);
            refused(
                400,
                "INVALID_COMMAND",
                () -> {
                  if (type.equals("microphone.mute"))
                    rooms.muteMicrophone(anna.roomId(), anna.credential(), sent, () -> {});
                  else send(anna, sent);
                });
          });
    assertThat(sequence(anna)).isEqualTo(before);
    assertThat(receipts()).isEqualTo(receipts);
  }

  @Test
  void cardsGoWithTheMeeting() {
    var anna = create(rooms, false);
    card(anna, "первая");
    jdbc.sql("DELETE FROM rooms WHERE id=?").param(anna.roomId()).update();
    assertThat(stored(anna)).isEmpty();
  }

  /** Две страницы с одним пропуском: карточку получает первая, вторая — отказ. */
  @Test
  void twoCardsAtOnceLeaveExactlyOne() throws Exception {
    try (var threads = Executors.newFixedThreadPool(2)) {
      for (int turn = 0; turn < 20; turn++) {
        var anna = create(rooms, false);
        long before = sequence(anna);
        var start = new CountDownLatch(1);
        var answers =
            IntStream.range(0, 2)
                .mapToObj(
                    number ->
                        threads.submit(
                            () -> {
                              start.await();
                              try {
                                card(anna, "страница " + number);
                                return "ok";
                              } catch (Problem problem) {
                                return problem.code();
                              }
                            }))
                .toList();
        start.countDown();
        assertThat(List.of(answers.get(0).get(), answers.get(1).get()))
            .containsExactlyInAnyOrder("ok", "E2EE_CARD_TAKEN");
        assertThat(stored(anna)).hasSize(1);
        assertThat(events(anna, before))
            .singleElement()
            .satisfies(
                event ->
                    assertThat(event.payload().data())
                        .isEqualTo(stored(anna).get(anna.participantId())));
      }
    }
  }

  /** Счёт встречи — люди, сообщения и интеграции: карточка в нём ничего не меняет. */
  @Test
  void aCardDoesNotCountInTheMeetingStatistics() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    var seen = new HashMap<String, String>();
    for (var one : List.of(anna, boris)) seen.put(one.participantId(), "PA_" + one.participantId());
    media.observe(anna.roomId(), seen, now.incrementAndGet());
    var rows = "SELECT * FROM meeting_stats WHERE room_id=?";
    var before = jdbc.sql(rows).param(anna.roomId()).query().listOfRows();
    var audit = jdbc.sql("SELECT COUNT(*) FROM audit_events").query(Long.class).single();
    assertThat(before).hasSize(1);
    now.addAndGet(30_000);
    card(anna, "первая");
    send(anna, post("profile", "AAAA"));
    assertThat(jdbc.sql(rows).param(anna.roomId()).query().listOfRows()).isEqualTo(before);
    assertThat(jdbc.sql("SELECT COUNT(*) FROM audit_events").query(Long.class).single())
        .isEqualTo(audit);
  }

  @Test
  void theHttpDoorAnswersAsItsNeighbours() throws Exception {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    var card = card(anna, "первая");
    var path = "/api/v1/rooms/" + anna.roomId() + "/e2ee/cards";
    mvc.perform(get(path).header("Authorization", "Bearer " + boris.credential()))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.cards.length()").value(1))
        .andExpect(jsonPath("$.cards[0].participantId").value(anna.participantId()))
        .andExpect(jsonPath("$.cards[0].card").value(card))
        .andExpect(jsonPath("$.cards[0].profile").isEmpty());
    mvc.perform(
            get(path)
                .param("ids", boris.participantId() + "," + anna.participantId())
                .header("Authorization", "Bearer " + boris.credential()))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.cards.length()").value(1));
    var many =
        String.join(
            ",", IntStream.range(0, 65).mapToObj(_ -> UUID.randomUUID().toString()).toList());
    for (var ids : List.of("", "zzz", anna.participantId().toUpperCase(Locale.ROOT), "a,,b", many))
      mvc.perform(
              get(path).param("ids", ids).header("Authorization", "Bearer " + boris.credential()))
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    command(boris, "leave", null);
    mvc.perform(get(path).header("Authorization", "Bearer " + boris.credential()))
        .andExpect(status().isForbidden());
  }

  /** Предел чтения — свой у каждого участника. */
  @Test
  void readingHasItsOwnLimit() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    for (int i = 0; i < 60; i++) rooms.cards(anna.roomId(), anna.credential(), null);
    refused(429, "RATE_LIMITED", () -> rooms.cards(anna.roomId(), anna.credential(), null));
    assertThatCode(() -> rooms.cards(anna.roomId(), boris.credential(), null))
        .doesNotThrowAnyException();
  }
}
