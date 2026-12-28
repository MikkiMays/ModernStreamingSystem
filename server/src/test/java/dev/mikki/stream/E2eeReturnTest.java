package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.LongStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Возвращение в шифрованную встречу со старым номером события. Ленту вернувшийся получает, пока она
 * недлинна: во встрече с чатом — 256 КиБ (Р-202), без чата — объём истории; длиннее — снимок, как
 * после обрезки журнала. Конец встречи стирает её журнал: в нём остаётся одно событие — сам конец.
 * Открытых встреч это не касается.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2ee-return;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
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
class E2eeReturnTest {
  @Autowired RoomService rooms;
  @Autowired FavoriteService favorites;
  @Autowired RetentionMeter retention;
  @Autowired JdbcClient jdbc;
  @Autowired StreamProperties config;
  @Autowired WebApplicationContext web;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());
  static final AtomicInteger number = new AtomicInteger();

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
  }

  Admission open() {
    return rooms.create(new Create(UUID.randomUUID(), "Открытая", "Анна", false));
  }

  Ack command(Admission by, Command command) {
    now.incrementAndGet();
    return rooms.command(by.roomId(), by.credential(), command);
  }

  /** Сообщение на пределе длины: конвертом или, в открытой встрече, текстом. */
  void say(Admission by, boolean encrypted) {
    var mark = "%06d".formatted(number.incrementAndGet());
    command(
        by,
        encrypted
            ? message("e1:" + mark + "A".repeat(32_762), null)
            : message(null, mark + "Ж".repeat(3994)));
  }

  long sequence(Admission meeting) {
    return rooms.read(meeting.roomId()).sequence;
  }

  /** Сколько байт весит лента встречи после этого номера. */
  long weight(Admission meeting, long after) {
    return jdbc.sql(
            "SELECT COALESCE(SUM(OCTET_LENGTH(body)), 0) FROM room_events"
                + " WHERE room_id=? AND sequence>?")
        .params(meeting.roomId(), after)
        .query(Long.class)
        .single();
  }

  /** Сколько ленты получает вернувшийся во встречу с чатом. */
  static final int FEED = 262_144;

  /** Писать, пока лента после номера не станет длиннее, чем её досылают. */
  void outgrow(Admission by, boolean encrypted, long after) {
    long limit = encrypted ? FEED : config.chat().roomHistoryBytes();
    while (weight(by, after) <= limit) say(by, encrypted);
  }

  List<Long> sequences(Admission meeting) {
    return jdbc.sql("SELECT sequence FROM room_events WHERE room_id=? ORDER BY sequence")
        .param(meeting.roomId())
        .query(Long.class)
        .list();
  }

  static List<Long> between(long after, long last) {
    return LongStream.rangeClosed(after + 1, last).boxed().toList();
  }

  static List<Long> numbers(Replay replay) {
    return replay.events().stream().map(Event::sequence).toList();
  }

  @Test
  void aFeedLongerThanTheHistoryIsReplacedByASnapshot() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    long after = sequence(anna);
    outgrow(anna, true, after);

    var replay = rooms.replay(boris.roomId(), boris.credential(), after);
    assertThat(replay.reset()).isTrue();
    assertThat(replay.events()).isEmpty();
    assertThat(replay.snapshot().sequence()).isEqualTo(sequence(anna));
    // Самих сообщений в нём нет, но видно, что они были: последние — первой страницей.
    var chat = replay.snapshot().chat();
    assertThat(replay.snapshot().messages()).isEmpty();
    var page = rooms.messages(boris.roomId(), boris.credential(), null, 50);
    assertThat(page.messages().getFirst().id()).isEqualTo(chat.last());
    assertThat(chat.count()).isGreaterThan(FEED / 40_000);

    // На одно событие ближе лента укладывается — и уходит лентой: снимок здесь был бы лишним.
    assertThat(weight(anna, after + 1)).isLessThanOrEqualTo(FEED);
    var closer = rooms.replay(boris.roomId(), boris.credential(), after + 1);
    assertThat(closer.reset()).isFalse();
    assertThat(closer.snapshot()).isNull();
    assertThat(numbers(closer)).isEqualTo(between(after + 1, sequence(anna)));
  }

  /** Встреча без чата: ленте прежний предел — объём истории. */
  @Test
  void aMeetingWithoutChatKeepsItsLimit() {
    var anna =
        rooms.create(
            new Create(UUID.randomUUID(), "Планёрка", "Анна", false, null, null, null, null, true),
            dev.mikki.stream.access.Entrant.UNKNOWN.able(
                Set.of(dev.mikki.stream.access.ClientCaps.E2EE1)));
    long after = sequence(anna);
    command(anna, E2eeMeetings.post("card", card(anna.participantId(), "карточка")));
    long limit = config.chat().roomHistoryBytes();
    pad(anna, limit);
    assertThat(rooms.replay(anna.roomId(), anna.credential(), after).reset()).isFalse();
    pad(anna, limit + 1);
    var longer = rooms.replay(anna.roomId(), anna.credential(), after);
    assertThat(longer.reset()).isTrue();
    assertThat(longer.snapshot().chat()).isNull();
  }

  /** То же у встречи с чатом: предел — включительно. */
  @Test
  void theFeedLimitItselfFits() {
    var anna = create(rooms, false);
    long after = sequence(anna);
    say(anna, true);
    pad(anna, FEED);
    assertThat(rooms.replay(anna.roomId(), anna.credential(), after).reset()).isFalse();
    pad(anna, FEED + 1);
    assertThat(rooms.replay(anna.roomId(), anna.credential(), after).reset()).isTrue();
  }

  /** Дополнить последнее событие пробелами до этого веса: JSON от них не меняется. */
  void pad(Admission meeting, long bytes) {
    long last = sequence(meeting);
    var body =
        jdbc.sql("SELECT body FROM room_events WHERE room_id=? AND sequence=?")
            .params(meeting.roomId(), last)
            .query(String.class)
            .single();
    body = body.stripTrailing();
    int length = body.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
    jdbc.sql("UPDATE room_events SET body=? WHERE room_id=? AND sequence=?")
        .params(body + " ".repeat((int) bytes - length), meeting.roomId(), last)
        .update();
  }

  @Test
  void anOrdinaryReturnGetsTheFeed() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    long after = sequence(anna);
    for (int i = 0; i < 3; i++) say(anna, true);
    var replay = rooms.replay(boris.roomId(), boris.credential(), after);
    assertThat(replay.reset()).isFalse();
    assertThat(numbers(replay)).isEqualTo(between(after, after + 3));
  }

  /** Два сокета одного прохода с одним номером получают один и тот же ответ. */
  @Test
  void onePassAnswersAlike() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    long after = sequence(anna);
    outgrow(anna, true, after);
    var pass = rooms.pass(anna.roomId());
    for (var who : List.of(anna, boris))
      assertThat(pass.replay(who.credential(), after).reset()).isTrue();
  }

  @Test
  void anOpenMeetingKeepsItsFeed() {
    var anna = open();
    var boris =
        rooms.join(
            anna.roomId(),
            new Join(UUID.randomUUID(), anna.inviteUrl().split("invite=")[1], "Борис"));
    long after = sequence(anna);
    outgrow(anna, false, after);
    var replay = rooms.replay(boris.roomId(), boris.credential(), after);
    assertThat(replay.reset()).isFalse();
    assertThat(numbers(replay)).isEqualTo(between(after, sequence(anna)));
  }

  /** Обе двери HTTP отвечают тем же. */
  @Test
  void theHttpDoorsAnswerWithASnapshotToo() throws Exception {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    long after = sequence(anna);
    outgrow(anna, true, after);
    var mvc = MockMvcBuilders.webAppContextSetup(web).build();
    var room = "/api/v1/rooms/" + boris.roomId();
    for (MockHttpServletRequestBuilder door :
        List.of(
            get(room + "/events").param("after", "" + after),
            post(room + "/resume")
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(new Resume(after)))))
      mvc.perform(door.header("Authorization", "Bearer " + boris.credential()))
          .andExpect(status().isOk())
          .andExpect(jsonPath("$.reset").value(true))
          .andExpect(jsonPath("$.events").isEmpty())
          .andExpect(jsonPath("$.snapshot.sequence").value(sequence(anna)));
  }

  // Открытая заново встреча --------------------------------------------------------------------

  static final String PROFILE = "V".repeat(43);

  /** Сохранить встречу и завершить; {@link #reopened} открывает её заново из избранного. */
  void finish(Admission meeting) {
    favorites.save(PROFILE, meeting.roomId(), meeting.credential());
    command(meeting, new Command(UUID.randomUUID(), "close", null, null, 0));
  }

  Admission reopened(Admission meeting) {
    now.addAndGet(1000);
    return favorites.join(PROFILE, meeting.roomId(), new Rejoin(UUID.randomUUID(), "Анна"), ABLE);
  }

  /** Журнал прежней встречи открытая заново не продолжает: карточек прежней в нём не найти. */
  @Test
  void aReopenedMeetingStartsWithAnEmptyJournal() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    long start = sequence(anna);
    var card = card(boris.participantId(), "прежняя");
    command(boris, E2eeMeetings.post("card", card));
    command(boris, E2eeMeetings.post("profile", "AAAA"));
    finish(anna);
    // Встречу завершил прежний образ ядра: её журнал он оставил как был.
    long last = sequence(anna);
    assertThat(sequences(anna)).containsExactly(last);
    jdbc.sql(
            "INSERT INTO room_events(room_id,sequence,body,expires_at)"
                + " SELECT room_id, sequence-1, body, expires_at FROM room_events WHERE room_id=?")
        .param(anna.roomId())
        .update();
    int journal = sequences(anna).size();
    double counted = retention.deleted("room_event");

    var again = reopened(anna);
    assertThat(sequences(anna)).isEqualTo(between(last, sequence(anna)));
    assertThat(retention.deleted("room_event") - counted).isEqualTo(journal);
    var vera = join(rooms, anna, "Вера");
    for (var who : List.of(again, vera)) {
      var replay = rooms.replay(who.roomId(), who.credential(), start);
      assertThat(replay.reset()).isTrue();
      assertThat(replay.events()).isEmpty();
      assertThat(Json.write(replay)).doesNotContain(card);
    }
  }

  /**
   * О конце узнаёт каждый, кто был во встрече до него: кто получил всё — последним событием, кто
   * отстал — снимком завершённой встречи. Ленты с карточками и конвертами после конца не получает
   * никто (Р-202), а вышедший раньше видит встречу из-за двери.
   */
  @Test
  void whoStayedToTheEndLearnsThatItIsOver() {
    var anna = create(rooms, false);
    var boris = join(rooms, anna, "Борис");
    var gleb = join(rooms, anna, "Глеб");
    long start = sequence(anna);
    var card = card(boris.participantId(), "прежняя");
    command(boris, E2eeMeetings.post("card", card));
    command(boris, message("e1:PRIMETNOE", null));
    command(gleb, new Command(UUID.randomUUID(), "leave", null, null, 0));
    long before = sequence(anna);
    finish(anna);
    long last = sequence(anna);
    assertThat(last).isEqualTo(before + 1);

    var current = rooms.replay(boris.roomId(), boris.credential(), before);
    assertThat(current.reset()).isFalse();
    assertThat(current.events())
        .singleElement()
        .satisfies(
            event -> {
              assertThat(event.sequence()).isEqualTo(last);
              assertThat(event.type()).isEqualTo("room.changed");
            });

    for (long after : List.of(start, before - 1)) {
      var behind = rooms.replay(boris.roomId(), boris.credential(), after);
      assertThat(behind.reset()).isTrue();
      assertThat(behind.events()).isEmpty();
      assertThat(behind.snapshot().closedAt()).isNotNull();
      assertThat(behind.snapshot().sequence()).isEqualTo(last);
      assertThat(behind.snapshot().chat()).isEqualTo(new RoomChat(0, null));
      assertThat(Json.write(behind)).doesNotContain(card, "PRIMETNOE");
    }

    var left = rooms.replay(gleb.roomId(), gleb.credential(), start);
    assertThat(left.reset()).isTrue();
    assertThat(left.events()).isEmpty();
    assertThat(left.snapshot().closedAt()).isNotNull();
    assertThat(left.snapshot().chat()).isNull();
    assertThat(Json.write(left)).doesNotContain(card, "PRIMETNOE");
  }

  /** Кто видел прежнюю встречу до самого конца, получает новую событиями — без лишнего снимка. */
  @Test
  void whoSawTheEndContinuesWithTheFeed() {
    var anna = create(rooms, false);
    finish(anna);
    long last = sequence(anna);
    var again = reopened(anna);
    var replay = rooms.replay(again.roomId(), again.credential(), last);
    assertThat(replay.reset()).isFalse();
    assertThat(numbers(replay)).isEqualTo(between(last, sequence(anna))).isNotEmpty();
  }

  @Test
  void anOpenMeetingKeepsItsJournalWhenReopened() {
    var anna = open();
    long start = sequence(anna);
    say(anna, false);
    finish(anna);
    var before = sequences(anna);
    var again = reopened(anna);
    assertThat(sequences(anna)).containsAll(before);
    var replay = rooms.replay(again.roomId(), again.credential(), start);
    assertThat(replay.reset()).isFalse();
    assertThat(numbers(replay)).isEqualTo(between(start, sequence(anna)));
  }
}
