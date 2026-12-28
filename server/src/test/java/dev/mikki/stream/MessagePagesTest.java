package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Переписка страницами (Р-202): от новых к старым, без повторов и пропусков, что бы ни случилось с
 * кольцом между двумя запросами. Читает её тот же, кто видит переписку в снимке. Встреча с чатом
 * конвертами в снимке её не несёт — только счёт и номер последнего.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:pages;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.e2ee=optin",
      "stream.e2ee-chat=on"
    })
@ActiveProfiles("local")
class MessagePagesTest {
  /** Предел страницы в байтах содержимого. */
  static final int PAGE = 131_072;

  @Autowired RoomService rooms;
  @Autowired JdbcClient jdbc;
  @Autowired StreamProperties config;
  @Autowired WebApplicationContext web;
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

  Admission open() {
    return rooms.create(new Create(UUID.randomUUID(), "Открытая", "Анна", false));
  }

  Admission enter(Admission host, String name) {
    return join(rooms, host, name);
  }

  void command(Admission by, String type, String target) {
    now.incrementAndGet();
    rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, null, target, 0));
  }

  /** Положить сообщение в переписку мимо команды; возвращает его номер. */
  String lying(Admission meeting, long at, String content) {
    var id = UUID.randomUUID().toString();
    jdbc.sql(
            "INSERT INTO messages(id,room_id,participant_id,display_name,content,created_at)"
                + " VALUES(?,?,?,'Анна',?,?)")
        .params(id, meeting.roomId(), meeting.participantId(), content, at)
        .update();
    return id;
  }

  /** Номера переписки, как их упорядочит база: от новых к старым. */
  List<String> stored(Admission meeting) {
    return jdbc.sql("SELECT id FROM messages WHERE room_id=? ORDER BY created_at DESC, id DESC")
        .param(meeting.roomId())
        .query(String.class)
        .list();
  }

  static List<String> ids(MessagePage page) {
    return page.messages().stream().map(RoomState.Message::id).toList();
  }

  MessagePage page(Admission by, String before, int limit) {
    return rooms.messages(by.roomId(), by.credential(), before, limit);
  }

  /** Размеры страниц подряд — и что вместе они и есть вся переписка, по разу каждое. */
  List<Integer> walk(Admission by, int limit) {
    var all = new ArrayList<String>();
    var sizes = new ArrayList<Integer>();
    String before = null;
    do {
      var page = page(by, before, limit);
      all.addAll(ids(page));
      sizes.add(page.messages().size());
      before = page.older();
    } while (before != null);
    assertThat(all).containsExactlyElementsOf(stored(by));
    return sizes;
  }

  // Страницы -----------------------------------------------------------------------------------

  @Test
  void pagesGoFromTheNewestToTheOldest() {
    var anna = open();
    for (int i = 0; i < 120; i++) lying(anna, now.get() - i, "Сообщение " + i);
    assertThat(walk(anna, 50)).containsExactly(50, 50, 20);
    assertThat(page(anna, null, 50).messages().getFirst().text()).isEqualTo("Сообщение 0");
  }

  /** Ровно полная последняя страница другой за собой не обещает. */
  @Test
  void aFullLastPageIsTheLastOne() {
    var anna = open();
    for (int i = 0; i < 100; i++) lying(anna, now.get() - i, "Сообщение " + i);
    assertThat(walk(anna, 50)).containsExactly(50, 50);
    assertThat(page(open(), null, 50)).isEqualTo(new MessagePage(List.of(), null));
  }

  /**
   * Одинаковое время — обычное дело: порядок тогда держит номер, и страница рвёт его где угодно.
   */
  @ParameterizedTest
  @ValueSource(ints = {1, 7, 50})
  void equalTimesNeitherRepeatNorSkip(int limit) {
    var anna = open();
    for (int i = 0; i < 60; i++) lying(anna, now.get() - i / 20, "Сообщение " + i);
    assertThat(walk(anna, limit)).hasSize((60 + limit - 1) / limit);
  }

  /** Предел объёма — включительно; граница его не дробит сообщений и ни одного не теряет. */
  @Test
  void aPageIsBoundedInBytes() {
    var anna = create(rooms, false);
    for (int i = 0; i < 9; i++) lying(anna, now.get() - i, "A".repeat(PAGE / 4));
    assertThat(walk(anna, 50)).containsExactly(4, 4, 1);

    var boris = create(rooms, false);
    for (int i = 0; i < 9; i++)
      lying(boris, now.get() - i, "A".repeat(PAGE / 4 + (i == 3 ? 1 : 0)));
    assertThat(walk(boris, 50)).containsExactly(3, 3, 3);
  }

  /** Байты — а не знаки: кириллица занимает вдвое больше. */
  @Test
  void bytesAreCountedNotCharacters() {
    var anna = open();
    for (int i = 0; i < 40; i++) lying(anna, now.get() - i, "Ж".repeat(4000));
    assertThat(walk(anna, 50)).containsExactly(16, 16, 8);
  }

  /**
   * Между двумя запросами кольцо ушло вперёд: пришли новые, а сообщение, на котором кончилась
   * страница, и несколько за ним вытеснены. Следующая страница начинается с первого уцелевшего.
   */
  @Test
  void theRingMovesBetweenTwoPages() {
    var anna = create(rooms, false);
    for (int i = 0; i < 30; i++) lying(anna, now.get() - i / 3, "e1:%04d".formatted(i));
    var before = stored(anna);
    var first = page(anna, null, 10);
    assertThat(ids(first)).isEqualTo(before.subList(0, 10));

    lying(anna, now.incrementAndGet(), "e1:NEW");
    for (var gone : before.subList(8, 13))
      jdbc.sql("DELETE FROM messages WHERE id=?").param(gone).update();
    var second = page(anna, first.older(), 10);
    assertThat(ids(second)).isEqualTo(before.subList(13, 23));

    // Ушло всё, что старше: страница пуста, и дальше листать нечего.
    jdbc.sql("DELETE FROM messages WHERE created_at<=?").param(now.get() - 2).update();
    assertThat(page(anna, second.older(), 10)).isEqualTo(new MessagePage(List.of(), null));
  }

  /** Сообщение, чей срок вышел, не читается и страницами — ещё до того, как его сотрут. */
  @Test
  void whatHasExpiredIsNotRead() {
    var anna = open();
    long keep = config.retention().messages().toMillis();
    lying(anna, now.get() - keep, "Вышел срок");
    var last = lying(anna, now.get() - keep + 1, "Последние мгновения");
    var early = lying(anna, now.get(), "Стирают раньше");
    jdbc.sql("UPDATE messages SET expires_at=? WHERE id=?").params(now.get(), early).update();
    assertThat(ids(page(anna, null, 50))).containsExactly(last);
    same(rooms, anna);

    // Завершённая встреча после своего срока не отвечает вовсе — и страницами тоже.
    var boris = open();
    lying(boris, now.get(), "До конца");
    command(boris, "close", null);
    now.addAndGet(config.retention().closedHistory().toMillis() - 1);
    assertThat(same(rooms, boris)).isEqualTo(1);
    now.incrementAndGet();
    assertThat(same(rooms, boris)).isEqualTo("410 HISTORY_EXPIRED");
  }

  // Кто читает ---------------------------------------------------------------------------------

  static Object answer(Supplier<?> door) {
    try {
      return door.get();
    } catch (Problem refused) {
      return refused.status() + " " + refused.code();
    }
  }

  /**
   * Страницы говорят этому человеку ровно то же, что {@code messages} его снимка: ту же переписку,
   * ту же пустоту или тот же отказ. Для встреч, чей снимок переписку несёт.
   *
   * @return сколько сообщений он прочёл — или статус и код отказа
   */
  static Object same(RoomService rooms, Admission who) {
    var pages =
        answer(
            () -> {
              var all = new ArrayList<RoomState.Message>();
              String before = null;
              do {
                var page = rooms.messages(who.roomId(), who.credential(), before, 50);
                all.addAll(page.messages());
                before = page.older();
              } while (before != null);
              return List.copyOf(all.reversed());
            });
    var snapshot =
        answer(() -> List.copyOf(rooms.snapshot(who.roomId(), who.credential()).messages()));
    assertThat(pages).isEqualTo(snapshot);
    return pages instanceof List<?> read ? read.size() : pages;
  }

  /** Сидящий, ожидающий, вышедший, удалённый и чужой — как у снимка, до конца встречи и после. */
  @Test
  void whoReadsTheSnapshotReadsThePages() {
    var anna = open();
    var boris = enter(anna, "Борис");
    var gleb = enter(anna, "Глеб");
    var dima = enter(anna, "Дима");
    rooms.roomSettings(anna.roomId(), anna.credential(), new RoomSettings("Открытая", true));
    var vera = enter(anna, "Вера");
    lying(anna, now.get(), "Сказанное");
    command(gleb, "leave", null);
    command(anna, "participant.remove", dima.participantId());
    var forged = new Admission(anna.roomId(), "", anna.participantId() + ".x", null, 0, null);
    var nowhere = new Admission(UUID.randomUUID().toString(), "", anna.credential(), null, 0, null);

    for (boolean closed : List.of(false, true)) {
      if (closed) command(anna, "close", null);
      for (var inside : List.of(anna, boris)) assertThat(same(rooms, inside)).isEqualTo(1);
      for (var outside : List.of(vera, gleb)) assertThat(same(rooms, outside)).isEqualTo(0);
      assertThat(same(rooms, dima)).isEqualTo("403 FORBIDDEN");
      assertThat(same(rooms, forged)).isEqualTo("403 FORBIDDEN");
      assertThat(same(rooms, nowhere)).isEqualTo("404 ROOM_NOT_FOUND");
    }
  }

  /** Встреча беседы Telegram: вышедшему она не отвечает ничего — и страницами тоже. */
  @Test
  void aPlaceMeetingAnswersOnlyThoseWhoSitInIt() {
    var look = new RoomService.Look("telegram", null);
    var anna =
        rooms.createByIdentity(
            new Create(UUID.randomUUID(), "Встреча беседы", "Анна", false),
            look,
            new Entrant(Secrets.hash("анна " + UUID.randomUUID()), null));
    var boris =
        rooms.enterByIdentity(
            anna.roomId(),
            new Rejoin(UUID.randomUUID(), "Борис"),
            true,
            look,
            new Entrant(Secrets.hash("борис " + UUID.randomUUID()), null));
    lying(anna, now.get(), "Сказанное");
    assertThat(same(rooms, boris)).isEqualTo(1);
    command(boris, "leave", null);
    assertThat(same(rooms, boris)).isEqualTo("403 TELEGRAM_ONLY");
    command(anna, "close", null);
    assertThat(same(rooms, anna)).isEqualTo(1);
    assertThat(same(rooms, boris)).isEqualTo("403 TELEGRAM_ONLY");
  }

  /**
   * Листать всю историю, не останавливаясь, можно: предел участника больше, чем страниц в самом
   * полном кольце. Кто просит страницы без конца, получает отказ — и только он.
   */
  @Test
  void aFullRingIsReadWithoutAPause() {
    var anna = create(rooms, false);
    var boris = enter(anna, "Борис");
    int count = config.chat().roomHistory();
    long left = config.chat().roomHistoryBytes();
    for (int i = 0; i < count; i++) {
      // Самые короткие страницы: длинные конверты вперемежку с короткими, пока хватает объёма.
      int length = i % 8 == 0 && left > 32_771 + (count - i) * 40L ? 32_771 : 40;
      left -= length;
      lying(anna, now.get() - i, "A".repeat(length));
    }
    int pages = walk(anna, 50).size();
    assertThat(pages).isGreaterThan(count / 50);

    var refusal = (Object) null;
    int more = 0;
    while (!((refusal = answer(() -> page(anna, null, 1))) instanceof String) && more < 1000)
      more++;
    assertThat(refusal).isEqualTo("429 RATE_LIMITED");
    assertThat(pages + more).as("страниц до отказа").isEqualTo(120);
    assertThat(page(boris, null, 1).messages()).hasSize(1);
  }

  // Договор ------------------------------------------------------------------------------------

  ResultActions http(Admission by, String... params) throws Exception {
    var request =
        get("/api/v1/rooms/{id}/messages", by.roomId())
            .header("Authorization", "Bearer " + by.credential());
    for (int i = 0; i < params.length; i += 2) request.param(params[i], params[i + 1]);
    return MockMvcBuilders.webAppContextSetup(web).build().perform(request);
  }

  static MessagePage body(ResultActions answer) throws Exception {
    return Json.read(
        answer
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString(StandardCharsets.UTF_8),
        MessagePage.class);
  }

  @Test
  void theDoorAnswersWithAPageAndACursor() throws Exception {
    var anna = open();
    for (int i = 0; i < 60; i++) lying(anna, now.get() - i, "Сообщение " + i);
    var first = body(http(anna));
    assertThat(first).isEqualTo(page(anna, null, 50));
    assertThat(first.messages()).hasSize(50);
    assertThat(first.older()).matches("[A-Za-z0-9_-]+");

    var rest = http(anna, "before", first.older(), "limit", "20");
    assertThat(body(rest).messages()).hasSize(10);
    // Старше ничего нет — поле есть, и оно null.
    rest.andExpect(content().string(org.hamcrest.Matchers.endsWith("\"older\":null}")));
  }

  @Test
  void aForeignCursorIsRefusedWithoutRepeatingIt() throws Exception {
    var anna = open();
    lying(anna, now.get(), "Сказанное");
    var id = UUID.randomUUID().toString();
    for (var text :
        List.of(
            "",
            "PRIMETNOE",
            "1.PRIMETNOE",
            "." + id,
            "-1." + id,
            "1." + id + "0",
            "1." + id.toUpperCase(Locale.ROOT).replace('0', 'A').replace('1', 'B'),
            "9".repeat(19) + "." + id,
            "1." + id + "\n"))
      refused(http(anna, "before", base64(text.getBytes(StandardCharsets.UTF_8))));
    for (var raw : List.of("*", "PRIMETNOE=", "1." + id, "A".repeat(5000)))
      refused(http(anna, "before", raw));
  }

  static void refused(ResultActions answer) throws Exception {
    answer
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"))
        .andExpect(
            content()
                .string(org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("PRIMET"))));
  }

  @Test
  void thePageSizeHasBounds() throws Exception {
    var anna = open();
    for (int i = 0; i < 3; i++) lying(anna, now.get() - i, "Сообщение " + i);
    for (var limit : List.of("0", "-1", "51")) refused(http(anna, "limit", limit));
    http(anna, "limit", "много").andExpect(status().isBadRequest());
    assertThat(body(http(anna, "limit", "1")).messages()).hasSize(1);
    assertThat(body(http(anna, "limit", "50")).messages()).hasSize(3);
  }

  // Снимок встречи с чатом конвертами -----------------------------------------------------------

  /** Встреча без чата: её создаёт страница, которая его не запечатывает. */
  Admission withoutChat() {
    return rooms.create(
        new Create(UUID.randomUUID(), "Планёрка", "Анна", false, null, null, null, null, true),
        Entrant.UNKNOWN.able(Set.of(dev.mikki.stream.access.ClientCaps.E2EE1)));
  }

  /** Каждый снимок — вход, чтение, лента, настройки — вместо переписки несёт её счёт. */
  @Test
  void theSnapshotOfAMeetingWithChatCarriesOnlyTheTally() {
    var anna = create(rooms, false);
    assertThat(anna.snapshot().chat()).isEqualTo(new RoomChat(0, null));
    assertThat(Json.tree(Json.write(anna.snapshot())).path("chat").toString())
        .isEqualTo("{\"count\":0,\"last\":null}");
    for (int i = 0; i < 3; i++) lying(anna, now.get() - i, "e1:PRIMETNOE" + i);
    var tally = new RoomChat(3, stored(anna).getFirst());

    var boris = enter(anna, "Борис");
    var room = anna.roomId();
    for (var snapshot :
        List.of(
            boris.snapshot(),
            rooms.snapshot(room, anna.credential()),
            rooms.snapshot(room, boris.credential()),
            rooms.replay(room, anna.credential(), -1).snapshot(),
            rooms.pass(room).replay(boris.credential(), -1).snapshot(),
            rooms.integrationSettings(room, anna.credential(), true),
            rooms.roomSettings(room, anna.credential(), new RoomSettings("Планёрка", true)))) {
      assertThat(snapshot.e2ee()).isEqualTo(2);
      assertThat(snapshot.messages()).isEmpty();
      assertThat(snapshot.chat()).isEqualTo(tally);
      assertThat(Json.write(snapshot)).doesNotContain("PRIMETNOE");
    }
    // Переписка на месте — и читается страницей.
    assertThat(ids(page(boris, null, 50))).isEqualTo(stored(anna));

    // Сколько сказано, из-за двери не видно: поля нет вовсе.
    var vera = enter(anna, "Вера");
    command(boris, "leave", null);
    for (var outside :
        List.of(
            vera.snapshot(),
            rooms.snapshot(room, vera.credential()),
            rooms.snapshot(room, boris.credential()))) {
      assertThat(outside.messages()).isEmpty();
      assertThat(Json.tree(Json.write(outside)).has("chat")).isFalse();
    }
    for (var who : List.of(vera, boris))
      assertThat(page(who, null, 50)).isEqualTo(new MessagePage(List.of(), null));
  }

  /** Счёт — той же переписки, что на страницах: вышедшее по сроку в него не идёт. */
  @Test
  void theTallyCountsWhatThePagesShow() {
    var anna = create(rooms, false);
    lying(anna, now.get() - config.retention().messages().toMillis(), "e1:OLD");
    var early = lying(anna, now.get(), "e1:EARLY");
    var kept = lying(anna, now.get() - 5, "e1:KEPT");
    jdbc.sql("UPDATE messages SET expires_at=? WHERE id=?").params(now.get(), early).update();
    assertThat(rooms.snapshot(anna.roomId(), anna.credential()).chat())
        .isEqualTo(new RoomChat(1, kept));
    assertThat(ids(page(anna, null, 50))).containsExactly(kept);
  }

  /** Снимок такой встречи одной длины и с одним сообщением, и с полным кольцом. */
  @Test
  void theSnapshotDoesNotGrowWithTheHistory() {
    var anna = create(rooms, false);
    lying(anna, now.get(), "e1:FIRST");
    int one = Json.write(rooms.snapshot(anna.roomId(), anna.credential())).length();
    for (int i = 1; i < 100; i++) lying(anna, now.get() - i, "A".repeat(32_771));
    var many = rooms.snapshot(anna.roomId(), anna.credential());
    assertThat(many.chat().count()).isEqualTo(100);
    assertThat(Json.write(many).length() - one).isEqualTo("100".length() - "1".length());
  }

  /** Остальным встречам снимок прежний: переписка в нём, а незнакомого поля нет. */
  @Test
  void otherMeetingsKeepTheirSnapshot() {
    var plain = open();
    var silent = withoutChat();
    assertThat(silent.snapshot().e2ee()).isEqualTo(1);
    for (var meeting : List.of(plain, silent)) {
      lying(meeting, now.get(), "Сказанное");
      var snapshot = rooms.snapshot(meeting.roomId(), meeting.credential());
      assertThat(snapshot.messages()).hasSize(1);
      assertThat(Json.tree(Json.write(snapshot)).has("chat")).isFalse();
      assertThat(Json.tree(Json.write(meeting.snapshot())).has("chat")).isFalse();
      assertThat(same(rooms, meeting)).isEqualTo(1);
    }
  }
}
