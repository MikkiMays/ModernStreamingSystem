package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Чат шифрованной встречи: сообщение приходит конвертом, и ядро хранит его, как прислали. История —
 * то же кольцо, но ограничена ещё и объёмом: конверт длиннее открытого текста, а снимок с ней
 * получает каждый входящий.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2ee-chat;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.chat.room-history-bytes=1048576",
      "stream.e2ee=optin"
    })
@ActiveProfiles("local")
@ExtendWith(OutputCaptureExtension.class)
class E2eeChatTest {
  /** Самый длинный конверт, какой ядро принимает. */
  static final int LONGEST = 32_771;

  @Autowired RoomService rooms;
  @Autowired JdbcClient jdbc;
  @Autowired StreamProperties config;
  @Autowired RequestGuard guard;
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

  /** Конверт ровно в столько знаков; двух одинаковых не бывает. */
  static String envelope(int length) {
    var head = "e1:%06d".formatted(number.incrementAndGet());
    return head + "A".repeat(length - head.length());
  }

  /** Встреча и её голоса: предел частоты чата — у каждого свой, и длинный разговор ведут многие. */
  final class Talk {
    final Admission anna;
    final List<Admission> voices = new ArrayList<>();
    private int turn;

    Talk(Admission host, int guests) {
      anna = host;
      voices.add(host);
      for (int i = 0; i < guests; i++) voices.add(join(rooms, host, "Гость " + i));
    }

    /** Сказать следующим голосом; часы идут, чтобы порядок сообщений был один. */
    void say(Command command) {
      now.incrementAndGet();
      var by = voices.get(turn++ % voices.size());
      rooms.command(by.roomId(), by.credential(), command);
    }

    String envelope(int length) {
      var envelope = E2eeChatTest.envelope(length);
      say(message(envelope, null));
      return envelope;
    }

    List<String> envelopes(int count, int length) {
      return IntStream.range(0, count).mapToObj(_ -> envelope(length)).toList();
    }

    List<String> stored() {
      return jdbc.sql("SELECT content FROM messages WHERE room_id=? ORDER BY created_at, id")
          .param(anna.roomId())
          .query(String.class)
          .list();
    }

    List<String> shown() {
      return rooms.snapshot(anna.roomId(), anna.credential()).messages().stream()
          .map(RoomState.Message::text)
          .toList();
    }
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

  ResultActions http(Admission by, Command command) throws Exception {
    return MockMvcBuilders.webAppContextSetup(web)
        .addFilters(guard)
        .build()
        .perform(
            post("/api/v1/rooms/" + by.roomId() + "/commands")
                .header("Authorization", "Bearer " + by.credential())
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(command)));
  }

  @Test
  void theLongestEnvelopeIsKeptAsItCame() throws Exception {
    var talk = new Talk(create(rooms, false), 0);
    long before = rooms.read(talk.anna.roomId()).sequence;
    var envelope = envelope(LONGEST);
    http(talk.anna, message(envelope, null)).andExpect(status().isOk());
    assertThat(talk.stored()).containsExactly(envelope);
    assertThat(talk.shown()).containsExactly(envelope);
    var replay = rooms.replay(talk.anna.roomId(), talk.anna.credential(), before);
    assertThat(replay.events())
        .singleElement()
        .satisfies(
            event -> {
              assertThat(event.type()).isEqualTo("message.created");
              assertThat(event.payload().message().text()).isEqualTo(envelope);
              assertThat(event.payload().message().participantId())
                  .isEqualTo(talk.anna.participantId());
            });
  }

  @Test
  void aLongerEnvelopeIsRefusedWithoutRepeatingIt(CapturedOutput output) throws Exception {
    var talk = new Talk(create(rooms, false), 0);
    for (var bad : List.of(envelope(LONGEST + 1), "e1:PRIMETNOE+", "e2:PRIMETNOE", "e1:"))
      http(talk.anna, message(bad, null))
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"))
          .andExpect(
              result ->
                  assertThat(result.getResponse().getContentAsString())
                      .doesNotContain("PRIMETNOE", "AAAA"));
    assertThat(talk.stored()).isEmpty();
    assertThat(output.getAll()).doesNotContain("PRIMETNOE", "AAAAAAAA");
  }

  /** Открытому тексту в шифрованной встрече — прежний отказ; пустому сообщению — тоже свой. */
  @Test
  void anEncryptedMeetingTakesOnlyAnEnvelope() {
    var talk = new Talk(create(rooms, false), 0);
    refused(409, "E2EE_CONTENT", () -> talk.say(message(null, "Открыто")));
    refused(400, "EMPTY_MESSAGE", () -> talk.say(message(null, null)));
    refused(400, "EMPTY_MESSAGE", () -> talk.say(message(null, "  ")));
    refused(400, "INVALID_COMMAND", () -> talk.say(message("e1:AAAA", "Открыто")));
    refused(400, "INVALID_COMMAND", () -> talk.say(message("e1:AAAA", "")));
    assertThat(talk.stored()).isEmpty();
  }

  @Test
  void anOpenMeetingTakesNoEnvelope() {
    var talk = new Talk(rooms.create(new Create(UUID.randomUUID(), "Открытая", "Анна", false)), 0);
    refused(400, "INVALID_COMMAND", () -> talk.say(message("e1:AAAA", null)));
    refused(400, "INVALID_COMMAND", () -> talk.say(message("e1:AAAA", "Открыто")));
    talk.say(message(null, "Открыто"));
    assertThat(talk.stored()).containsExactly("Открыто");
  }

  /** Частота — та же, что у открытого чата; одинаковых подряд конвертов честный клиент не шлёт. */
  @Test
  void envelopesAreCountedAsMessages() {
    var talk = new Talk(create(rooms, false), 0);
    var same = message("e1:AAAA", null);
    talk.say(same);
    refused(429, "CHAT_REPEAT", () -> talk.say(message("e1:AAAA", null)));
    for (int i = 1; i < config.abuse().perMember().chatMessages().count(); i++) talk.envelope(200);
    refused(429, "CHAT_RATE", () -> talk.envelope(200));
  }

  /** В расписке команды — отпечаток и ответ, а не конверт; в журнале приложения его нет вовсе. */
  @Test
  void theReceiptAndTheLogDoNotKeepTheEnvelope(CapturedOutput output) {
    var talk = new Talk(create(rooms, false), 0);
    var command = message("e1:PRIMETNOE", null);
    talk.say(command);
    talk.say(command);
    assertThat(talk.stored()).containsExactly("e1:PRIMETNOE");
    assertThat(jdbc.sql("SELECT * FROM command_receipts").query().listOfRows().toString())
        .doesNotContain("PRIMETNOE");
    assertThat(output.getAll()).doesNotContain("PRIMETNOE");
  }

  /**
   * Потолок объёма — 1 048 576: тридцать один конверт на пределе помещается, тридцать второй нет.
   */
  @Test
  void theRingIsBoundedInBytes() {
    var talk = new Talk(create(rooms, false), 4);
    var said = new ArrayList<>(talk.envelopes(31, LONGEST));
    assertThat(talk.stored()).containsExactlyElementsOf(said);
    assertThat(said.stream().mapToInt(String::length).sum()).isEqualTo(1_015_901);

    said.add(talk.envelope(LONGEST));
    assertThat(talk.stored()).containsExactlyElementsOf(said.subList(1, 32));

    said.add(talk.envelope(200));
    assertThat(talk.stored()).containsExactlyElementsOf(said.subList(1, 33));
    assertThat(talk.shown()).containsExactlyElementsOf(said.subList(1, 33));
  }

  /** Потолок включительно: конверт, с которым истории ровно 1 048 576, ещё никого не вытесняет. */
  @Test
  void theCeilingItselfFits() {
    var talk = new Talk(create(rooms, false), 4);
    var said = new ArrayList<>(talk.envelopes(31, LONGEST));
    said.add(talk.envelope(1_048_576 - 1_015_901));
    assertThat(talk.stored()).containsExactlyElementsOf(said);
    said.add(talk.envelope(LONGEST));
    assertThat(talk.stored()).containsExactlyElementsOf(said.subList(1, 33));
    said.add(talk.envelope(20));
    assertThat(talk.stored()).containsExactlyElementsOf(said.subList(2, 34));
  }

  /** Уходит ровно столько старейших, сколько нужно новому, — ни одним больше. */
  @Test
  void theOldestLeaveUntilTheNewOneFits() {
    var talk = new Talk(create(rooms, false), 4);
    var said = new ArrayList<>(talk.envelopes(40, 200));
    said.addAll(talk.envelopes(31, LONGEST));
    assertThat(talk.stored()).containsExactlyElementsOf(said);

    said.add(talk.envelope(LONGEST));
    assertThat(talk.stored()).containsExactlyElementsOf(said.subList(41, 72));
    assertThat(talk.shown()).containsExactlyElementsOf(said.subList(41, 72));
  }

  /** Сообщения, которые уже лежат в кольце: старше любого следующего, по порядку. */
  void lying(Admission meeting, int count, int length) {
    for (int i = 0; i < count; i++) {
      var head = "e1:%05d".formatted(i);
      jdbc.sql(
              "INSERT INTO messages(id,room_id,participant_id,display_name,content,created_at)"
                  + " VALUES(?,?,?,?,?,?)")
          .params(
              UUID.randomUUID().toString(),
              meeting.roomId(),
              meeting.participantId(),
              "Анна",
              head + "A".repeat(length - head.length()),
              now.get() - count + i)
          .update();
    }
  }

  /** Числу сообщений — прежний потолок: он и у шифрованной встречи вытесняет старейшее. */
  @Test
  void theRingIsStillBoundedInCount() {
    var talk = new Talk(create(rooms, false), 0);
    int cap = config.chat().roomHistory();
    lying(talk.anna, cap, 40);
    var last = talk.envelope(40);
    assertThat(talk.stored()).hasSize(cap).endsWith(last).noneMatch(m -> m.startsWith("e1:00000A"));
    assertThat(talk.stored().getFirst()).startsWith("e1:00001A");
  }

  /** Открытой встречи потолок объёма не касается: четыре мегабайта переписки остаются. */
  @Test
  void anOpenMeetingIsNotBoundedInBytes() {
    var open = rooms.create(new Create(UUID.randomUUID(), "Открытая", "Анна", false));
    var talk = new Talk(open, 0);
    int cap = config.chat().roomHistory();
    lying(open, cap - 1, 4000);
    talk.say(message(null, "П".repeat(4000)));
    assertThat(talk.stored()).hasSize(cap);
    assertThat(talk.stored().getFirst()).startsWith("e1:00000A");
    assertThat(talk.stored().stream().mapToInt(String::length).sum()).isEqualTo(cap * 4000);
    // А число — как прежде: следующее вытесняет одно.
    talk.say(message(null, "Ещё одно"));
    assertThat(talk.stored()).hasSize(cap).endsWith("Ещё одно");
    assertThat(talk.stored().getFirst()).startsWith("e1:00001A");
  }
}
