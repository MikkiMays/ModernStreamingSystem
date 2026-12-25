package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.mikki.stream.access.Blocks;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.Identity;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.access.ProofOfWork;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.api.BlockGuard;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.api.TelegramController;
import dev.mikki.stream.attachment.AttachmentService;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.event.ApplicationEvents;
import org.springframework.test.context.event.RecordApplicationEvents;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Встреча беседы Telegram в ядре (spec §10 пп. 1, 3): строки «встреча + личность → участник» и
 * флаги «закрыта местом» и «закреплена», которые ставит служба, и вход личностью — создать встречу
 * и войти в неё через службу (§7.2, §7.3).
 *
 * <p>Главное, что здесь проверяется, — срок жизни. Закреплённая встреча не удаляется, сколько бы ни
 * пустовала; открепили — она не уходит вместе с разговором, как несохранённая, а живёт обычный срок
 * сохранённой от последнего входа: личности, входившие в неё, держат её так же, как избранное.
 *
 * <p>Контекст — тот же, что у {@link RoomServiceTest}: Spring поднимает его один раз.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:rooms;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.event-history-limit=10",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
@RecordApplicationEvents
class TelegramRoomsTest {
  static final long DAY = 86_400_000L;

  @Autowired RoomService rooms;
  @Autowired MediaService media;
  @Autowired Lifecycle lifecycle;
  @Autowired StreamProperties config;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @Autowired RequestGuard requestGuard;
  @Autowired BlockGuard blockGuard;
  @Autowired ClientAddress address;
  @Autowired Secrets secrets;
  @Autowired Blocks blocks;
  @Autowired RateLimits limits;
  @Autowired RoomRepository repository;
  @Autowired FavoriteService favorites;
  @Autowired AttachmentService files;
  @Autowired ApplicationEvents published;
  @Autowired io.micrometer.core.instrument.MeterRegistry registry;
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
    // С фильтрами входа и блоков: охрана `/internal/*` и блоки владельца — их дело, а не ручки.
    mvc = MockMvcBuilders.webAppContextSetup(web).addFilters(requestGuard, blockGuard).build();
  }

  Admission host() {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча беседы", "Организатор", false));
  }

  void connected(Admission admission) {
    media.observe(
        admission.roomId(), Map.of(admission.participantId(), "PA_first"), now.incrementAndGet());
  }

  void leave(Admission admission) {
    rooms.command(
        admission.roomId(),
        admission.credential(),
        new Command(UUID.randomUUID(), "leave", null, null, 0));
  }

  /** Человек был на связи и ушёл; первый проход отмечает пустоту, второй по сроку закрывает. */
  void emptied(Admission... meetings) {
    for (var meeting : meetings) {
      connected(meeting);
      leave(meeting);
      lifecycle.sweepRoom(meeting.roomId());
    }
    now.addAndGet(config.emptyRoomSeconds() * 1000L);
    for (var meeting : meetings) lifecycle.sweepRoom(meeting.roomId());
  }

  String serviceKey() {
    return InternalKeys.service(config.internalSecret());
  }

  ResultActions flags(String roomId, String body, String serviceKey) throws Exception {
    var request =
        put("/internal/telegram/rooms/{id}/flags", roomId)
            .contentType(MediaType.APPLICATION_JSON)
            .content(body);
    if (serviceKey != null) request.header("X-Service-Secret", serviceKey);
    return mvc.perform(request);
  }

  ResultActions flags(String roomId, boolean placeLocked, boolean pinned) throws Exception {
    return flags(
        roomId, "{\"placeLocked\":%s,\"pinned\":%s}".formatted(placeLocked, pinned), serviceKey());
  }

  ResultActions info(String roomId) throws Exception {
    return mvc.perform(
            get("/internal/services/{id}", roomId).header("X-Service-Secret", serviceKey()))
        .andExpect(status().isOk());
  }

  /** Запись комнаты в базе как она есть — то, что прочтёт и прежний образ ядра после отката. */
  String stored(String roomId) {
    return jdbc.sql("SELECT state FROM rooms WHERE id=?")
        .param(roomId)
        .query(String.class)
        .single();
  }

  JsonNode storedTree(String roomId) {
    return Json.tree(stored(roomId));
  }

  boolean exists(String roomId) {
    return jdbc.sql("SELECT COUNT(*) FROM rooms WHERE id=?")
            .param(roomId)
            .query(Long.class)
            .single()
        > 0;
  }

  long lastSeenAt(String roomId) {
    return jdbc.sql("SELECT last_seen_at FROM rooms WHERE id=?")
        .param(roomId)
        .query(Long.class)
        .single();
  }

  /** Строку пишет вход личностью (задача 2); ядро хранит только хэш личности. */
  void enteredByIdentity(Admission member) {
    jdbc.sql(
            "INSERT INTO room_identities(identity_hash,room_id,member_id,linked_at,entered_at)"
                + " VALUES(?,?,?,?,?)")
        .params(
            hashOf("личность-из-теста"),
            member.roomId(),
            member.participantId(),
            now.get(),
            now.get())
        .update();
  }

  long identities(String roomId) {
    return jdbc.sql("SELECT COUNT(*) FROM room_identities WHERE room_id=?")
        .param(roomId)
        .query(Long.class)
        .single();
  }

  /**
   * Флаги, поставленные службой, видны ей же в {@code GET /internal/services/{id}}. Закрепление
   * ставит отметку один раз: служба повторяет флаги при каждой привязке, и повтор время не
   * сдвигает. Снятые флаги не оставляют в записи комнаты ничего — она пишется ровно как до них.
   */
  @Test
  void flagsRoundTrip() throws Exception {
    var host = host();
    info(host.roomId())
        .andExpect(jsonPath("$.placeLocked").value(false))
        .andExpect(jsonPath("$.pinned").value(false));

    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    long pinnedAt = now.get();
    info(host.roomId())
        .andExpect(jsonPath("$.placeLocked").value(true))
        .andExpect(jsonPath("$.pinned").value(true));
    assertThat(storedTree(host.roomId()).path("placeLocked").asBoolean()).isTrue();
    assertThat(storedTree(host.roomId()).path("pinnedAt").asLong()).isEqualTo(pinnedAt);

    now.addAndGet(DAY);
    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    assertThat(storedTree(host.roomId()).path("pinnedAt").asLong()).isEqualTo(pinnedAt);

    // По отдельности: закрыта местом, но не закреплена.
    flags(host.roomId(), true, false).andExpect(status().isNoContent());
    info(host.roomId())
        .andExpect(jsonPath("$.placeLocked").value(true))
        .andExpect(jsonPath("$.pinned").value(false));
    assertThat(storedTree(host.roomId()).has("pinnedAt")).isFalse();

    flags(host.roomId(), false, false).andExpect(status().isNoContent());
    info(host.roomId())
        .andExpect(jsonPath("$.placeLocked").value(false))
        .andExpect(jsonPath("$.pinned").value(false));
    assertThat(storedTree(host.roomId()).has("placeLocked")).isFalse();
    assertThat(storedTree(host.roomId()).has("pinnedAt")).isFalse();

    // Закрепить заново — новая отметка: это новое закрепление, а не повтор.
    flags(host.roomId(), false, true).andExpect(status().isNoContent());
    assertThat(storedTree(host.roomId()).path("pinnedAt").asLong()).isEqualTo(now.get());

    // Комнаты нет — как у соседних внутренних вызовов.
    flags(UUID.randomUUID().toString(), true, true)
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));

    // Пропущенный флаг — отказ, а не «снять»: молча снятый закреп отдал бы встречу уборке.
    flags(host.roomId(), "{\"placeLocked\":true}", serviceKey())
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    info(host.roomId()).andExpect(jsonPath("$.pinned").value(true));
  }

  /**
   * Флаги ставит только служба своим ключом (A14) — как {@code /internal/services}: ни без
   * заголовка, ни с самим секретом вместо ключа, ни с чужим ключом.
   */
  @Test
  void flagsNeedServiceKey() throws Exception {
    var host = host();
    var body = "{\"placeLocked\":true,\"pinned\":true}";
    flags(host.roomId(), body, null).andExpect(status().isForbidden());
    flags(host.roomId(), body, config.internalSecret()).andExpect(status().isForbidden());
    flags(host.roomId(), body, "x".repeat(43)).andExpect(status().isForbidden());
    assertThat(storedTree(host.roomId()).has("placeLocked")).isFalse();
    assertThat(storedTree(host.roomId()).has("pinnedAt")).isFalse();

    flags(host.roomId(), body, serviceKey()).andExpect(status().isNoContent());
  }

  /**
   * Привязанная к беседе встреча пустует месяц — и остаётся (spec §10 п. 3). Рядом такая же, но не
   * закреплённая и никем не сохранённая: она уходит тем же проходом, который её закрывает, — значит
   * уборка здесь действительно прошла, а не промолчала.
   */
  @Test
  void pinnedRoomSurvivesRetention() throws Exception {
    var pinned = host();
    var plain = host();
    flags(pinned.roomId(), true, true).andExpect(status().isNoContent());
    emptied(pinned, plain);
    assertThat(exists(plain.roomId())).isFalse();
    assertThat(rooms.read(pinned.roomId()).closedAt).isNotNull();

    now.addAndGet(30 * DAY);
    lifecycle.sweepRoom(pinned.roomId());
    assertThat(now.get() - lastSeenAt(pinned.roomId())).isGreaterThanOrEqualTo(30 * DAY);
    assertThat(exists(pinned.roomId())).isTrue();
    info(pinned.roomId()).andExpect(jsonPath("$.pinned").value(true));
  }

  /**
   * Место отвязали — встреча больше не закреплена, но в неё входили личностью Telegram: она живёт
   * обычный срок сохранённой ({@code stream.retention.saved-room}) — отвязка засчитывается как
   * последний вход, — а не уходит сразу, как несохранённая. Удаление уносит и строки личностей.
   */
  @Test
  void unpinnedTelegramRoomKeepsSevenDays() throws Exception {
    var host = host();
    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    enteredByIdentity(host);
    emptied(host);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();

    flags(host.roomId(), false, false).andExpect(status().isNoContent());
    lifecycle.sweepRoom(host.roomId());
    assertThat(exists(host.roomId())).isTrue();

    long seen = lastSeenAt(host.roomId());
    long kept = config.retention().savedRoom().toMillis();
    now.set(seen + kept - DAY);
    lifecycle.sweepRoom(host.roomId());
    assertThat(exists(host.roomId())).isTrue();

    now.set(seen + kept);
    lifecycle.sweepRoom(host.roomId());
    assertThat(exists(host.roomId())).isFalse();
    assertThat(identities(host.roomId())).isZero();
  }

  /**
   * Встреча была закреплена и месяц пустовала — отвязка не отдаёт её уборке тем же проходом: срок
   * сохранённой считается от отвязки (Ruling 6). Повторное «не закреплена» срок не сдвигает — иначе
   * служба, повторяя флаги, держала бы встречу вечно.
   */
  @Test
  void unpinningStartsTheSevenDaysOver() throws Exception {
    var host = host();
    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    enteredByIdentity(host);
    emptied(host);
    now.addAndGet(30 * DAY);
    lifecycle.sweepRoom(host.roomId());
    assertThat(now.get() - lastSeenAt(host.roomId())).isGreaterThanOrEqualTo(30 * DAY);

    long unpinned = now.get();
    flags(host.roomId(), false, false).andExpect(status().isNoContent());
    assertThat(lastSeenAt(host.roomId())).isEqualTo(unpinned);
    lifecycle.sweepRoom(host.roomId());
    assertThat(exists(host.roomId())).isTrue();

    now.addAndGet(3 * DAY);
    flags(host.roomId(), false, false).andExpect(status().isNoContent());
    assertThat(lastSeenAt(host.roomId())).isEqualTo(unpinned);

    long kept = config.retention().savedRoom().toMillis();
    now.set(unpinned + kept - 1);
    lifecycle.sweepRoom(host.roomId());
    assertThat(exists(host.roomId())).isTrue();

    now.set(unpinned + kept);
    lifecycle.sweepRoom(host.roomId());
    assertThat(exists(host.roomId())).isFalse();
  }

  /**
   * Откат образа ядра (скилл {@code cord-server-tests}): комната без флагов пишется ровно как до
   * них — новых ключей в записи нет; запись прежнего образа читается и пишется обратно без
   * изменений; флаги лежат в самой комнате, где прежний образ неизвестное пропускает, и новым
   * образом читаются без потерь. То же у «кто сидел в момент закрытия» ({@code closedWith}, шаг
   * 3.1): запись без него читается, пустое в запись не попадает, записанное переживает чтение. И у
   * пометки участника ({@code via}, шаг 4а): участник без неё читается, {@code null} в запись не
   * попадает, а помеченный — в участнике, где прежний образ неизвестное пропускает, — переживает
   * чтение.
   */
  @Test
  void oldImageReadsRoom() throws Exception {
    var host = host();
    var before = stored(host.roomId());
    assertThat(Json.tree(before).has("placeLocked")).isFalse();
    assertThat(Json.tree(before).has("pinnedAt")).isFalse();
    assertThat(Json.tree(before).has("closedWith")).isFalse();
    assertThat(Json.tree(before).path("members").path(host.participantId()).has("via")).isFalse();
    assertThat(Json.read(before, RoomState.class).members.get(host.participantId()).via).isNull();
    assertThat(Json.tree(Json.write(Json.read(before, RoomState.class))))
        .isEqualTo(Json.tree(before));

    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    var flagged = stored(host.roomId());
    assertThat(RoomState.class.getAnnotation(JsonIgnoreProperties.class).ignoreUnknown()).isTrue();
    var again = Json.tree(Json.write(Json.read(flagged, RoomState.class)));
    assertThat(again.path("placeLocked").asBoolean()).isTrue();
    assertThat(again.path("pinnedAt").asLong()).isEqualTo(now.get());
    assertThat(again.has("closedWith")).isFalse();
    assertThat(again).isEqualTo(Json.tree(flagged));

    // Закрытая встреча беседы помнит сидевших; запись с ними читается и пишется обратно как есть.
    command(host, "close", null);
    var closed = stored(host.roomId());
    assertThat(Json.tree(closed).path("closedWith"))
        .extracting(JsonNode::asText)
        .containsExactly(host.participantId());
    assertThat(Json.tree(Json.write(Json.read(closed, RoomState.class))))
        .isEqualTo(Json.tree(closed));

    // Вошедший дверью беседы помечен в самом участнике; такая запись читается и пишется так же.
    var guest = admitted(enterAs(host().roomId(), identity(), true, PHOTO));
    var marked = stored(guest.roomId());
    assertThat(RoomState.Member.class.getAnnotation(JsonIgnoreProperties.class).ignoreUnknown())
        .isTrue();
    assertThat(Json.tree(marked).path("members").path(guest.participantId()).path("via").asText())
        .isEqualTo("telegram");
    assertThat(Json.tree(Json.write(Json.read(marked, RoomState.class))))
        .isEqualTo(Json.tree(marked));
  }

  // Вход личностью (задача 2) -----------------------------------------------------------------

  static final SecureRandom RANDOM = new SecureRandom();

  /** Личность человека — как её заводит служба: 32 случайных байта, base64url без дополнения. */
  static String identity() {
    var bytes = new byte[32];
    RANDOM.nextBytes(bytes);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  /** То, что ядро хранит вместо личности, — той же функцией, что у дверей службы. */
  static String hashOf(String identity) {
    return TelegramController.identityHash(identity);
  }

  /**
   * Адрес человека, который служба передаёт в {@code X-Real-IP}. У каждого теста свой: счётчики
   * пределов живут в памяти процесса и пережили бы соседний тест.
   */
  static String ip() {
    return "203.0." + RANDOM.nextInt(256) + "." + (1 + RANDOM.nextInt(254));
  }

  ResultActions telegram(
      org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder request,
      Map<String, Object> body,
      String ip)
      throws Exception {
    request
        .contentType(MediaType.APPLICATION_JSON)
        .content(Json.write(body))
        .header("X-Service-Secret", serviceKey())
        .header("X-Cord-Client", "telegram");
    if (ip != null) request.header("X-Real-IP", ip);
    return mvc.perform(request);
  }

  ResultActions createAs(String identity, String title, String ip, UUID commandId, String leave)
      throws Exception {
    return createAs(identity, title, ip, commandId, leave, Map.of());
  }

  /** {@code extra} — что служба кладёт в тело сверх обязательного: {@code avatar}, новое поле. */
  ResultActions createAs(
      String identity,
      String title,
      String ip,
      UUID commandId,
      String leave,
      Map<String, Object> extra)
      throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("commandId", commandId);
    body.put("identity", identity);
    body.put("title", title);
    body.put("name", "Организатор");
    if (leave != null) body.put("leave", leave);
    body.putAll(extra);
    return telegram(post("/internal/telegram/rooms"), body, ip);
  }

  ResultActions createAs(String identity, String title) throws Exception {
    return createAs(identity, title, ip(), UUID.randomUUID(), null);
  }

  /** Создать встречу человеком с фото: служба передаёт путь его картинки на своём домене. */
  ResultActions createAs(String identity, String title, String avatar) throws Exception {
    return createAs(identity, title, ip(), UUID.randomUUID(), null, Map.of("avatar", avatar));
  }

  ResultActions enterAs(
      String roomId, String identity, boolean admit, String ip, UUID commandId, String leave)
      throws Exception {
    return enterAs(roomId, identity, admit, ip, commandId, leave, Map.of());
  }

  ResultActions enterAs(
      String roomId,
      String identity,
      boolean admit,
      String ip,
      UUID commandId,
      String leave,
      Map<String, Object> extra)
      throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("commandId", commandId);
    body.put("identity", identity);
    body.put("name", "Участник беседы");
    if (leave != null) body.put("leave", leave);
    body.put("admit", admit);
    body.putAll(extra);
    return telegram(post("/internal/telegram/rooms/{id}/enter", roomId), body, ip);
  }

  ResultActions enterAs(String roomId, String identity, boolean admit) throws Exception {
    return enterAs(roomId, identity, admit, ip(), UUID.randomUUID(), null);
  }

  ResultActions enterAs(String roomId, String identity, boolean admit, String avatar)
      throws Exception {
    return enterAs(
        roomId, identity, admit, ip(), UUID.randomUUID(), null, Map.of("avatar", avatar));
  }

  static Admission admitted(ResultActions result) throws Exception {
    return Json.read(
        result
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString(StandardCharsets.UTF_8),
        Admission.class);
  }

  /** Участник, на которого указывает строка «встреча + личность». */
  Optional<String> linked(String identityHash, String roomId) {
    return jdbc.sql("SELECT member_id FROM room_identities WHERE identity_hash=? AND room_id=?")
        .params(identityHash, roomId)
        .query(String.class)
        .optional();
  }

  RoomState.Member member(Admission admission) {
    return rooms.read(admission.roomId()).members.get(admission.participantId());
  }

  void command(Admission by, String type, String target) {
    rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, null, target, 0));
  }

  /**
   * Довести строки участников встречи до предела в 500 давно ушедшими (двое суток назад): так
   * выглядит неделя большой беседы, где люди входят и выходят.
   */
  void crowd(String roomId) {
    var room = repository.get(roomId, false);
    while (room.members.size() < 500) {
      var gone = new RoomState.Member();
      gone.id = UUID.randomUUID().toString();
      gone.name = "Бывший";
      gone.status = RoomState.Status.LEFT;
      gone.joinedAt = now.get() - 2 * DAY;
      room.members.put(gone.id, gone);
    }
    repository.save(room, now.get());
  }

  static void refused(ThrowingRunnable call, int status, String code) {
    assertThatThrownBy(call::run)
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.status()).isEqualTo(status);
              assertThat(problem.code()).isEqualTo(code);
            });
  }

  interface ThrowingRunnable {
    void run() throws Exception;
  }

  /**
   * Админ создаёт встречу в Mini App (§7.3): создатель — участник-владелец, встреча без лобби,
   * закрыта местом и закреплена с момента создания, а личность админа связана с участником. Ядро
   * хранит только хэш личности — в комнате, строках и расписках её нет.
   */
  @Test
  void createByIdentity() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Встреча беседы"));
    var room = rooms.read(created.roomId());
    var creator = room.members.get(created.participantId());
    assertThat(creator.owner).isTrue();
    assertThat(creator.approved).isTrue();
    assertThat(creator.status).isEqualTo(RoomState.Status.JOINING);
    assertThat(room.title).isEqualTo("Встреча беседы");
    assertThat(room.approvalRequired).isFalse();
    assertThat(room.placeLocked).isTrue();
    assertThat(room.pinnedAt).isEqualTo(now.get());
    info(created.roomId())
        .andExpect(jsonPath("$.placeLocked").value(true))
        .andExpect(jsonPath("$.pinned").value(true));
    // Личность — профиль входящего: по её хэшу правило одной встречи, пределы и «кто создал».
    assertThat(room.createdBy).isEqualTo(hashOf(me));
    assertThat(room.profiles).containsEntry(created.participantId(), hashOf(me));
    assertThat(linked(hashOf(me), created.roomId())).contains(created.participantId());
    assertThat(identities(created.roomId())).isEqualTo(1);

    assertThat(stored(created.roomId())).doesNotContain(me);
    assertThat(
            jdbc.sql("SELECT scope || ' ' || fingerprint || ' ' || response FROM command_receipts")
                .query(String.class)
                .list())
        .isNotEmpty()
        .allSatisfy(receipt -> assertThat(receipt).doesNotContain(me));
  }

  /**
   * Тот же человек открывает Mini App на втором устройстве (Review Focus 3, Ruling 5): он входит
   * тем же участником — прежний сеанс заменён новым, как при возвращении из избранного, строка
   * личности переходит к новому сеансу, — и создатель остаётся создателем. Номер сеанса новый: он
   * отсекает поздние вызовы первого устройства, а человек во встрече один.
   */
  @Test
  void identityReentersSameMember() throws Exception {
    var me = identity();
    var first = admitted(createAs(me, "Встреча беседы"));
    var second = admitted(enterAs(first.roomId(), me, true));

    var room = rooms.read(first.roomId());
    assertThat(room.members.get(first.participantId()).replacedBy)
        .isEqualTo(second.participantId());
    assertThat(room.members.get(second.participantId()).owner).isTrue();
    assertThat(room.members.get(first.participantId()).owner).isFalse();
    assertThat(linked(hashOf(me), first.roomId())).contains(second.participantId());
    assertThat(second.snapshot().participants())
        .extracting(Participant::id)
        .containsExactly(second.participantId());

    // Первое устройство узнаёт, что его сеанс заменён.
    refused(
        () ->
            rooms.rejoin(
                first.roomId(), first.credential(), new Rejoin(UUID.randomUUID(), "Организатор")),
        409,
        "SESSION_REPLACED");

    // И третьим устройством — по-прежнему он, по-прежнему создатель.
    var third = admitted(enterAs(first.roomId(), me, true));
    assertThat(member(third).owner).isTrue();
    assertThat(
            rooms.read(first.roomId()).members.values().stream()
                .filter(m -> m.owner && m.occupiesSeat())
                .count())
        .isEqualTo(1);
    assertThat(identities(first.roomId())).isEqualTo(1);
  }

  /**
   * Членство в беседе — допуск (§7.2): у встречи «с подтверждением» участник беседы входит сразу,
   * без лобби, и «щит» перебора кодов его не держит. Исключённый ведущим участник беседы
   * возвращается через дверь беседы и снова сразу (Ruling 4).
   */
  @Test
  void admitBypassesLobby() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "С лобби", "Ведущий", true));
    var misses = config.abuse().server().codeMisses();
    for (int i = 0; i < misses.count(); i++) limits.hit("code-miss:server", misses);
    try {
      assertThat(rooms.shielded()).isTrue();
      var me = identity();
      var guest = admitted(enterAs(host.roomId(), me, true));
      assertThat(member(guest).approved).isTrue();
      assertThat(member(guest).status).isEqualTo(RoomState.Status.JOINING);
      assertThat(member(guest).owner).isFalse();
      assertThat(rooms.read(host.roomId()).waitingFrom).isEmpty();
      assertThat(linked(hashOf(me), host.roomId())).contains(guest.participantId());

      command(host, "participant.remove", guest.participantId());
      var back = admitted(enterAs(host.roomId(), me, true));
      assertThat(member(back).approved).isTrue();
      assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    } finally {
      rooms.forgetCodeMisses();
    }
  }

  /**
   * Встреча не беседы (или вход без допуска): незнакомая личность нового участника не создаёт —
   * {@code 403 IDENTITY_UNKNOWN}, ни участника, ни строки. Нет встречи — {@code 404}.
   */
  @Test
  void unknownIdentityWithoutAdmit() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "Обычная встреча", "Ведущий", false));
    var stranger = identity();
    enterAs(host.roomId(), stranger, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    assertThat(rooms.read(host.roomId()).members).hasSize(1);
    assertThat(linked(hashOf(stranger), host.roomId())).isEmpty();

    enterAs(UUID.randomUUID().toString(), stranger, true)
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));
  }

  /**
   * Встреча закрыта (пусто 60 с) — открывается входом через службу (§7.10): и тем, кто в ней был
   * (создатель остаётся создателем), и новым участником беседы. Закрытую владельцем сервера — нет,
   * пока не вышел его срок, как из избранного.
   */
  @Test
  void enterReopensClosedRoom() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Встреча беседы"));
    command(created, "close", null);
    assertThat(rooms.read(created.roomId()).closedAt).isNotNull();

    now.addAndGet(DAY);
    var back = admitted(enterAs(created.roomId(), me, true));
    var room = rooms.read(created.roomId());
    assertThat(room.closedAt).isNull();
    assertThat(room.openedAt).isEqualTo(now.get());
    assertThat(member(back).owner).isTrue();

    command(back, "close", null);
    now.addAndGet(DAY);
    var guest = admitted(enterAs(created.roomId(), identity(), true));
    assertThat(rooms.read(created.roomId()).closedAt).isNull();
    assertThat(member(guest).owner).isFalse();

    var again = admitted(enterAs(created.roomId(), me, true));
    assertThat(member(again).owner).isTrue();
    command(again, "close", null);
    var closed = repository.get(created.roomId(), false);
    closed.closedByServer = now.get() + DAY;
    repository.save(closed, now.get());
    enterAs(created.roomId(), me, true)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("CLOSED_BY_SERVER"));
    enterAs(created.roomId(), identity(), true)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("CLOSED_BY_SERVER"));
    assertThat(rooms.read(created.roomId()).closedAt).isNotNull();
  }

  /**
   * Человек уже в другой встрече (§7.10, T52 на личность): вход и создание отвечают {@code 409
   * ALREADY_IN_MEETING} с той встречей; с {@code leave} — «Выйти оттуда и войти сюда» одним
   * запросом.
   */
  @Test
  void oneMeetingPerIdentity() throws Exception {
    var me = identity();
    var mine = admitted(createAs(me, "Первая беседа"));
    var other = rooms.create(new Create(UUID.randomUUID(), "Вторая встреча", "Хозяин", false));

    enterAs(other.roomId(), me, true)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("ALREADY_IN_MEETING"))
        .andExpect(jsonPath("$.roomId").value(mine.roomId()))
        .andExpect(jsonPath("$.title").value("Первая беседа"));
    createAs(me, "Третья беседа")
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("ALREADY_IN_MEETING"));
    assertThat(rooms.read(other.roomId()).members).hasSize(1);

    var moved = admitted(enterAs(other.roomId(), me, true, ip(), UUID.randomUUID(), mine.roomId()));
    assertThat(member(mine).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(moved).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * {@code X-Real-IP} — адрес человека, только если запрос доказал себя: шлюз — секретом, служба —
   * своим ключом. Без ключа заголовок ничего не значит, и пределы считаются по сокету; с ключом
   * службы — по адресу человека: встречи одного адреса упираются в его предел, соседний адрес
   * свободен, а встреча помнит, откуда создана.
   */
  @Test
  void realIpOnlyWithServiceKey() throws Exception {
    var request = new MockHttpServletRequest();
    request.setRemoteAddr("127.0.0.1");
    request.addHeader("X-Real-IP", "203.0.113.9");
    assertThat(address.of(request)).isEqualTo("127.0.0.1");
    assertThat(address.entrant(request)).isEqualTo("127.0.0.1");
    assertThat(address.ip(request)).isEqualTo("127.0.0.1");
    request.addHeader("X-Service-Secret", config.internalSecret());
    assertThat(address.of(request)).isEqualTo("127.0.0.1");
    request.removeHeader("X-Service-Secret");
    request.addHeader("X-Service-Secret", serviceKey());
    assertThat(address.of(request)).isEqualTo("203.0.113.9");
    assertThat(address.entrant(request)).isEqualTo("203.0.113.9");
    assertThat(address.ip(request)).isEqualTo("203.0.113.9");

    var v6 = new MockHttpServletRequest();
    v6.setRemoteAddr("127.0.0.1");
    v6.addHeader("X-Service-Secret", serviceKey());
    // Служба без адреса человека — как раньше: людских пределов у неё нет.
    assertThat(address.entrant(v6)).isNull();
    assertThat(address.ip(v6)).isNull();
    v6.addHeader("X-Real-IP", "2001:db8:0:0:1::5");
    assertThat(address.of(v6)).isEqualTo("2001:db8:0:0::/64");
    assertThat(address.ip(v6)).isEqualTo("2001:db8:0:0:1:0:0:5");

    var crowded = ip();
    var limit = config.abuse().perIp().openRooms();
    Admission last = null;
    for (int i = 0; i < limit; i++)
      last = admitted(createAs(identity(), "Встреча " + i, crowded, UUID.randomUUID(), null));
    assertThat(rooms.read(last.roomId()).createdFrom).isEqualTo(secrets.address(crowded));
    createAs(identity(), "Лишняя", crowded, UUID.randomUUID(), null)
        .andExpect(status().isTooManyRequests())
        .andExpect(jsonPath("$.code").value("OPEN_ROOMS"));
    admitted(createAs(identity(), "Соседняя", ip(), UUID.randomUUID(), null));
  }

  /**
   * Служба повторяет запрос после обрыва тем же {@code commandId} — и получает тот же ответ: ту же
   * встречу, того же участника, тот же пропуск. Расписка — на встречу и хэш личности; тот же номер
   * с другим телом — отказ, как у соседних дверей.
   */
  @Test
  void sameCommandIdSameAdmission() throws Exception {
    var me = identity();
    var create = UUID.randomUUID();
    var from = ip();
    var first = admitted(createAs(me, "Встреча беседы", from, create, null));
    var again = admitted(createAs(me, "Встреча беседы", from, create, null));
    assertThat(again.roomId()).isEqualTo(first.roomId());
    assertThat(again.participantId()).isEqualTo(first.participantId());
    assertThat(again.credential()).isEqualTo(first.credential());
    assertThat(jdbc.sql("SELECT COUNT(*) FROM rooms").query(Long.class).single()).isEqualTo(1);

    var guest = identity();
    var enter = UUID.randomUUID();
    var in = admitted(enterAs(first.roomId(), guest, true, ip(), enter, null));
    var repeat = admitted(enterAs(first.roomId(), guest, true, ip(), enter, null));
    assertThat(repeat.participantId()).isEqualTo(in.participantId());
    assertThat(repeat.credential()).isEqualTo(in.credential());
    assertThat(rooms.read(first.roomId()).members).hasSize(2);
    assertThat(jdbc.sql("SELECT scope FROM command_receipts").query(String.class).list())
        .contains("identity:" + first.roomId() + ":" + hashOf(guest));

    enterAs(first.roomId(), guest, false, ip(), enter, null)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("COMMAND_REUSED"));
  }

  /**
   * Больше 500 людей во встрече за неделю (§7.10): у предела строк участников ядро чистит давно
   * ушедших — но участника, которым личность входила меньше недели назад, оставляет, как участника
   * из избранного: иначе участник беседы, заходивший вчера, вернулся бы чужим. Через неделю без
   * входа его строку можно убрать — и тогда личность без допуска встречи не знакома, а с допуском
   * входит новым участником.
   */
  @Test
  void rowLimitKeepsRecentIdentities() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "Большая беседа", "Ведущий", false));
    var code = rooms.read(host.roomId()).code;
    var me = identity();
    var mine = admitted(enterAs(host.roomId(), me, true));
    leave(mine);
    var passer = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Прохожий"));
    leave(passer);

    now.addAndGet(2 * DAY);
    crowd(host.roomId());
    rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Новый"));
    var room = rooms.read(host.roomId());
    assertThat(room.members)
        .containsKey(mine.participantId())
        .doesNotContainKey(passer.participantId());

    now.addAndGet(6 * DAY);
    crowd(host.roomId());
    rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Ещё один"));
    assertThat(rooms.read(host.roomId()).members).doesNotContainKey(mine.participantId());
    enterAs(host.roomId(), me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    var fresh = admitted(enterAs(host.roomId(), me, true));
    assertThat(linked(hashOf(me), host.roomId())).contains(fresh.participantId());
    assertThat(identities(host.roomId())).isEqualTo(1);
  }

  /**
   * Возврат личности не копит строки участников (SEC-003): сколько бы раз человек беседы ни входил,
   * во встрече у него две строки — действующая и только что сменённая. Сменённая остаётся, чтобы
   * прежнее устройство узнало, что его сеанс заменён; сеансы старше неё уходят вместе со своими
   * профилями, и их пропуск больше ничего не открывает.
   */
  @Test
  void identityReturnsDoNotPileRows() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var roomId = created.roomId();
    var me = identity();
    var entries = new ArrayList<Admission>();
    entries.add(admitted(enterAs(roomId, me, true)));
    for (int i = 1; i < 6; i++) entries.add(admitted(enterAs(roomId, me, true)));

    var room = rooms.read(roomId);
    assertThat(room.members.keySet())
        .containsExactlyInAnyOrder(
            created.participantId(),
            entries.get(4).participantId(),
            entries.get(5).participantId());
    assertThat(room.members.get(entries.get(4).participantId()).replacedBy)
        .isEqualTo(entries.get(5).participantId());
    assertThat(room.members.get(entries.get(5).participantId()).replacedBy).isNull();
    assertThat(room.profiles.keySet()).isEqualTo(room.members.keySet());
    assertThat(linked(hashOf(me), roomId)).contains(entries.get(5).participantId());

    refused(
        () ->
            rooms.rejoin(
                roomId,
                entries.get(4).credential(),
                new Rejoin(UUID.randomUUID(), "Участник беседы")),
        409,
        "SESSION_REPLACED");
    refused(
        () ->
            rooms.rejoin(
                roomId,
                entries.get(0).credential(),
                new Rejoin(UUID.randomUUID(), "Участник беседы")),
        403,
        "FORBIDDEN");
  }

  /**
   * Один человек не упирает встречу в предел строк (SEC-003, M5): 510 входов одной личности — это
   * один участник, и следующий человек беседы входит, а не получает {@code 429 SESSION_LIMIT}.
   */
  @Test
  void oneMemberCannotExhaustRowLimit() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var roomId = created.roomId();
    var me = new Entrant(hashOf(identity()), null, null);
    for (int i = 0; i < 510; i++)
      rooms.enterByIdentity(
          roomId,
          new Rejoin(UUID.randomUUID(), "Участник беседы"),
          true,
          new RoomService.Look("telegram", null),
          me);

    var other = admitted(enterAs(roomId, identity(), true));
    var room = rooms.read(roomId);
    assertThat(room.members).containsKey(other.participantId());
    assertThat(room.members.size()).isLessThanOrEqualTo(5);
  }

  /**
   * Строка создателя не вычищается никогда (M6): создатель, не заходивший больше недели, остаётся
   * во встрече и у предела строк — и возвращается создателем, а не чужим или рядовым участником.
   */
  @Test
  void rowLimitNeverDropsOwner() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Встреча беседы"));
    var roomId = created.roomId();
    leave(created);

    now.addAndGet(8 * DAY);
    crowd(roomId);
    admitted(enterAs(roomId, identity(), true));
    var room = rooms.read(roomId);
    assertThat(room.members).containsKey(created.participantId()).hasSizeLessThan(500);

    var back = admitted(enterAs(roomId, me, true));
    assertThat(member(back).owner).isTrue();
  }

  /**
   * Сменённые строки у предела уходят сразу, не дожидаясь суток (SEC-003): в обычной встрече гость
   * сотни раз возвращается по пропуску в пределах часа — встреча не закрывается ни для него, ни для
   * нового человека с кодом, а действующая строка гостя цела.
   */
  @Test
  void rowLimitDropsReplacedRowsAtOnce() {
    var host = rooms.create(new Create(UUID.randomUUID(), "Обычная встреча", "Ведущий", false));
    var roomId = host.roomId();
    var code = rooms.read(roomId).code;
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Гость"));
    for (int i = 0; i < 499; i++) {
      now.addAndGet(5_000);
      guest = rooms.rejoin(roomId, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));
    }

    var fresh = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Новый"));
    var room = rooms.read(roomId);
    assertThat(room.members)
        .containsKeys(host.participantId(), guest.participantId(), fresh.participantId())
        .hasSizeLessThan(500);
    assertThat(member(guest).replacedBy).isNull();
    assertThat(member(guest).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * Двери личности — только службе (ключ службы, как у флагов) и только с настоящей личностью;
   * блоки владельца стоят и у них: по адресу человека из {@code X-Real-IP} и по личности — профилю
   * входящего.
   */
  @Test
  void identityDoorsAreGuarded() throws Exception {
    var body =
        Json.write(
            Map.of(
                "commandId",
                UUID.randomUUID(),
                "identity",
                identity(),
                "title",
                "Встреча",
                "name",
                "Организатор"));
    mvc.perform(
            post("/internal/telegram/rooms").contentType(MediaType.APPLICATION_JSON).content(body))
        .andExpect(status().isForbidden());
    mvc.perform(
            post("/internal/telegram/rooms")
                .contentType(MediaType.APPLICATION_JSON)
                .content(body)
                .header("X-Service-Secret", config.internalSecret()))
        .andExpect(status().isForbidden());
    createAs("не-личность", "Встреча", ip(), UUID.randomUUID(), null)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    assertThat(jdbc.sql("SELECT COUNT(*) FROM rooms").query(Long.class).single()).isZero();

    var host = rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
    var blocked = ip();
    var byAddress =
        blocks.block(Blocks.IP, secrets.address(blocked), Duration.ofHours(1), "проверка", "admin");
    var me = identity();
    var byIdentity =
        blocks.block(Blocks.PROFILE, hashOf(me), Duration.ofHours(1), "проверка", "admin");
    try {
      createAs(identity(), "Встреча", blocked, UUID.randomUUID(), null)
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("BLOCKED"));
      enterAs(host.roomId(), identity(), true, blocked, UUID.randomUUID(), null)
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("BLOCKED"));
      createAs(me, "Встреча")
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("BLOCKED"));
      enterAs(host.roomId(), me, true)
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("BLOCKED"));
      assertThat(rooms.read(host.roomId()).members).hasSize(1);
    } finally {
      blocks.lift(byAddress.id());
      blocks.lift(byIdentity.id());
    }
  }

  /**
   * Двери личности за шлюзом (SEC-005): секрет шлюза — заявление «пришло через нашу дверь», а не «я
   * служба», и шлюз ставит его на каждый запрос браузера. Один он дверей личности не открывает — ни
   * прямым путём, ни записью, которую Spring ведёт в ту же ручку (буква %-кодом, параметр сегмента
   * {@code ;}). Ключ службы рядом с ним — открывает; соседние {@code /internal/services} шлюз
   * открывает, как раньше.
   */
  @Test
  void identityDoorsNeedServiceKeyBehindGateway() throws Exception {
    var host = host();
    var flagsBody = Map.<String, Object>of("placeLocked", true, "pinned", true);
    var created = new LinkedHashMap<String, Object>();
    created.put("commandId", UUID.randomUUID());
    created.put("identity", identity());
    created.put("title", "Встреча за шлюзом");
    created.put("name", "Организатор");
    var entered = new LinkedHashMap<String, Object>();
    entered.put("commandId", UUID.randomUUID());
    entered.put("identity", identity());
    entered.put("name", "Участник беседы");
    entered.put("admit", true);

    behindGateway(put("/internal/telegram/rooms/{id}/flags", host.roomId()), flagsBody, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/rooms"), created, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/rooms/{id}/enter", host.roomId()), entered, false)
        .andExpect(status().isForbidden());
    // Двери хаба (шаг 5): кто сидит во встречах и «забыть личность» — тоже только ключу службы.
    var asked = Map.<String, Object>of("rooms", List.of(host.roomId()));
    var forgotten = Map.<String, Object>of("identity", identity());
    behindGateway(post("/internal/telegram/presence"), asked, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/identities/forget"), forgotten, false)
        .andExpect(status().isForbidden());
    var spellings =
        List.of(
            "/internal/%74elegram/rooms/" + host.roomId() + "/flags",
            "/internal/telegram;v=1/rooms/" + host.roomId() + "/flags");
    for (var spelling : spellings)
      behindGateway(put(java.net.URI.create(spelling)), flagsBody, false)
          .andExpect(status().isForbidden());
    assertThat(storedTree(host.roomId()).has("placeLocked")).isFalse();
    assertThat(rooms.read(host.roomId()).members).hasSize(1);
    assertThat(jdbc.sql("SELECT COUNT(*) FROM rooms").query(Long.class).single()).isOne();

    behindGateway(put("/internal/telegram/rooms/{id}/flags", host.roomId()), flagsBody, true)
        .andExpect(status().isNoContent());
    // Те же записи с ключом службы доходят до ручки: Spring и правда ведёт их туда, значит, 403
    // выше
    // дала охрана, а не пропавший маршрут (`RoutedPath` совпадает с маршрутом Spring).
    for (var spelling : spellings)
      behindGateway(put(java.net.URI.create(spelling)), flagsBody, true)
          .andExpect(status().isNoContent());
    var place = admitted(behindGateway(post("/internal/telegram/rooms"), created, true));
    admitted(
        behindGateway(post("/internal/telegram/rooms/{id}/enter", place.roomId()), entered, true));
    assertThat(rooms.read(place.roomId()).members).hasSize(2);
    behindGateway(post("/internal/telegram/presence"), asked, true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].roomId").value(host.roomId()));
    behindGateway(post("/internal/telegram/identities/forget"), forgotten, true)
        .andExpect(status().isNoContent());
    // Сто встреч на снимок — предел запроса: сто первая — отказ, а не молчаливый обрез.
    var many = new ArrayList<String>();
    for (int i = 0; i < 101; i++) many.add(UUID.randomUUID().toString());
    behindGateway(post("/internal/telegram/presence"), Map.of("rooms", many), true)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    behindGateway(post("/internal/telegram/presence"), Map.of("rooms", many.subList(0, 100)), true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(100));

    mvc.perform(
            get("/internal/services/{id}", host.roomId())
                .header("X-Internal-Secret", config.internalSecret()))
        .andExpect(status().isOk());
  }

  /**
   * Запрос, как его донёс бы шлюз: его секрет и адрес человека; ключ службы — только если {@code
   * serviceKey}.
   */
  ResultActions behindGateway(
      MockHttpServletRequestBuilder request, Map<String, Object> body, boolean serviceKey)
      throws Exception {
    request
        .contentType(MediaType.APPLICATION_JSON)
        .content(Json.write(body))
        .header("X-Internal-Secret", config.internalSecret())
        .header("X-Real-IP", ip())
        .header("X-Cord-Client", "telegram");
    if (serviceKey) request.header("X-Service-Secret", serviceKey());
    return mvc.perform(request);
  }

  // Круг исправлений 1 ------------------------------------------------------------------------

  /**
   * Одна встреча на личность и через публичный возврат (T52): человек ушёл из встречи А во встречу
   * Б входом личностью, а старый пропуск А остался у Mini App. Возврат по нему без {@code
   * X-Cord-Profile} — как у Mini App — не возвращает его в А, пока он в Б: {@code 409
   * ALREADY_IN_MEETING} с Б; с согласием выйти оттуда ({@code X-Cord-Leave}) — переход.
   *
   * <p>А — обычная встреча Cord, в которую человек вошёл личностью: во встречу беседы по пропуску
   * не возвращается никто, и её создатель тоже ({@link
   * #founderOfPlaceMeetingReturnsOnlyThroughService}).
   */
  @Test
  void rejoinKeepsOneMeetingPerIdentity() throws Exception {
    var me = identity();
    var a = admitted(enterAs(host().roomId(), me, true));
    var b = rooms.create(new Create(UUID.randomUUID(), "Встреча Б", "Хозяин", false));
    var inB = admitted(enterAs(b.roomId(), me, true, ip(), UUID.randomUUID(), a.roomId()));
    assertThat(member(a).status).isEqualTo(RoomState.Status.LEFT);

    var noProfile = new Entrant(null, null, ip());
    assertThatThrownBy(
            () ->
                rooms.rejoin(
                    a.roomId(),
                    a.credential(),
                    new Rejoin(UUID.randomUUID(), "Участник беседы"),
                    noProfile))
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.code()).isEqualTo("ALREADY_IN_MEETING");
              assertThat(problem.properties()).containsEntry("roomId", b.roomId());
            });
    assertThat(member(inB).status).isEqualTo(RoomState.Status.JOINING);

    var back =
        rooms.rejoin(
            a.roomId(),
            a.credential(),
            new Rejoin(UUID.randomUUID(), "Участник беседы"),
            new Entrant(null, b.roomId(), ip()));
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(inB).status).isEqualTo(RoomState.Status.LEFT);
    // Вернувшийся остался личностью: правило и дальше стоит на ней.
    assertThat(rooms.read(a.roomId()).profiles).containsEntry(back.participantId(), hashOf(me));
  }

  /**
   * Повтор того же запроса — тот же ответ, даже если первая попытка взяла последний слот: часа
   * встреч на профиль и минуты входов с адреса. Новая встреча после этого — уже отказ. Повтор входа
   * знакомой личности — тот же сеанс, а не третий.
   */
  @Test
  void repeatSurvivesSpentLimits() throws Exception {
    var me = identity();
    var from = ip();
    var hour = config.abuse().perProfile().roomsCreated();
    for (int i = 0; i < hour.count() - 1; i++) limits.hit("rooms:profile:" + hashOf(me), hour);
    var minute = config.abuse().perIp().admissions();
    for (int i = 0; i < minute.count() - 1; i++) limits.hit("admission:" + from, minute);

    var create = UUID.randomUUID();
    var first = admitted(createAs(me, "Последняя в этот час", from, create, null));
    var again = admitted(createAs(me, "Последняя в этот час", from, create, null));
    assertThat(again.roomId()).isEqualTo(first.roomId());
    assertThat(again.participantId()).isEqualTo(first.participantId());
    assertThat(again.credential()).isEqualTo(first.credential());
    createAs(me, "Ещё одна", ip(), UUID.randomUUID(), first.roomId())
        .andExpect(status().isTooManyRequests())
        .andExpect(jsonPath("$.code").value("ROOMS_PER_HOUR"));

    var back = ip();
    for (int i = 0; i < minute.count() - 1; i++) limits.hit("admission:" + back, minute);
    var enter = UUID.randomUUID();
    var in = admitted(enterAs(first.roomId(), me, true, back, enter, null));
    var repeat = admitted(enterAs(first.roomId(), me, true, back, enter, null));
    assertThat(repeat.participantId()).isEqualTo(in.participantId());
    assertThat(repeat.credential()).isEqualTo(in.credential());
    assertThat(member(in).replacedBy).isNull();
    assertThat(rooms.read(first.roomId()).members).hasSize(2);
  }

  /**
   * Встреча места не упирается в предел открытых встреч на профиль (Ruling 11): у админа две живые
   * встречи бесед — третью он создаёт. Обычное создание тем же профилем по-прежнему упирается в
   * предел: встречи мест в нём считаются, как и раньше.
   */
  @Test
  void placeRoomsIgnoreProfileOpenRooms() throws Exception {
    var me = identity();
    var a = admitted(createAs(me, "Беседа 1"));
    connected(admitted(enterAs(a.roomId(), identity(), true)));
    var b = admitted(createAs(me, "Беседа 2", ip(), UUID.randomUUID(), a.roomId()));
    connected(admitted(enterAs(b.roomId(), identity(), true)));
    assertThat(config.abuse().perProfile().openRooms()).isEqualTo(2);

    var c = admitted(createAs(me, "Беседа 3", ip(), UUID.randomUUID(), b.roomId()));
    assertThat(member(c).owner).isTrue();
    connected(admitted(enterAs(c.roomId(), identity(), true)));

    refused(
        () ->
            rooms.create(
                new Create(UUID.randomUUID(), "Обычная", "Хозяин", false),
                new Entrant(hashOf(me), c.roomId(), null)),
        429,
        "OPEN_ROOMS");
    assertThat(member(c).status).isEqualTo(RoomState.Status.JOINING);
  }

  // Встреча закрыта местом (задача 3) ----------------------------------------------------------

  static final String TELEGRAM_ONLY_TEXT = "Эта встреча открывается из беседы Telegram";

  /** Запрос браузера с адреса {@code ip}: публичные двери считают пределы по сокету. */
  static MockHttpServletRequestBuilder from(MockHttpServletRequestBuilder request, String ip) {
    return request.with(
        r -> {
          r.setRemoteAddr(ip);
          return r;
        });
  }

  /** То, что делает браузер перед входом по коду: берёт задачу «не бот» и решает её (E11-B). */
  String proof(String ip) throws Exception {
    var body =
        mvc.perform(from(get("/api/v1/proof").param("for", "code"), ip))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString();
    return ProofOfWorkTest.solve(Json.read(body, ProofOfWork.Challenge.class));
  }

  /** Вход по коду через публичную дверь, как у постороннего в браузере. */
  MockHttpServletResponse byCode(String code, String ip) throws Exception {
    return mvc.perform(
            from(post("/api/v1/rooms/join-by-code"), ip)
                .contentType(MediaType.APPLICATION_JSON)
                .header(ProofOfWork.HEADER, proof(ip))
                .content(
                    Json.write(
                        Map.of(
                            "commandId", UUID.randomUUID(), "code", code, "name", "Посторонний"))))
        .andReturn()
        .getResponse();
  }

  /** Код, которого точно нет ни у одной встречи. */
  String unusedCode() {
    String code;
    do {
      code = String.format(Locale.ROOT, "%09d", RANDOM.nextInt(1_000_000_000));
    } while (jdbc.sql("SELECT COUNT(*) FROM rooms WHERE room_code=?")
            .param(code)
            .query(Long.class)
            .single()
        > 0);
    return code;
  }

  long codeMisses(String ip) {
    return limits.count("code-miss:" + ip, config.abuse().perIp().codeMisses());
  }

  /**
   * Встреча беседы не открывается приглашением (spec §4, §10 п. 2): ни в ядре, ни через публичную
   * дверь — {@code 403 TELEGRAM_ONLY} с понятным текстом. Приглашение не настоящее — прежний отказ:
   * что встреча из беседы, узнаёт только тот, у кого есть живая ссылка.
   */
  @Test
  void placeLockedInviteRefused() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var invite = created.inviteUrl().split("invite=")[1];

    refused(
        () -> rooms.join(created.roomId(), new Join(UUID.randomUUID(), invite, "Посторонний")),
        403,
        "TELEGRAM_ONLY");
    mvc.perform(
            from(post("/api/v1/rooms/{id}/join", created.roomId()), ip())
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    Json.write(
                        Map.of(
                            "commandId",
                            UUID.randomUUID(),
                            "invite",
                            invite,
                            "name",
                            "Посторонний"))))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));

    refused(
        () ->
            rooms.join(
                created.roomId(), new Join(UUID.randomUUID(), "x".repeat(43), "Посторонний")),
        403,
        "INVITE_INVALID");
    assertThat(rooms.read(created.roomId()).members).hasSize(1);
  }

  /**
   * Посторонний с кодом встречи беседы (Review Focus 2): ответ побайтно тот же, что на неверный код
   * — статус, заголовки и тело, — и промах считается так же: по разнице ответов или по пределу
   * промахов перебор не отличит встречу беседы от пустого номера.
   */
  @Test
  void placeLockedCodeLooksInvalid() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var code = rooms.read(created.roomId()).code;
    try {
      var lockedFrom = ip();
      var missFrom = ip();
      var locked = byCode(code, lockedFrom);
      var miss = byCode(unusedCode(), missFrom);

      assertThat(miss.getStatus()).isEqualTo(404);
      assertThat(Json.tree(miss.getContentAsString(StandardCharsets.UTF_8)).path("code").asText())
          .isEqualTo("CODE_INVALID");
      assertThat(locked.getStatus()).isEqualTo(miss.getStatus());
      assertThat(locked.getContentAsByteArray()).isEqualTo(miss.getContentAsByteArray());
      assertThat(new TreeSet<>(locked.getHeaderNames()))
          .isEqualTo(new TreeSet<>(miss.getHeaderNames()));
      for (var name : miss.getHeaderNames())
        assertThat(locked.getHeaders(name)).as(name).isEqualTo(miss.getHeaders(name));
      assertThat(codeMisses(lockedFrom)).isEqualTo(1).isEqualTo(codeMisses(missFrom));

      refused(
          () -> rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Посторонний")),
          404,
          "CODE_INVALID");
      assertThat(rooms.read(created.roomId()).members).hasSize(1);
    } finally {
      rooms.forgetCodeMisses();
    }
  }

  /**
   * Сохранённая встреча Cord стала встречей беседы: участник-создатель входит как раньше — своим
   * пропуском и из избранного, — а остальным оба возврата отвечают {@code 403 TELEGRAM_ONLY}, и во
   * встрече ничего не меняется. Новую строку избранного встреча беседы не принимает ни от кого
   * (Ruling 13: у встречи беседы нет избранного); прежние строки не трогаются.
   */
  @Test
  void placeLockedFavoriteRefusedExceptOwner() throws Exception {
    var host = host();
    var guest =
        rooms.joinCode(new JoinCode(UUID.randomUUID(), rooms.read(host.roomId()).code, "Гость"));
    var hostShelf = identity();
    var guestShelf = identity();
    favorites.save(hostShelf, host.roomId(), host.credential());
    favorites.save(guestShelf, host.roomId(), guest.credential());
    flags(host.roomId(), true, true).andExpect(status().isNoContent());

    refused(
        () -> favorites.join(guestShelf, host.roomId(), new Rejoin(UUID.randomUUID(), "Гость")),
        403,
        "TELEGRAM_ONLY");
    refused(
        () ->
            rooms.rejoin(host.roomId(), guest.credential(), new Rejoin(UUID.randomUUID(), "Гость")),
        403,
        "TELEGRAM_ONLY");
    mvc.perform(
            from(post("/api/v1/favorites/{id}/join", host.roomId()), ip())
                .header("Authorization", "Bearer " + guestShelf)
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(Map.of("commandId", UUID.randomUUID(), "name", "Гость"))))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));
    assertThat(member(guest).replacedBy).isNull();
    assertThat(rooms.read(host.roomId()).members).hasSize(2);

    var back =
        rooms.rejoin(host.roomId(), host.credential(), new Rejoin(UUID.randomUUID(), "Хозяин"));
    assertThat(member(back).owner).isTrue();
    var saved = favorites.join(hostShelf, host.roomId(), new Rejoin(UUID.randomUUID(), "Хозяин"));
    assertThat(member(saved).owner).isTrue();
    assertThat(member(saved).status).isEqualTo(RoomState.Status.JOINING);

    // Ruling 13: прежняя строка — повтор «сохранить» ничего не делает и не отказывает; новая — нет.
    favorites.save(hostShelf, host.roomId(), saved.credential());
    refused(
        () -> favorites.save(identity(), host.roomId(), saved.credential()), 403, "TELEGRAM_ONLY");
    mvc.perform(
            from(put("/api/v1/favorites/{id}", host.roomId()), ip())
                .header("Authorization", "Bearer " + identity())
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(Map.of("roomCredential", saved.credential()))))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"));
    assertThat(favorites.list(hostShelf))
        .extracting(FavoriteService.Favorite::roomId)
        .containsExactly(host.roomId());
    assertThat(favorites.list(guestShelf))
        .extracting(FavoriteService.Favorite::roomId)
        .containsExactly(host.roomId());
  }

  /**
   * Встреча без места — двери как прежде: приглашение, код, возврат по пропуску, избранное и новая
   * строка избранного. Закрытие местом сняли (отвязка) — двери открываются снова; «закреплена» сама
   * по себе их не закрывает.
   */
  @Test
  void unlockedRoomUnchanged() throws Exception {
    var host = host();
    var code = rooms.read(host.roomId()).code;
    var invite = host.inviteUrl().split("invite=")[1];
    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    refused(
        () -> rooms.join(host.roomId(), new Join(UUID.randomUUID(), invite, "По ссылке")),
        403,
        "TELEGRAM_ONLY");
    flags(host.roomId(), false, true).andExpect(status().isNoContent());

    var byInvite = rooms.join(host.roomId(), new Join(UUID.randomUUID(), invite, "По ссылке"));
    var byCode = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "По коду"));
    var shelf = identity();
    favorites.save(shelf, host.roomId(), byCode.credential());
    var back =
        rooms.rejoin(
            host.roomId(), byInvite.credential(), new Rejoin(UUID.randomUUID(), "По ссылке"));
    var saved = favorites.join(shelf, host.roomId(), new Rejoin(UUID.randomUUID(), "По коду"));
    for (var admission : List.of(byInvite, byCode, back, saved))
      assertThat(admission.participantId()).isNotBlank();
    assertThat(member(back).owner).isFalse();
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(saved).owner).isFalse();
    assertThat(member(saved).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(storedTree(host.roomId()).has("placeLocked")).isFalse();
  }

  /**
   * Закрытие местом — только про новые входы публичными дверями: участник, уже сидящий во встрече
   * беседы, с действующим пропуском живёт как жил — обрыв и восстановление связи (RECOVERING),
   * пропуск медиа, снимок, команды. Вход службы личностью с ручательством (членство в беседе)
   * закрытие не держит, а прежнему сеансу сменённого участника отвечает «сеанс заменён», а не
   * «только из Telegram». Без ручательства известная личность во встречу, закрытую местом, не
   * входит — {@code 403 TELEGRAM_ONLY} (шаг 6, решение 15; {@link
   * #knownIdentityWithoutVouchIsStoppedByPlaceLock}).
   */
  @Test
  void placeLockedKeepsLiveMembers() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var friend = identity();
    var guest = admitted(enterAs(created.roomId(), friend, true));
    connected(guest);
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);

    var lost =
        rooms.command(
            guest.roomId(),
            guest.credential(),
            new Command(UUID.randomUUID(), "media.lost", null, null, member(guest).generation));
    assertThat(lost.ok()).isTrue();
    assertThat(member(guest).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThatCode(() -> media.token(guest.roomId(), guest.credential()))
        .doesNotThrowAnyException();
    assertThat(rooms.snapshot(guest.roomId(), guest.credential()).participants())
        .extracting(Participant::id)
        .contains(guest.participantId());
    var restored =
        rooms.command(
            guest.roomId(),
            guest.credential(),
            new Command(UUID.randomUUID(), "media.restored", null, null, member(guest).generation));
    assertThat(restored.ok()).isTrue();
    long seen = rooms.read(guest.roomId()).sequence;
    var said =
        rooms.command(
            guest.roomId(),
            guest.credential(),
            new Command(UUID.randomUUID(), "message.send", "Привет из беседы", null, 0));
    assertThat(said.ok()).isTrue();
    var replay = rooms.replay(guest.roomId(), guest.credential(), seen);
    assertThat(replay.reset()).isFalse();
    assertThat(replay.events()).isNotEmpty();
    assertThat(member(guest).replacedBy).isNull();

    var again = admitted(enterAs(created.roomId(), friend, true));
    assertThat(member(again).owner).isFalse();
    assertThat(member(again).status).isEqualTo(RoomState.Status.JOINING);
    refused(
        () ->
            rooms.rejoin(
                guest.roomId(), guest.credential(), new Rejoin(UUID.randomUUID(), "Участник")),
        409,
        "SESSION_REPLACED");
  }

  // Кто читает встречу беседы и кто в неё возвращается (шаг 3.1: SEC-001, SEC-002) -------------

  /**
   * Все названные на связи разом: сверка с узлом видит каждого, в восстановление никто не уходит.
   */
  void present(Admission... all) {
    var seen = new HashMap<String, String>();
    for (var one : all) seen.put(one.participantId(), "PA_" + one.participantId());
    media.observe(all[0].roomId(), seen, now.incrementAndGet());
  }

  /** Готовое вложение встречи: место занято, файл лежит на диске, загрузка завершена. */
  String attached(Admission by) throws Exception {
    var file =
        files.reserve(
            by.roomId(),
            by.credential(),
            new AttachmentService.Reserve(UUID.randomUUID(), "notes.txt", 4));
    files.begin(file.id(), by.credential(), 4);
    Files.createDirectories(files.path(file.id()).getParent());
    Files.writeString(files.path(file.id()), "test");
    files.complete(file.id(), 4);
    return file.id();
  }

  /** Запрос браузера с пропуском участника. */
  ResultActions signed(Admission who, MockHttpServletRequestBuilder request) throws Exception {
    return mvc.perform(from(request, ip()).header("Authorization", "Bearer " + who.credential()));
  }

  List<Presence> presence(Admission who) {
    return rooms.presence(
        List.of(new PresenceRoom(UUID.fromString(who.roomId()), who.credential())));
  }

  /**
   * «Встречу создала личность Telegram» — отметка самой встречи ({@code rooms.place_founded}, V21):
   * её ставит создание личностью и больше ничто. Обычная встреча Cord, которую служба закрыла
   * местом, остаётся без отметки — по ней создатель сохраняет свой вход (spec §4).
   */
  @Test
  void placeFoundedMarksOnlyIdentityCreatedRooms() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    assertThat(repository.placeFounded(created.roomId())).isTrue();

    var host = host();
    assertThat(repository.placeFounded(host.roomId())).isFalse();
    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    assertThat(repository.placeFounded(host.roomId())).isFalse();
    // Запись комнаты отметку не трогает: это столбец, а не поле состояния.
    command(created, "close", null);
    assertThat(repository.placeFounded(created.roomId())).isTrue();
    assertThat(storedTree(created.roomId()).has("placeFounded")).isFalse();
  }

  /**
   * Создатель встречи, созданной личностью, возвращается только через службу (SEC-002): его допуск
   * — членство в беседе, а не пропуск комнаты. Возврат по пропуску — {@code 403 TELEGRAM_ONLY}, и с
   * чужим профилем в {@code X-Cord-Profile} тоже; во встрече от отказа ничего не меняется. Вход
   * личностью возвращает его создателем.
   */
  @Test
  void founderOfPlaceMeetingReturnsOnlyThroughService() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Встреча беседы"));
    var guest = admitted(enterAs(created.roomId(), identity(), true));
    present(created, guest);
    leave(created);
    assertThat(rooms.read(created.roomId()).closedAt).isNull();
    int rows = rooms.read(created.roomId()).members.size();

    refused(
        () ->
            rooms.rejoin(
                created.roomId(),
                created.credential(),
                new Rejoin(UUID.randomUUID(), "Организатор")),
        403,
        "TELEGRAM_ONLY");
    signed(
            created,
            post("/api/v1/rooms/{id}/rejoin", created.roomId())
                .header(Identity.PROFILE, identity())
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(Map.of("commandId", UUID.randomUUID(), "name", "Организатор"))))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));
    assertThat(member(created).replacedBy).isNull();
    assertThat(member(created).owner).isTrue();
    assertThat(rooms.read(created.roomId()).members).hasSize(rows);

    var back = admitted(enterAs(created.roomId(), me, true));
    assertThat(member(back).owner).isTrue();
    assertThat(member(created).replacedBy).isEqualTo(back.participantId());
  }

  /**
   * Вышедший из встречи беседы её не читает (SEC-001): пропуск комнаты остаётся у клиента, а
   * человека могли исключить из беседы. Все двери чтения — снимок, лента, игры, вложения — отвечают
   * {@code 403 TELEGRAM_ONLY}; «недавние» по такой встрече молчат. Итог звонка шлют, уходя, — эта
   * дверь не чтение и остаётся. Сидящему всё это открыто.
   */
  @Test
  void leftMemberCannotReadPlaceMeeting() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var guest = admitted(enterAs(created.roomId(), identity(), true));
    var id = guest.roomId();
    present(created, guest);
    var file = attached(created);
    // Пока сидит — читает: иначе отказы ниже ничего бы не значили.
    assertThat(rooms.snapshot(id, guest.credential()).participants()).hasSize(2);
    assertThat(rooms.replay(id, guest.credential(), -1).reset()).isTrue();
    assertThat(rooms.games(id, guest.credential())).isEmpty();
    assertThat(rooms.durakGames(id, guest.credential())).isEmpty();
    assertThat(files.list(id, guest.credential()))
        .extracting(AttachmentService.Attachment::id)
        .containsExactly(file);
    assertThat(files.download(file, guest.credential()).id()).isEqualTo(file);
    assertThat(presence(guest)).extracting(Presence::state).containsExactly("live");

    leave(guest);
    assertThat(rooms.read(id).closedAt).isNull();
    refused(() -> rooms.snapshot(id, guest.credential()), 403, "TELEGRAM_ONLY");
    refused(() -> rooms.replay(id, guest.credential(), -1), 403, "TELEGRAM_ONLY");
    refused(() -> rooms.games(id, guest.credential()), 403, "TELEGRAM_ONLY");
    refused(() -> rooms.durakGames(id, guest.credential()), 403, "TELEGRAM_ONLY");
    refused(() -> files.list(id, guest.credential()), 403, "TELEGRAM_ONLY");
    refused(() -> files.download(file, guest.credential()), 403, "TELEGRAM_ONLY");
    signed(guest, get("/api/v1/rooms/{id}", id))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"));
    signed(guest, get("/api/v1/rooms/{id}/events", id))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));
    assertThat(presence(guest)).isEmpty();

    signed(
            guest,
            post("/api/v1/rooms/{id}/client-report", id)
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    "{\"seconds\":600,\"rttMs\":40,\"lossPercent\":1.5,\"jitterMs\":12,"
                        + "\"bitrateKbps\":1800,\"freezes\":2,\"freezeSeconds\":3,"
                        + "\"lossySeconds\":40,\"path\":\"direct-udp\",\"codec\":\"vp9\"}"))
        .andExpect(status().isNoContent());

    assertThat(rooms.snapshot(id, created.credential()).participants())
        .extracting(Participant::id)
        .containsExactly(created.participantId());
    assertThat(files.download(file, created.credential()).id()).isEqualTo(file);
  }

  /**
   * Телефон уснул дольше окна восстановления (Review Focus 1): проход сроков вывел участника из
   * встречи беседы, и снимок его прежним пропуском — {@code 403 TELEGRAM_ONLY}. Дорога назад —
   * дверь беседы: вход личностью возвращает его, и новым пропуском встреча читается.
   */
  @Test
  void lapsedSeatReadsAreRefused() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var friend = identity();
    var guest = admitted(enterAs(created.roomId(), friend, true));
    present(created, guest);
    rooms.command(
        guest.roomId(),
        guest.credential(),
        new Command(UUID.randomUUID(), "media.lost", null, null, member(guest).generation));
    assertThat(member(guest).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThatCode(() -> rooms.snapshot(guest.roomId(), guest.credential()))
        .doesNotThrowAnyException();

    now.addAndGet(config.recoverySeconds() * 1000L);
    lifecycle.sweepRoom(guest.roomId());
    assertThat(member(guest).occupiesSeat()).isFalse();
    refused(() -> rooms.snapshot(guest.roomId(), guest.credential()), 403, "TELEGRAM_ONLY");

    var back = admitted(enterAs(created.roomId(), friend, true));
    assertThat(rooms.snapshot(back.roomId(), back.credential()).participants())
        .extracting(Participant::id)
        .contains(back.participantId());
  }

  /**
   * Бот музыки — не человек, и правило «читает сидящий» не про него: его пропуск лежит у внутренней
   * службы, а не у того, кого могли исключить из беседы. Служба простояла дольше срока — место бота
   * истекло, и поднимается она так: читает снимок пропуском бота (встреча открыта?), выводит
   * прежнего бота и заводит нового ({@code services/cord_services/music.py}, {@code run}). Снимок
   * ей открыт; человеку в том же состоянии — по-прежнему {@code 403 TELEGRAM_ONLY}.
   */
  @Test
  void musicBotReadsPlaceMeetingAfterItsSeatLapsed() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var id = created.roomId();
    var guest = admitted(enterAs(id, identity(), true));
    present(created, guest);
    var music = rooms.addMusicService(id, UUID.randomUUID());
    rooms.command(
        id,
        guest.credential(),
        new Command(UUID.randomUUID(), "media.lost", null, null, member(guest).generation));

    now.addAndGet(config.joinSeconds() * 1000L);
    lifecycle.sweepRoom(id);
    assertThat(member(music).occupiesSeat()).isFalse();
    assertThat(member(guest).occupiesSeat()).isFalse();
    assertThat(rooms.read(id).closedAt).isNull();

    assertThat(rooms.snapshot(id, music.credential()).closedAt()).isNull();
    refused(() -> rooms.snapshot(id, guest.credential()), 403, "TELEGRAM_ONLY");

    // Дальше служба поднимает музыку сама: прежний бот выходит, новый входит.
    command(music, "leave", null);
    var again = rooms.addMusicService(id, UUID.randomUUID());
    assertThat(member(again).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * «Завершить для всех» (Review Focus 2): сидевшие во встрече в момент закрытия уже вышли, но итог
   * — «Встреча завершена» — прочитать обязаны: снимок и лента им открыты, пока встречу не откроют
   * заново. Вышедший раньше не читает и закрытую. Кто сидел, помнит запись комнаты ({@code
   * closedWith}); открытая заново встреча — новая, и прежним сидевшим она закрыта.
   */
  @Test
  void closedMeetingIsReadByThoseWhoSatInIt() throws Exception {
    var created = admitted(createAs(identity(), "Встреча беседы"));
    var id = created.roomId();
    var friend = identity();
    var guest = admitted(enterAs(id, friend, true));
    var early = admitted(enterAs(id, identity(), true));
    present(created, guest, early);
    leave(early);

    command(created, "close", null);
    assertThat(member(guest).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNotNull();
    assertThat(rooms.snapshot(id, created.credential()).closedAt()).isNotNull();
    assertThatCode(() -> rooms.replay(id, guest.credential(), -1)).doesNotThrowAnyException();
    refused(() -> rooms.snapshot(id, early.credential()), 403, "TELEGRAM_ONLY");
    assertThat(storedTree(id).path("closedWith"))
        .extracting(JsonNode::asText)
        .containsExactlyInAnyOrder(created.participantId(), guest.participantId());

    var back = admitted(enterAs(id, friend, true));
    assertThat(rooms.read(id).closedAt).isNull();
    assertThat(storedTree(id).has("closedWith")).isFalse();
    assertThat(rooms.snapshot(id, back.credential()).closedAt()).isNull();
    refused(() -> rooms.snapshot(id, created.credential()), 403, "TELEGRAM_ONLY");
  }

  /**
   * Обычная встреча Cord вышедшему не отказывает: его пропуск и есть тот, с которым возвращаются, —
   * и «недавние» по ней отвечают. Но видит он её из-за двери (Р-171): без людей, ленты и вложений.
   * Списка сидевших ({@code closedWith}) закрытие обычной встречи не пишет.
   */
  @Test
  void unlockedRoomShowsTheDoorToThoseWhoLeft() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), rooms.read(id).code, "Гость"));
    present(host, guest);
    var file = attached(host);
    leave(guest);

    var door = rooms.snapshot(id, guest.credential());
    assertThat(door.title()).isEqualTo(rooms.read(id).title);
    assertThat(door.code()).isEqualTo(rooms.read(id).code);
    assertThat(door.participants()).isEmpty();
    assertThat(rooms.replay(id, guest.credential(), -1).reset()).isTrue();
    assertThat(rooms.games(id, guest.credential())).isEmpty();
    refused(() -> files.download(file, guest.credential()), 403, "FORBIDDEN");
    assertThat(presence(guest)).extracting(Presence::state).containsExactly("live");

    command(host, "close", null);
    assertThat(storedTree(id).has("closedWith")).isFalse();
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNotNull();
  }

  // Облик Telegram во встрече (шаг 4а): пометка и аватарка участника от службы -----------------

  /** Путь картинки человека, как его выдаёт служба: свой домен, ключ в 22 знака base64url. */
  static final String PHOTO = "/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAA";

  static final String OTHER_PHOTO = "/api/v1/telegram/media/Bk3_x-9aQzL0mNpRtUvWyZ";

  /** Участник, каким его видят остальные: строка снимка встречи. */
  Participant seen(Admission admission) {
    return rooms.snapshot(rooms.read(admission.roomId())).participants().stream()
        .filter(p -> p.id().equals(admission.participantId()))
        .findFirst()
        .orElseThrow();
  }

  /**
   * Вошедший дверями службы выглядит как в Telegram: ядро само помечает его {@code via: "telegram"}
   * — и создателя встречи беседы, и вошедшего в неё, — а аватарка — путь картинки на своём домене,
   * который назвала служба. Фото нет — пометка есть, картинки нет.
   */
  @Test
  void telegramEntrantsCarryViaAndAvatar() throws Exception {
    var created =
        admitted(
            createAs(identity(), "Игры", PHOTO)
                .andExpect(jsonPath("$.snapshot.participants[0].via").value("telegram"))
                .andExpect(jsonPath("$.snapshot.participants[0].avatar").value(PHOTO)));
    assertThat(member(created).via).isEqualTo("telegram");
    assertThat(member(created).avatar).isEqualTo(PHOTO);

    var second =
        admitted(
            enterAs(created.roomId(), identity(), true)
                .andExpect(jsonPath("$.snapshot.participants[1].via").value("telegram"))
                .andExpect(jsonPath("$.snapshot.participants[1].avatar").value((Object) null)));
    assertThat(seen(second).via()).isEqualTo("telegram");
    assertThat(seen(second).avatar()).isNull();
    assertThat(seen(created).avatar()).isEqualTo(PHOTO);
  }

  /**
   * Каждый вход личностью несёт облик заново: сменил человек фото — у участника новое, убрал — у
   * участника картинки нет. Прежняя не остаётся ни от первого входа, ни от прошлого сеанса.
   */
  @Test
  void reentryRefreshesAvatar() throws Exception {
    var me = identity();
    var roomId = host().roomId();
    var first = admitted(enterAs(roomId, me, true, PHOTO));
    assertThat(seen(first).avatar()).isEqualTo(PHOTO);

    var second = admitted(enterAs(roomId, me, true, OTHER_PHOTO));
    assertThat(second.participantId()).isNotEqualTo(first.participantId());
    assertThat(seen(second).avatar()).isEqualTo(OTHER_PHOTO);
    assertThat(seen(second).via()).isEqualTo("telegram");

    var third = admitted(enterAs(roomId, me, true));
    assertThat(seen(third).avatar()).isNull();
    assertThat(seen(third).via()).isEqualTo("telegram");
    assertThat(member(third).avatar).isNull();
  }

  /**
   * Аватарка от службы — только путь её картинки на своём домене, строго по образцу: чужой адрес,
   * data URI, выход из каталога, ключ не той длины, строка запроса — {@code 400 INVALID_REQUEST} в
   * обеих дверях, и ни встречи, ни участника от такого запроса не появляется.
   */
  @Test
  void avatarMustBeServicePath() throws Exception {
    var host = host();
    var foreign =
        List.of(
            "https://evil.example/x.jpg",
            "data:image/png;base64,AAAA",
            "/api/v1/telegram/media/../AAAAAAAAAAAAAAAAAAA",
            "/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAA",
            "/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAAA",
            PHOTO + "?x=1");
    for (var avatar : foreign) {
      createAs(identity(), "Игры", avatar)
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
      enterAs(host.roomId(), identity(), true, avatar)
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    }
    assertThat(jdbc.sql("SELECT COUNT(*) FROM rooms").query(Long.class).single()).isEqualTo(1);
    assertThat(rooms.read(host.roomId()).members).hasSize(1);
    assertThat(identities(host.roomId())).isZero();
  }

  /**
   * Пометка — только у вошедших дверями службы. Создатель обычной встречи и вошедший по коду её не
   * несут: поля нет ни в том, что уходит клиентам, ни в записи комнаты — она пишется как раньше.
   */
  @Test
  void ordinaryEntrantsHaveNoVia() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), rooms.read(id).code, "Гость"));

    var participants =
        Json.tree(
                signed(guest, get("/api/v1/rooms/{id}", id))
                    .andExpect(status().isOk())
                    .andReturn()
                    .getResponse()
                    .getContentAsString(StandardCharsets.UTF_8))
            .path("participants");
    assertThat(participants).hasSize(2).allSatisfy(p -> assertThat(p.has("via")).isFalse());
    assertThat(Json.tree(Json.write(guest)).path("snapshot").path("participants"))
        .hasSize(2)
        .allSatisfy(p -> assertThat(p.has("via")).isFalse());
    assertThat(storedTree(id).path("members"))
        .hasSize(2)
        .allSatisfy(m -> assertThat(m.has("via")).isFalse());
  }

  /**
   * Команда участника {@code profile.avatar} по-прежнему принимает только картинку в data URI: путь
   * службы из рук клиента — {@code 400 INVALID_AVATAR}. Адрес, куда пойдут браузеры остальных,
   * называет только служба своим ключом.
   */
  @Test
  void profileAvatarCommandTakesOnlyDataUri() throws Exception {
    var created = admitted(createAs(identity(), "Игры", PHOTO));
    var guest = admitted(enterAs(created.roomId(), identity(), true));

    refused(
        () ->
            rooms.command(
                guest.roomId(),
                guest.credential(),
                new Command(UUID.randomUUID(), "profile.avatar", OTHER_PHOTO, null, 0)),
        400,
        "INVALID_AVATAR");
    assertThat(seen(guest).avatar()).isNull();
    assertThat(seen(created).avatar()).isEqualTo(PHOTO);
  }

  /**
   * Возврат по пропуску комнаты облика не называет — новая строка наследует его от прежней: человек
   * Telegram остаётся помеченным и со своей картинкой (его устройство её не шлёт).
   */
  @Test
  void viaSurvivesReturnByPass() throws Exception {
    var created = admitted(createAs(identity(), "Игры", PHOTO));
    flags(created.roomId(), false, false).andExpect(status().isNoContent());
    leave(created);

    var back =
        rooms.rejoin(
            created.roomId(), created.credential(), new Rejoin(UUID.randomUUID(), "Организатор"));
    assertThat(back.participantId()).isNotEqualTo(created.participantId());
    assertThat(member(back).via).isEqualTo("telegram");
    assertThat(member(back).avatar).isEqualTo(PHOTO);
    assertThat(seen(back).via()).isEqualTo("telegram");
    assertThat(seen(back).avatar()).isEqualTo(PHOTO);
  }

  /**
   * Двери личности пропускают незнакомое поле тела. На этом стоит откат ядра: прежний образ
   * получает от новой службы поле {@code avatar}, которого не знает, — и должен впустить человека,
   * а не ответить отказом.
   */
  @Test
  void identityDoorsIgnoreUnknownFields() throws Exception {
    Map<String, Object> future = Map.of("future", 1);
    var created = admitted(createAs(identity(), "Игры", ip(), UUID.randomUUID(), null, future));
    var entered =
        admitted(
            enterAs(created.roomId(), identity(), true, ip(), UUID.randomUUID(), null, future));
    assertThat(rooms.read(created.roomId()).members).containsKey(entered.participantId());
  }

  // Название встречи беседы (шаг 4а): его задаёт только служба ---------------------------------

  ResultActions title(String roomId, String body) throws Exception {
    return mvc.perform(
        put("/internal/telegram/rooms/{id}/title", roomId)
            .contentType(MediaType.APPLICATION_JSON)
            .content(body)
            .header("X-Service-Secret", serviceKey()));
  }

  ResultActions rename(String roomId, String title) throws Exception {
    return title(roomId, Json.write(Map.of("title", title)));
  }

  /** Создатель меняет название и режим входа своей встречи — как из браузера. */
  ResultActions settings(Admission by, String title, boolean approvalRequired) throws Exception {
    return signed(
        by,
        put("/api/v1/rooms/{id}/settings", by.roomId())
            .contentType(MediaType.APPLICATION_JSON)
            .content(Json.write(Map.of("title", title, "approvalRequired", approvalRequired))));
  }

  /** Снимок встречи, каким его получает браузер участника. */
  JsonNode snapshotOf(Admission who) throws Exception {
    return Json.tree(
        signed(who, get("/api/v1/rooms/{id}", who.roomId()))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString(StandardCharsets.UTF_8));
  }

  /**
   * Беседу или тему переименовали — служба называет встречу так же: участники перечитывают снимок
   * ({@code room.changed}). Повтор того же названия комнату не трогает и никого не будит. Дверь —
   * только с ключом службы; название — по тем же правилам, что при создании.
   */
  @Test
  void serviceRenamesPlaceMeeting() throws Exception {
    var created = admitted(createAs(identity(), "Игры"));
    var id = created.roomId();
    long before = rooms.read(id).sequence;

    rename(id, "ДОТА").andExpect(status().isNoContent());
    assertThat(snapshotOf(created).path("title").asText()).isEqualTo("ДОТА");
    long renamed = rooms.read(id).sequence;
    assertThat(renamed).isGreaterThan(before);

    var stored = stored(id);
    rename(id, "ДОТА").andExpect(status().isNoContent());
    // Невидимые знаки и лишние пробелы названия не меняют: это то же название.
    rename(id, " ДОТА\u200B ").andExpect(status().isNoContent());
    assertThat(rooms.read(id).sequence).isEqualTo(renamed);
    assertThat(stored(id)).isEqualTo(stored);

    // Секрет шлюза стоит на каждом запросе браузера — названия он не задаёт (SEC-005).
    behindGateway(put("/internal/telegram/rooms/{id}/title", id), Map.of("title", "Чужое"), false)
        .andExpect(status().isForbidden());
    mvc.perform(
            put("/internal/telegram/rooms/{id}/title", id)
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"title\":\"Чужое\"}"))
        .andExpect(status().isForbidden());

    rename(UUID.randomUUID().toString(), "ДОТА")
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));
    for (var body : List.of("{}", "{\"title\":\"\"}", "{\"title\":\"   \"}"))
      title(id, body)
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    rename(id, "я".repeat(81))
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    // Одни невидимые знаки — не название: то же правило, что у создания встречи.
    rename(id, "\u200B")
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("TITLE_INVALID"));
    assertThat(rooms.read(id).title).isEqualTo("ДОТА");
    assertThat(rooms.read(id).sequence).isEqualTo(renamed);

    rename(id, "я".repeat(80)).andExpect(status().isNoContent());
    assertThat(rooms.read(id).title).isEqualTo("я".repeat(80));
  }

  /**
   * Беседу переименовали, пока встреча закрыта (Review Focus 3): название догоняет, а встреча не
   * открывается — в её записи меняется только название. Срок уборки, «кто сидел при закрытии» и
   * отметка последнего входа остаются как были, и события участникам нет: во встрече никого.
   */
  @Test
  void serviceRenamesClosedMeetingWithoutOpeningIt() throws Exception {
    var empty = admitted(createAs(identity(), "Игры"));
    emptied(empty);
    // Вторая закрыта при сидящем создателе: у неё есть «кто сидел» — и он не должен пропасть.
    var seated = admitted(createAs(identity(), "Кино"));
    connected(seated);
    command(seated, "close", null);
    assertThat(storedTree(seated.roomId()).path("closedWith"))
        .extracting(JsonNode::asText)
        .containsExactly(seated.participantId());

    now.addAndGet(DAY);
    for (var meeting : List.of(empty, seated)) {
      var id = meeting.roomId();
      var before = (ObjectNode) storedTree(id);
      long seenAt = lastSeenAt(id);
      assertThat(before.path("closedAt").isNumber()).isTrue();

      rename(id, "Новое имя темы").andExpect(status().isNoContent());

      var after = storedTree(id);
      assertThat(after.path("title").asText()).isEqualTo("Новое имя темы");
      assertThat(after.path("closedAt")).isEqualTo(before.path("closedAt"));
      assertThat(after.get("closedWith")).isEqualTo(before.get("closedWith"));
      assertThat(after.get("emptySince")).isEqualTo(before.get("emptySince"));
      assertThat(after.path("sequence")).isEqualTo(before.path("sequence"));
      assertThat(lastSeenAt(id)).isEqualTo(seenAt);
      // И ничего кроме названия: запись та же до последнего поля.
      before.put("title", "Новое имя темы");
      assertThat(after).isEqualTo(before);
    }
    // Уборка смотрит на закрытую встречу так же, как до переименования: она на месте (закреплена).
    lifecycle.sweepRoom(empty.roomId());
    assertThat(rooms.read(empty.roomId()).closedAt).isNotNull();
  }

  /**
   * Встречу беседы создатель не переименует: название — то, что у беседы или темы ({@code 409
   * TITLE_LOCKED}). Режим входа с прежним названием меняется как раньше, а снимок говорит вебу, что
   * название закрыто ({@code titleLocked}), — поля для него там не будет.
   */
  @Test
  void placeMeetingTitleIsLockedForItsOwner() throws Exception {
    var created =
        admitted(
            createAs(identity(), "Игры").andExpect(jsonPath("$.snapshot.titleLocked").value(true)));
    var id = created.roomId();
    long before = rooms.read(id).sequence;

    settings(created, "Моё", false)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("TITLE_LOCKED"));
    // Отказ целиком: с чужим названием не проходит и режим входа.
    settings(created, "Моё", true)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("TITLE_LOCKED"));
    assertThat(rooms.read(id).title).isEqualTo("Игры");
    assertThat(rooms.read(id).approvalRequired).isFalse();
    assertThat(rooms.read(id).sequence).isEqualTo(before);

    settings(created, "Игры", true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.title").value("Игры"))
        .andExpect(jsonPath("$.approvalRequired").value(true))
        .andExpect(jsonPath("$.titleLocked").value(true));
    // То же название с пробелом по краям — то же название, а не попытка переименовать.
    settings(created, " Игры ", false).andExpect(status().isOk());
    assertThat(rooms.read(id).title).isEqualTo("Игры");
    assertThat(rooms.read(id).approvalRequired).isFalse();

    assertThat(snapshotOf(created).path("titleLocked").asBoolean()).isTrue();
    // Вошедший из беседы видит то же: и в ответе входа, и в снимке.
    var guest =
        admitted(
            enterAs(id, identity(), true)
                .andExpect(jsonPath("$.snapshot.titleLocked").value(true)));
    assertThat(snapshotOf(guest).path("titleLocked").asBoolean()).isTrue();

    // Служба переименовала — создатель и новое название сам не сменит.
    rename(id, "ДОТА").andExpect(status().isNoContent());
    settings(created, "Игры", false)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("TITLE_LOCKED"));
    assertThat(rooms.read(id).title).isEqualTo("ДОТА");
  }

  /**
   * Обычная встреча Cord переименовывается создателем как раньше, и в снимке нет {@code
   * titleLocked} — ни в ответе входа, ни в ответе настроек, ни в чтении встречи. Привязали к беседе
   * — название закрыто; отвязали — снова его.
   */
  @Test
  void unlockedRoomRenamesAsBefore() throws Exception {
    var host = host();
    var id = host.roomId();
    assertThat(Json.tree(Json.write(host)).path("snapshot").has("titleLocked")).isFalse();

    settings(host, "Планёрка", true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.title").value("Планёрка"))
        .andExpect(jsonPath("$.titleLocked").doesNotExist());
    assertThat(snapshotOf(host).has("titleLocked")).isFalse();

    flags(id, true, true).andExpect(status().isNoContent());
    settings(host, "Летучка", true)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("TITLE_LOCKED"));
    assertThat(snapshotOf(host).path("titleLocked").asBoolean()).isTrue();
    assertThat(rooms.read(id).title).isEqualTo("Планёрка");

    flags(id, false, false).andExpect(status().isNoContent());
    settings(host, "Летучка", false)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.title").value("Летучка"))
        .andExpect(jsonPath("$.titleLocked").doesNotExist());
    assertThat(snapshotOf(host).has("titleLocked")).isFalse();
  }

  /**
   * Участники лежат в снимке расписки входа, и образ ядра после отката должен прочитать повтор
   * входа, записанный более новым: незнакомое поле участника не роняет разбор. Общий разборщик
   * незнакомые поля не прощает — прощает сама запись, начиная с этого образа (образ до шага 4а поле
   * {@code via} в расписке не прочтёт).
   */
  @Test
  void participantIgnoresUnknownFields() {
    assertThat(Participant.class.getAnnotation(JsonIgnoreProperties.class).ignoreUnknown())
        .isTrue();
    var host = host();
    var tree = (ObjectNode) Json.tree(Json.write(host));
    ((ObjectNode) tree.path("snapshot").path("participants").get(0))
        .put("future", "поле следующего шага");
    var read = Json.read(tree.toString(), Admission.class);
    assertThat(read.snapshot().participants())
        .singleElement()
        .satisfies(p -> assertThat(p.id()).isEqualTo(host.participantId()));
  }

  // Шаг 5: кто сидит во встречах мест и «забыть личность» --------------------------------------

  /** Общий образец со службой Telegram: личность — байты 0…31 в base64url. */
  static final String SAMPLE_IDENTITY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  List<PlacePresence> seats(String... roomIds) {
    return rooms.identityPresence(List.of(roomIds));
  }

  PlacePresence seat(String roomId) {
    return seats(roomId).getFirst();
  }

  ResultActions forget(String identity) throws Exception {
    return telegram(
        post("/internal/telegram/identities/forget"), Map.of("identity", identity), null);
  }

  long linkedRows(String identityHash) {
    return jdbc.sql("SELECT COUNT(*) FROM room_identities WHERE identity_hash=?")
        .param(identityHash)
        .query(Long.class)
        .single();
  }

  long updatedAt(String roomId) {
    return jdbc.sql("SELECT updated_at FROM rooms WHERE id=?")
        .param(roomId)
        .query(Long.class)
        .single();
  }

  /**
   * Хэш личности считают ядро и служба, каждый у себя: служба по нему находит человека в ответе
   * «кто сидит». Образец общий — разойдись формула, хаб перестал бы узнавать людей молча.
   */
  @Test
  void identityHashVector() {
    assertThat(TelegramController.identityHash(SAMPLE_IDENTITY))
        .isEqualTo("af3a4a6e368bfbf94261dba894cf1ef0132f7b0aa46f016159c8886f8c1d41ea");
  }

  /**
   * Снимок встречи места для хаба: сколько людей на связи и хэши личностей — сидящих и входящих
   * отдельно. Вошедший ещё не на связи в число не входит; ушедшего в ответе нет вовсе.
   */
  @Test
  void presenceNamesSeatedIdentities() throws Exception {
    var me = identity();
    var friend = identity();
    var created = admitted(createAs(me, "Игры"));
    var id = created.roomId();
    connected(created);
    var guest = admitted(enterAs(id, friend, true));

    assertThat(seat(id))
        .isEqualTo(new PlacePresence(id, "live", 1, List.of(hashOf(me)), List.of(hashOf(friend))));

    present(created, guest);
    var both = seat(id);
    assertThat(both.state()).isEqualTo("live");
    assertThat(both.people()).isEqualTo(2);
    assertThat(both.seated()).containsExactlyInAnyOrder(hashOf(me), hashOf(friend));
    assertThat(both.joining()).isEmpty();

    // Так ответ видит служба: дверь с её ключом, поля — по именам записи.
    telegram(post("/internal/telegram/presence"), Map.of("rooms", List.of(id)), null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(1))
        .andExpect(jsonPath("$[0].roomId").value(id))
        .andExpect(jsonPath("$[0].state").value("live"))
        .andExpect(jsonPath("$[0].people").value(2))
        .andExpect(jsonPath("$[0].seated.length()").value(2))
        .andExpect(jsonPath("$[0].joining.length()").value(0));

    leave(guest);
    assertThat(seat(id))
        .isEqualTo(new PlacePresence(id, "live", 1, List.of(hashOf(me)), List.of()));
  }

  /**
   * Встречи, где смотреть не на кого: открытая пустая — {@code open}, завершённая — {@code closed},
   * несуществующая — {@code gone}; списки у них пусты. В обычной встрече Cord люди считаются, но
   * личностей у них нет — и лиц в ответе нет. Ответ идёт в порядке запроса.
   */
  @Test
  void presenceOfQuietRooms() throws Exception {
    var empty = admitted(createAs(identity(), "Пустая"));
    connected(empty);
    leave(empty);
    var closed = admitted(createAs(identity(), "Завершённая"));
    emptied(closed);
    assertThat(rooms.read(closed.roomId()).closedAt).isNotNull();
    assertThat(rooms.read(empty.roomId()).closedAt).isNull();
    var missing = UUID.randomUUID().toString();
    var ordinary = host();
    connected(ordinary);

    assertThat(seats(ordinary.roomId(), missing, closed.roomId(), empty.roomId()))
        .containsExactly(
            new PlacePresence(ordinary.roomId(), "live", 1, List.of(), List.of()),
            new PlacePresence(missing, "gone", 0, List.of(), List.of()),
            new PlacePresence(closed.roomId(), "closed", 0, List.of(), List.of()),
            new PlacePresence(empty.roomId(), "open", 0, List.of(), List.of()));
    assertThat(seats()).isEmpty();
  }

  /**
   * «Удалить мои данные» (Review Focus 3): личность сидит во встрече А и раньше была в Б. Ядро её
   * забывает — из А человек выходит, как по «Выйти» (остальные узнают сразу), его картинки и хэша в
   * записях встреч больше нет, строк «встреча + личность» — тоже. Прежний пропуск мёртв (шаг 4б):
   * не читает и не возвращает — {@code 403 FORBIDDEN}, как чужой; второй участник не задет.
   */
  @Test
  void forgetIdentityLeavesMeetingsAndUnlinks() throws Exception {
    var me = identity();
    var hash = hashOf(me);
    var host = identity();
    // Б — своя встреча: её создала эта личность, потом вышла.
    var b = admitted(createAs(me, "Б", PHOTO));
    connected(b);
    leave(b);
    var a = admitted(createAs(host, "А"));
    // В А она входила дважды: строка прежнего сеанса тоже несёт её хэш. Картинки на сменённой
    // строке уже нет (шаг 6): облик уходит с неё в момент замены.
    var earlier = admitted(enterAs(a.roomId(), me, true, PHOTO));
    var mine = admitted(enterAs(a.roomId(), me, true, PHOTO));
    assertThat(member(earlier).replacedBy).isEqualTo(mine.participantId());
    assertThat(member(earlier).avatar).isNull();
    assertThat(rooms.read(a.roomId()).profiles).containsEntry(earlier.participantId(), hash);
    present(a, mine);
    assertThat(seat(a.roomId()).seated()).containsExactlyInAnyOrder(hash, hashOf(host));
    assertThat(stored(a.roomId())).contains(hash);
    assertThat(stored(b.roomId())).contains(hash);
    assertThat(rooms.snapshot(a.roomId(), mine.credential()).participants()).hasSize(2);
    var generation = member(mine).generation;
    var sequence = rooms.read(a.roomId()).sequence;
    published.clear();

    rooms.forgetIdentity(hash);

    assertThat(member(mine).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(mine).generation).isGreaterThan(generation);
    assertThat(member(mine).avatar).isNull();
    assertThat(member(mine).name).isEqualTo("Участник беседы");
    assertThat(storedTree(a.roomId()).path("profiles").has(mine.participantId())).isFalse();
    assertThat(member(earlier).avatar).isNull();
    assertThat(member(b).avatar).isNull();
    // Хэша забытой личности в записях встреч нет нигде — ни у участника, ни в «кто создал».
    assertThat(stored(a.roomId())).doesNotContain(hash);
    assertThat(stored(b.roomId())).doesNotContain(hash);
    assertThat(linkedRows(hash)).isZero();
    refused(() -> rooms.snapshot(a.roomId(), mine.credential()), 403, "FORBIDDEN");

    // Остальные во встрече узнают о выходе сразу: событие в ленте и объявление сокетам.
    assertThat(rooms.read(a.roomId()).sequence).isGreaterThan(sequence);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(a.roomId());

    assertThat(seat(a.roomId()))
        .isEqualTo(new PlacePresence(a.roomId(), "live", 1, List.of(hashOf(host)), List.of()));
    assertThat(member(a).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(linked(hashOf(host), a.roomId())).contains(a.participantId());
    assertThat(rooms.snapshot(a.roomId(), a.credential()).participants())
        .extracting(Participant::id)
        .containsExactly(a.participantId());
  }

  /**
   * Забытая личность для ядра — незнакомая: без ручательства службы её не пускают, с ним она входит
   * новым участником. Встречу создавала она же — и всё равно не создатель: прежний участник остался
   * в записи ушедшим, связи с ним больше нет.
   */
  @Test
  void forgottenIdentityReturnsAsStranger() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Моя беседа"));
    var id = created.roomId();
    connected(created);
    assertThat(member(created).owner).isTrue();

    rooms.forgetIdentity(hashOf(me));

    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    assertThat(linkedRows(hashOf(me))).isZero();

    var again = admitted(enterAs(id, me, true));
    assertThat(again.participantId()).isNotEqualTo(created.participantId());
    assertThat(member(again).owner).isFalse();
    assertThat(member(again).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(created).owner).isTrue();
    assertThat(member(created).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(created).replacedBy).isNull();
    assertThat(linked(hashOf(me), id)).contains(again.participantId());
  }

  /**
   * Служба повторяет «забыть» до трёх раз: второй вызов и вызов для личности, которой ядро не
   * знает, ничего не делают — ни отказа, ни новой записи встречи, ни события.
   */
  @Test
  void forgetIsIdempotent() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Беседа"));
    var id = created.roomId();
    var guest = admitted(enterAs(id, identity(), true));
    present(created, guest);

    rooms.forgetIdentity(hashOf(me));
    assertThat(member(created).status).isEqualTo(RoomState.Status.LEFT);
    var after = stored(id);
    var written = updatedAt(id);
    now.addAndGet(1_000);
    published.clear();

    rooms.forgetIdentity(hashOf(me));
    rooms.forgetIdentity(hashOf(identity()));

    assertThat(stored(id)).isEqualTo(after);
    assertThat(updatedAt(id)).isEqualTo(written);
    assertThat(published.stream(RoomChanged.class)).isEmpty();
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
  }

  /**
   * Завершённой встрече забывание ничего не объявляет: слушать некому, и от него она не
   * открывается. Срок уборки больше не держит строка личности — держат закреп и остальные.
   */
  @Test
  void forgetLeavesClosedMeetingClosed() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Беседа", PHOTO));
    var id = created.roomId();
    emptied(created);
    var closedAt = rooms.read(id).closedAt;
    assertThat(closedAt).isNotNull();
    var sequence = rooms.read(id).sequence;
    var seen = lastSeenAt(id);
    now.addAndGet(1_000);
    published.clear();

    rooms.forgetIdentity(hashOf(me));

    var room = rooms.read(id);
    assertThat(room.closedAt).isEqualTo(closedAt);
    assertThat(room.sequence).isEqualTo(sequence);
    assertThat(lastSeenAt(id)).isEqualTo(seen);
    assertThat(published.stream(RoomChanged.class)).isEmpty();
    assertThat(stored(id)).doesNotContain(hashOf(me));
    assertThat(member(created).avatar).isNull();
    assertThat(identities(id)).isZero();
    assertThat(seat(id)).isEqualTo(new PlacePresence(id, "closed", 0, List.of(), List.of()));
  }

  /**
   * Итог завершённой встречи беседы читают те, кто сидел в ней при закрытии. Забытая личность
   * больше не из них — её нет в списке сидевших, а прежний пропуск мёртв (шаг 4б): {@code 403
   * FORBIDDEN}, как чужой. Остальные сидевшие читают итог, как раньше.
   */
  @Test
  void forgottenIdentityDoesNotReadClosedMeeting() throws Exception {
    var me = identity();
    var created = admitted(createAs(identity(), "Беседа"));
    var id = created.roomId();
    var mine = admitted(enterAs(id, me, true));
    present(created, mine);
    command(created, "close", null);
    assertThat(rooms.snapshot(id, mine.credential()).closedAt()).isNotNull();

    rooms.forgetIdentity(hashOf(me));

    refused(() -> rooms.snapshot(id, mine.credential()), 403, "FORBIDDEN");
    assertThat(rooms.snapshot(id, created.credential()).closedAt()).isNotNull();
    assertThat(storedTree(id).path("closedWith"))
        .extracting(JsonNode::asText)
        .containsExactly(created.participantId());
    assertThat(rooms.read(id).closedAt).isNotNull();
  }

  /**
   * Дверь «забыть личность», как её зовёт служба: {@code 204} — и когда забывать было что, и
   * повтором, и для личности, которой ядро не знает (успех у службы — только {@code 204}). Не
   * личность — {@code 400}, и ничего не тронуто.
   */
  @Test
  void forgetDoorAnswersNoContent() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Беседа"));
    connected(created);

    forget("не-личность")
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    forget(me + "A")
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    telegram(post("/internal/telegram/identities/forget"), Map.of(), null)
        .andExpect(status().isBadRequest());
    assertThat(member(created).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(linkedRows(hashOf(me))).isOne();

    forget(me).andExpect(status().isNoContent()).andExpect(content().string(""));
    assertThat(member(created).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(linkedRows(hashOf(me))).isZero();
    forget(me).andExpect(status().isNoContent());
    forget(identity()).andExpect(status().isNoContent());
  }

  /** Запись запроса «забыть» в журнале и отладке личности не несёт. */
  @Test
  void forgetRequestHidesIdentity() {
    var me = identity();
    assertThat(new TelegramController.IdentityForget(me).toString()).doesNotContain(me);
  }

  // Шаг 4б: право создателя для службы, флаги привязки, «Это я» -------------------------------

  static final String HOST_UNAVAILABLE_TEXT =
      "Вход организатором из Telegram есть только у встречи Cord, привязанной к беседе";

  /** Служба спрашивает о встрече пропуском комнаты: кто предъявил — её создатель на связи? */
  ResultActions owner(String roomId, String credential, String identity) throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("credential", credential);
    if (identity != null) body.put("identity", identity);
    return telegram(post("/internal/telegram/rooms/{id}/owner", roomId), body, null);
  }

  /** Служба спрашивает, кто во встрече предъявил пропуск. */
  ResultActions seat(String roomId, String credential) throws Exception {
    return telegram(
        post("/internal/telegram/rooms/{id}/seat", roomId), Map.of("credential", credential), null);
  }

  /**
   * Дверь «кто зовёт»: беседу зовёт любой, кто сидит во встрече, — не только создатель. Ждущему у
   * двери, вышедшему и чужому пропуску — {@code 403}; встречи нет — {@code 404}; дверь только
   * читает.
   */
  @Test
  void seatDoorAnswersAnyoneSeated() throws Exception {
    var host = host();
    var id = host.roomId();
    var code = rooms.read(id).code;
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Гость"));
    settings(host, "Встреча", true).andExpect(status().isOk());
    var waiting = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Ждущий"));
    present(host, guest);
    var before = stored(id);

    seat(id, guest.credential())
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.name").value("Гость"))
        .andExpect(jsonPath("$.guest").value(false))
        .andExpect(jsonPath("$.people").value(2));
    for (var credential :
        List.of(waiting.credential(), host().credential(), guest.participantId() + ".выдуманный"))
      seat(id, credential)
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    seat(UUID.randomUUID().toString(), guest.credential())
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));
    assertThat(stored(id)).isEqualTo(before);

    leave(guest);
    seat(id, guest.credential()).andExpect(status().isForbidden());
  }

  /** «Это я»: создатель связывает с собой личность привязавшего. */
  ResultActions claim(Admission by, String identity) throws Exception {
    return telegram(
        post("/internal/telegram/rooms/{id}/host", by.roomId()),
        Map.of("credential", by.credential(), "identity", identity),
        null);
  }

  /** Обратное «Это я»: из Telegram организатором больше не входят. */
  ResultActions unclaim(Admission by) throws Exception {
    return telegram(
        post("/internal/telegram/rooms/{id}/unhost", by.roomId()),
        Map.of("credential", by.credential()),
        null);
  }

  /**
   * Дверь «кто создатель» (шаг 4б): код привязки и панель служба даёт только создателю встречи,
   * который в ней сидит, — по его пропуску комнаты. Ответ — название, закрыта ли встреча местом,
   * создана ли личностью и входит ли названная личность организатором; встреча при этом не
   * меняется. Остальным — отказы двери настроек: участнику, ждущему в дверях, вышедшему создателю,
   * чужому и выдуманному пропуску — {@code 403}; завершённой — то же, что ответили бы настройки;
   * встречи нет — {@code 404}.
   */
  @Test
  void ownerDoorAnswersCreatorOnly() throws Exception {
    var host = host();
    var id = host.roomId();
    var code = rooms.read(id).code;
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Гость"));
    settings(host, "Встреча беседы", true).andExpect(status().isOk());
    var waiting = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Ждущий"));
    assertThat(member(waiting).status).isEqualTo(RoomState.Status.WAITING);
    present(host, guest);
    var before = stored(id);

    owner(id, host.credential(), null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.title").value("Встреча беседы"))
        .andExpect(jsonPath("$.placeLocked").value(false))
        .andExpect(jsonPath("$.placeFounded").value(false))
        .andExpect(jsonPath("$.hosted").value(false));
    owner(id, host.credential(), identity())
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.hosted").value(false));
    var other = host();
    for (var credential :
        List.of(
            guest.credential(),
            waiting.credential(),
            other.credential(),
            host.participantId() + ".выдуманный"))
      owner(id, credential, null)
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    owner(UUID.randomUUID().toString(), host.credential(), null)
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));
    // Дверь только читает: запись встречи та же до последнего поля.
    assertThat(stored(id)).isEqualTo(before);

    flags(id, true, true).andExpect(status().isNoContent());
    owner(id, host.credential(), null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.placeLocked").value(true))
        .andExpect(jsonPath("$.placeFounded").value(false));
    var founded = admitted(createAs(identity(), "Беседа"));
    owner(founded.roomId(), founded.credential(), null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.title").value("Беседа"))
        .andExpect(jsonPath("$.placeLocked").value(true))
        .andExpect(jsonPath("$.placeFounded").value(true));

    leave(host);
    owner(id, host.credential(), null)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));

    // Завершённая — как у настроек: тот же статус и тот же код.
    var done = host();
    command(done, "close", null);
    var answer = settings(done, "Встреча беседы", false).andReturn().getResponse();
    assertThat(answer.getStatus()).isGreaterThanOrEqualTo(400);
    owner(done.roomId(), done.credential(), null)
        .andExpect(status().is(answer.getStatus()))
        .andExpect(
            jsonPath("$.code")
                .value(
                    Json.tree(answer.getContentAsString(StandardCharsets.UTF_8))
                        .path("code")
                        .asText()));
  }

  /**
   * Двери шага 4б — только ключу службы (SEC-005): секрет шлюза, который стоит на каждом запросе
   * браузера, их не открывает, без заголовков — тоже. Тело проверяется: пропуск — непустой и не
   * длиннее 512 знаков, личность — по образцу, у «Это я» — обязательна. Записи запросов не печатают
   * ни пропуска, ни личности.
   */
  @Test
  void ownerDoorNeedsServiceKey() throws Exception {
    var host = host();
    var id = host.roomId();
    flags(id, true, true).andExpect(status().isNoContent());
    var me = identity();
    var asked = Map.<String, Object>of("credential", host.credential());
    var named = Map.<String, Object>of("credential", host.credential(), "identity", me);
    behindGateway(post("/internal/telegram/rooms/{id}/owner", id), asked, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/rooms/{id}/host", id), named, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/rooms/{id}/unhost", id), asked, false)
        .andExpect(status().isForbidden());
    mvc.perform(
            post("/internal/telegram/rooms/{id}/owner", id)
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(asked)))
        .andExpect(status().isForbidden());
    assertThat(identities(id)).isZero();

    behindGateway(post("/internal/telegram/rooms/{id}/owner", id), asked, true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.hosted").value(false));
    behindGateway(post("/internal/telegram/rooms/{id}/host", id), named, true)
        .andExpect(status().isNoContent());
    assertThat(linked(hashOf(me), id)).contains(host.participantId());
    behindGateway(post("/internal/telegram/rooms/{id}/unhost", id), asked, true)
        .andExpect(status().isNoContent());
    assertThat(identities(id)).isZero();

    for (var body :
        List.<Map<String, Object>>of(
            Map.of(),
            Map.of("credential", ""),
            Map.of("credential", "x".repeat(513)),
            Map.of("credential", host.credential(), "identity", "не-личность"))) {
      owner(id, (String) body.get("credential"), (String) body.get("identity"))
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
      telegram(post("/internal/telegram/rooms/{id}/unhost", id), body, null)
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    }
    telegram(post("/internal/telegram/rooms/{id}/host", id), asked, null)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    claim(host, me + "A")
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    assertThat(identities(id)).isZero();

    var secret = host.credential().split("\\.", 2)[1];
    for (var request :
        List.<Record>of(
            new TelegramController.OwnerAsk(host.credential(), me),
            new TelegramController.HostLink(host.credential(), me)))
      assertThat(request.toString()).doesNotContain(secret).doesNotContain(me);
  }

  /**
   * Место отвязали от завершённой встречи (Review Focus 2): «кто сидел при закрытии» больше ни к
   * чему — дверь обычной встречи отвечает и вышедшему, — и список уходит из записи. Привязали снова
   * — прежний сидевший итог не читает: встреча беседы открыта только сидящим. Список, который
   * оставил прежний образ (он флаг снимает, а список — нет), догоняет повтор тех же флагов.
   */
  @Test
  void flagsOffClearsClosedWith() throws Exception {
    var created = admitted(createAs(identity(), "Беседа"));
    var id = created.roomId();
    var guest = admitted(enterAs(id, identity(), true));
    present(created, guest);
    command(created, "close", null);
    assertThat(storedTree(id).path("closedWith"))
        .extracting(JsonNode::asText)
        .containsExactlyInAnyOrder(created.participantId(), guest.participantId());
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNotNull();

    flags(id, false, false).andExpect(status().isNoContent());
    assertThat(rooms.read(id).closedWith).isNull();
    assertThat(storedTree(id).has("closedWith")).isFalse();
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNotNull();

    flags(id, true, true).andExpect(status().isNoContent());
    refused(() -> rooms.snapshot(id, guest.credential()), 403, "TELEGRAM_ONLY");

    flags(id, false, false).andExpect(status().isNoContent());
    var left = repository.get(id, false);
    left.closedWith = List.of(guest.participantId());
    repository.save(left, now.get());
    flags(id, false, false).andExpect(status().isNoContent());
    assertThat(storedTree(id).has("closedWith")).isFalse();
  }

  /**
   * Привязали или отвязали место, пока во встрече сидят (Review Focus 2): сидящие остаются, а
   * снимок у всех меняется — пропало или появилось «название задаёт беседа» ({@code titleLocked}).
   * Поэтому смена флагов открытой встречи — {@code room.changed} в ленте и объявление сокетам после
   * фиксации. Повтор тех же флагов (сверка службы) никого не будит и встречу не переписывает.
   */
  @Test
  void flagsChangeAnnouncesToSeated() throws Exception {
    var created = admitted(createAs(identity(), "Беседа"));
    var id = created.roomId();
    var guest = admitted(enterAs(id, identity(), true));
    present(created, guest);
    assertThat(snapshotOf(guest).path("titleLocked").asBoolean()).isTrue();
    long before = rooms.read(id).sequence;
    published.clear();

    flags(id, false, true).andExpect(status().isNoContent());

    assertThat(rooms.replay(id, guest.credential(), before).events())
        .extracting(Event::type)
        .containsExactly("room.changed");
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    assertThat(snapshotOf(guest).has("titleLocked")).isFalse();
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(created).status).isEqualTo(RoomState.Status.CONNECTED);

    var after = stored(id);
    long sequence = rooms.read(id).sequence;
    published.clear();
    flags(id, false, true).andExpect(status().isNoContent());
    assertThat(rooms.read(id).sequence).isEqualTo(sequence);
    assertThat(published.stream(RoomChanged.class)).isEmpty();
    assertThat(stored(id)).isEqualTo(after);

    flags(id, true, true).andExpect(status().isNoContent());
    assertThat(rooms.read(id).sequence).isEqualTo(sequence + 1);
    assertThat(published.stream(RoomChanged.class)).hasSize(1);
    assertThat(snapshotOf(guest).path("titleLocked").asBoolean()).isTrue();
  }

  /**
   * Привязали готовую встречу Cord — флаги без отметки «создана личностью» (её привязка не ставит):
   * создатель возвращается по своему пропуску организатором, как до привязки; участник по пропуску
   * — {@code 403 TELEGRAM_ONLY}; код встречи отвечает как неверный.
   */
  @Test
  void flagsOnExistingRoomKeepsCreatorDoor() throws Exception {
    var host = host();
    var id = host.roomId();
    var code = rooms.read(id).code;
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Гость"));
    present(host, guest);
    leave(host);
    leave(guest);

    flags(id, true, true).andExpect(status().isNoContent());

    assertThat(repository.placeFounded(id)).isFalse();
    var back = rooms.rejoin(id, host.credential(), new Rejoin(UUID.randomUUID(), "Организатор"));
    assertThat(member(back).owner).isTrue();
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    refused(
        () -> rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость")),
        403,
        "TELEGRAM_ONLY");
    try {
      refused(
          () -> rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Посторонний")),
          404,
          "CODE_INVALID");
    } finally {
      rooms.forgetCodeMisses();
    }
    owner(id, back.credential(), null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.placeLocked").value(true))
        .andExpect(jsonPath("$.placeFounded").value(false));
  }

  /**
   * «Это я» (Р10): создатель обычной встречи Cord, привязанной к беседе, связывает с собой личность
   * привязавшего — и только её. Дверь беседы этой личностью возвращает его организатором, а прежний
   * сеанс в браузере получает «сеанс заменён». Повтор ничего не меняет; «Это я» для другой личности
   * снимает прежнюю.
   */
  @Test
  void hostLinksBinderToCreator() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    flags(id, true, true).andExpect(status().isNoContent());
    var binder = identity();

    claim(host, binder).andExpect(status().isNoContent()).andExpect(content().string(""));
    assertThat(linked(hashOf(binder), id)).contains(host.participantId());
    owner(id, host.credential(), binder)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.hosted").value(true));
    owner(id, host.credential(), identity())
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.hosted").value(false));
    var written = stored(id);
    claim(host, binder).andExpect(status().isNoContent());
    assertThat(identities(id)).isOne();
    assertThat(stored(id)).isEqualTo(written);

    var back = admitted(enterAs(id, binder, true));
    assertThat(member(back).owner).isTrue();
    assertThat(member(host).owner).isFalse();
    assertThat(member(host).replacedBy).isEqualTo(back.participantId());
    refused(
        () -> rooms.rejoin(id, host.credential(), new Rejoin(UUID.randomUUID(), "Организатор")),
        409,
        "SESSION_REPLACED");
    owner(id, host.credential(), binder).andExpect(status().isForbidden());
    owner(id, back.credential(), binder)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.hosted").value(true));

    // Встречу привязал другой человек — «Это я» для него снимает прежнюю личность.
    var next = identity();
    claim(back, next).andExpect(status().isNoContent());
    assertThat(linked(hashOf(next), id)).contains(back.participantId());
    assertThat(linked(hashOf(binder), id)).isEmpty();
    enterAs(id, binder, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
  }

  /**
   * «Это я», когда привязавший уже сидит во встрече рядовым участником (Review Focus 3): его
   * рядовой сеанс выходит, как по «Выйти», — остальные видят выход сразу, — а дверь беседы той же
   * личностью возвращает его организатором.
   */
  @Test
  void hostRelinksSeatedBinder() throws Exception {
    var host = host();
    var id = host.roomId();
    flags(id, true, true).andExpect(status().isNoContent());
    var binder = identity();
    var seated = admitted(enterAs(id, binder, true));
    var friend = admitted(enterAs(id, identity(), true));
    present(host, seated, friend);
    assertThat(member(seated).owner).isFalse();
    long sequence = rooms.read(id).sequence;
    published.clear();

    claim(host, binder).andExpect(status().isNoContent());

    assertThat(member(seated).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(rooms.read(id).sequence).isGreaterThan(sequence);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    assertThat(rooms.snapshot(id, friend.credential()).participants())
        .extracting(Participant::id)
        .containsExactlyInAnyOrder(host.participantId(), friend.participantId());
    assertThat(linked(hashOf(binder), id)).contains(host.participantId());

    var back = admitted(enterAs(id, binder, true));
    assertThat(member(back).owner).isTrue();
    assertThat(member(host).replacedBy).isEqualTo(back.participantId());
    assertThat(rooms.snapshot(id, friend.credential()).participants())
        .extracting(Participant::id)
        .containsExactlyInAnyOrder(back.participantId(), friend.participantId());
  }

  /**
   * «Это я» есть только у встречи Cord, привязанной к беседе ({@code 409 HOST_UNAVAILABLE}): у
   * встречи без места входить из Telegram некуда, а создатель встречи, созданной личностью, и так
   * входит из беседы — и обратное «Это я» его связь не снимает. Право создателя проверяется раньше:
   * участнику — {@code 403}.
   */
  @Test
  void hostUnavailable() throws Exception {
    var plain = host();
    claim(plain, identity())
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("HOST_UNAVAILABLE"))
        .andExpect(jsonPath("$.detail").value(HOST_UNAVAILABLE_TEXT));
    assertThat(identities(plain.roomId())).isZero();

    var me = identity();
    var founded = admitted(createAs(me, "Беседа"));
    claim(founded, identity())
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("HOST_UNAVAILABLE"));
    unclaim(founded)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("HOST_UNAVAILABLE"));
    assertThat(linked(hashOf(me), founded.roomId())).contains(founded.participantId());
    assertThat(identities(founded.roomId())).isOne();

    var bound = host();
    flags(bound.roomId(), true, true).andExpect(status().isNoContent());
    var guest = admitted(enterAs(bound.roomId(), identity(), true));
    claim(guest, identity())
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    unclaim(guest)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    assertThat(identities(bound.roomId())).isOne();
  }

  /**
   * Обратное «Это я» (Р10): строка личности создателя снята — дверь беседы той же личностью больше
   * не возвращает организатора, а с ручательством службы впускает нового рядового участника. Повтор
   * ничего не делает и чужих строк не трогает. Встрече, с которой место уже сняли, — тоже: строка
   * осталась бы связью с создателем.
   */
  @Test
  void unhostUnlinks() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    flags(id, true, true).andExpect(status().isNoContent());
    var binder = identity();
    claim(host, binder).andExpect(status().isNoContent());

    unclaim(host).andExpect(status().isNoContent()).andExpect(content().string(""));

    assertThat(linked(hashOf(binder), id)).isEmpty();
    owner(id, host.credential(), binder).andExpect(jsonPath("$.hosted").value(false));
    enterAs(id, binder, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    var stranger = admitted(enterAs(id, binder, true));
    assertThat(stranger.participantId()).isNotEqualTo(host.participantId());
    assertThat(member(stranger).owner).isFalse();
    assertThat(member(host).owner).isTrue();
    assertThat(member(host).replacedBy).isNull();

    unclaim(host).andExpect(status().isNoContent());
    assertThat(linked(hashOf(binder), id)).contains(stranger.participantId());

    var next = identity();
    claim(host, next).andExpect(status().isNoContent());
    flags(id, false, false).andExpect(status().isNoContent());
    unclaim(host).andExpect(status().isNoContent());
    assertThat(linked(hashOf(next), id)).isEmpty();
    assertThat(linked(hashOf(binder), id)).contains(stranger.participantId());
  }

  /**
   * Обратное «Это я», когда привязавший уже входил из Telegram организатором (круг 1 ревью):
   * забывание находит встречи только по строкам «встреча + личность», значит снятая строка не
   * оставляет во встрече хэша этой личности, а пропуск, выданный дверью беседы, гаснет — его сеанс
   * выходит, как по «Выйти». А: снимает сам организатор из Telegram. Б: создатель вернулся из
   * избранного в браузере (своим профилем устройства) и снимает оттуда — его сеанс не задет, гаснет
   * только сменённый сеанс из Telegram.
   */
  @Test
  void unhostThenForgetLeavesNoHash() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    flags(id, true, true).andExpect(status().isNoContent());
    var binder = identity();
    var hash = hashOf(binder);
    claim(host, binder).andExpect(status().isNoContent());
    var back = admitted(enterAs(id, binder, true));
    var pal = identity();
    var friend = admitted(enterAs(id, pal, true));
    present(back, friend);
    assertThat(stored(id)).contains(hash);
    published.clear();

    unclaim(back).andExpect(status().isNoContent());

    assertThat(stored(id)).doesNotContain(hash);
    assertThat(linkedRows(hash)).isZero();
    assertThat(member(back).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    assertThat(seat(id).seated()).containsExactly(hashOf(pal));
    refused(() -> rooms.snapshot(id, back.credential()), 403, "FORBIDDEN");
    refused(
        () -> rooms.rejoin(id, back.credential(), new Rejoin(UUID.randomUUID(), "Организатор")),
        403,
        "FORBIDDEN");
    rooms.forgetIdentity(hash);
    assertThat(stored(id)).doesNotContain(hash);
    assertThat(member(friend).status).isEqualTo(RoomState.Status.CONNECTED);

    // Б: «Это я» снимают из браузера, куда создатель вернулся из избранного.
    var room = host();
    var rid = room.roomId();
    connected(room);
    var shelf = identity();
    favorites.save(shelf, rid, room.credential());
    flags(rid, true, true).andExpect(status().isNoContent());
    var other = identity();
    var otherHash = hashOf(other);
    claim(room, other).andExpect(status().isNoContent());
    var telegram = admitted(enterAs(rid, other, true));
    var web =
        favorites.join(
            shelf,
            rid,
            new Rejoin(UUID.randomUUID(), "Организатор"),
            new Entrant(hashOf(identity()), null));
    assertThat(member(web).owner).isTrue();
    assertThat(member(telegram).replacedBy).isEqualTo(web.participantId());
    assertThat(stored(rid)).contains(otherHash);

    unclaim(web).andExpect(status().isNoContent());

    assertThat(stored(rid)).doesNotContain(otherHash);
    assertThat(linkedRows(otherHash)).isZero();
    assertThat(member(web).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(rooms.snapshot(rid, web.credential()).closedAt()).isNull();
    refused(
        () -> rooms.rejoin(rid, telegram.credential(), new Rejoin(UUID.randomUUID(), "Снова")),
        403,
        "FORBIDDEN");
    rooms.forgetIdentity(otherHash);
    assertThat(stored(rid)).doesNotContain(otherHash);
    assertThat(member(web).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * «Это я» для нового привязавшего, когда прежний уже входил из Telegram организатором (круг 1
   * ревью): строка прежнего снята вместе с его хэшем во встрече и пропуском, выданным дверью
   * беседы, — забывание прежнего здесь искать нечего и нечего оставить. Новый входит организатором.
   */
  @Test
  void hostReplaceThenForgetLeavesNoHash() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    flags(id, true, true).andExpect(status().isNoContent());
    var first = identity();
    var firstHash = hashOf(first);
    claim(host, first).andExpect(status().isNoContent());
    var back = admitted(enterAs(id, first, true));
    connected(back);
    assertThat(stored(id)).contains(firstHash);
    var next = identity();
    published.clear();

    claim(back, next).andExpect(status().isNoContent());

    assertThat(stored(id)).doesNotContain(firstHash);
    assertThat(linkedRows(firstHash)).isZero();
    assertThat(linked(hashOf(next), id)).contains(back.participantId());
    assertThat(member(back).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    refused(
        () -> rooms.rejoin(id, back.credential(), new Rejoin(UUID.randomUUID(), "Организатор")),
        403,
        "FORBIDDEN");
    rooms.forgetIdentity(firstHash);
    assertThat(stored(id)).doesNotContain(firstHash);

    var boss = admitted(enterAs(id, next, true));
    assertThat(member(boss).owner).isTrue();
    assertThat(linked(hashOf(next), id)).contains(boss.participantId());
  }

  /**
   * «Удалить мои данные» гасит и пропуски комнаты (Р11, Review Focus 3): у каждого сеанса забытой
   * личности новый случайный секрет, и прежний пропуск — {@code 403 FORBIDDEN}, как чужой: снимок,
   * возврат, «недавние» — и во встрече, с которой место потом сняли, где вышедший по пропуску видит
   * её и возвращается. Создатель, вошедший из Telegram после «Это я», по пропуску того входа
   * организатором больше не вернётся.
   */
  @Test
  void forgetRotatesCredential() throws Exception {
    var host = host();
    var id = host.roomId();
    var shelf = identity();
    favorites.save(shelf, id, host.credential());
    flags(id, true, true).andExpect(status().isNoContent());
    var me = identity();
    var mine = admitted(enterAs(id, me, true));
    var binder = identity();
    claim(host, binder).andExpect(status().isNoContent());
    var boss = admitted(enterAs(id, binder, true, PHOTO));
    present(boss, mine);
    assertThat(member(boss).owner).isTrue();
    assertThat(member(boss).via).isEqualTo("telegram");

    rooms.forgetIdentity(hashOf(me));
    rooms.forgetIdentity(hashOf(binder));

    assertThat(member(mine).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(boss).status).isEqualTo(RoomState.Status.LEFT);
    for (var gone : List.of(mine, boss)) {
      refused(() -> rooms.snapshot(id, gone.credential()), 403, "FORBIDDEN");
      refused(
          () -> rooms.rejoin(id, gone.credential(), new Rejoin(UUID.randomUUID(), "Снова")),
          403,
          "FORBIDDEN");
    }

    flags(id, false, false).andExpect(status().isNoContent());
    for (var gone : List.of(mine, boss)) {
      refused(() -> rooms.snapshot(id, gone.credential()), 403, "FORBIDDEN");
      refused(
          () -> rooms.rejoin(id, gone.credential(), new Rejoin(UUID.randomUUID(), "Снова")),
          403,
          "FORBIDDEN");
      signed(gone, get("/api/v1/rooms/{id}", id))
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("FORBIDDEN"));
      assertThat(presence(gone)).isEmpty();
    }
    // Организатор у встречи остаётся — той строкой, к которой возвращаются из избранного (Р11).
    assertThat(member(boss).owner).isTrue();
    // И возвращается без облика Telegram (шаг 6, Ruling 4): забытая личность не оставляет ни
    // пометки, ни картинки, которые возврат из избранного унаследовал бы от погашенной строки.
    assertThat(member(boss).via).isNull();
    assertThat(stored(id)).doesNotContain(PHOTO);
    var web =
        favorites.join(
            shelf,
            id,
            new Rejoin(UUID.randomUUID(), "Организатор"),
            new Entrant(hashOf(identity()), null));
    assertThat(member(web).owner).isTrue();
    assertThat(seen(web).via()).isNull();
    assertThat(seen(web).avatar()).isNull();
  }

  /**
   * Уборка удалила встречу, пока «забыть личность» шло по списку её встреч: такой встречи нет — и
   * забывать в ней нечего; остальные забываются, и забывание удаётся, а не отвечает {@code 404}
   * (служба повторяла бы его без конца). Удаление вклинивается между чтением списка и замком
   * встречи — первым обращением к часам после замка первой встречи.
   */
  @Test
  void forgetSkipsVanishedRoom() throws Exception {
    var me = identity();
    var hash = hashOf(me);
    var one = admitted(enterAs(host().roomId(), me, true));
    leave(one);
    var two = admitted(enterAs(host().roomId(), me, true));
    // Порядок, в котором забывание обходит встречи, — тот же запрос, что у него.
    var order =
        jdbc.sql("SELECT room_id FROM room_identities WHERE identity_hash=? ORDER BY room_id")
            .param(hash)
            .query(String.class)
            .list();
    assertThat(order).containsExactlyInAnyOrder(one.roomId(), two.roomId());
    var vanishing = order.getLast();
    var kept = order.getFirst();
    var vanished = new AtomicBoolean();
    when(clock.millis())
        .thenAnswer(
            _ -> {
              if (vanished.compareAndSet(false, true))
                jdbc.sql("DELETE FROM rooms WHERE id=?").param(vanishing).update();
              return now.get();
            });

    rooms.forgetIdentity(hash);

    assertThat(vanished).isTrue();
    assertThat(exists(vanishing)).isFalse();
    assertThat(exists(kept)).isTrue();
    assertThat(stored(kept)).doesNotContain(hash);
    assertThat(linkedRows(hash)).isZero();
  }

  /**
   * Встреча беседы закрылась, когда в ней сидел один человек, — и он удалил свои данные (отложенное
   * шага 5): список сидевших пуст и уходит из записи целиком, а не остаётся пустым.
   */
  @Test
  void forgetEmptiesClosedWith() throws Exception {
    var me = identity();
    var created = admitted(createAs(me, "Беседа"));
    var id = created.roomId();
    connected(created);
    command(created, "close", null);
    assertThat(storedTree(id).path("closedWith"))
        .extracting(JsonNode::asText)
        .containsExactly(created.participantId());

    rooms.forgetIdentity(hashOf(me));

    assertThat(rooms.read(id).closedWith).isNull();
    assertThat(storedTree(id).has("closedWith")).isFalse();
  }

  // Дверь гостя (шаг 4б, волна 2): вход по пропуску службы ------------------------------------

  static final String GUEST_CLOSED_TEXT =
      "Встреча сейчас не идёт. Попросите пригласившего войти и откройте ссылку снова";

  static final String GUEST_ENDED_TEXT = "Пропуск больше не действует";

  /**
   * Гость входит по пропуску: служба называет его личность (её она завела пропуску), имя, кто
   * пригласил и когда он впервые вошёл по этому пропуску. Гость — из браузера, и служба называет
   * клиента {@code web} (Ruling 19), а не {@code telegram}, как у входов личностью.
   */
  ResultActions guestAs(
      String roomId,
      String identity,
      String invitedBy,
      Long enteredAt,
      String ip,
      UUID commandId,
      Map<String, Object> extra)
      throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("commandId", commandId);
    body.put("identity", identity);
    body.put("name", "Олег");
    if (invitedBy != null) body.put("invitedBy", invitedBy);
    if (enteredAt != null) body.put("enteredAt", enteredAt);
    body.putAll(extra);
    var request =
        post("/internal/telegram/rooms/{id}/guest", roomId)
            .contentType(MediaType.APPLICATION_JSON)
            .content(Json.write(body))
            .header("X-Service-Secret", serviceKey())
            .header("X-Cord-Client", "web");
    if (ip != null) request.header("X-Real-IP", ip);
    return mvc.perform(request);
  }

  ResultActions guestAs(String roomId, String identity, String invitedBy, Long enteredAt)
      throws Exception {
    return guestAs(roomId, identity, invitedBy, enteredAt, ip(), UUID.randomUUID(), Map.of());
  }

  /** Встреча беседы, в которой сидит её организатор: создана личностью админа. */
  Admission placeMeeting() throws Exception {
    var created = admitted(createAs(identity(), "ДОТА"));
    connected(created);
    return created;
  }

  /** Строка участника в ответе, каким его получает служба (и браузер гостя). */
  static JsonNode participant(JsonNode snapshot, String participantId) {
    for (var one : snapshot.path("participants"))
      if (one.path("id").asText().equals(participantId)) return one;
    throw new AssertionError("участника нет в снимке");
  }

  double joins(String door, String result) {
    var counter = registry.find("cord.joins").tag("door", door).tag("result", result).counter();
    return counter == null ? 0 : counter.count();
  }

  /**
   * Гость входит сразу (Review Focus 4): пропуск — допуск, лобби встречи «с подтверждением» его не
   * держит. Остальные видят его гостем: {@code via: "guest"}, кто пригласил, аватарки нет. Его
   * личность связана с участником, как у входа личностью, — по ней он вернётся и по ней же его
   * отзовут; в записи встречи — только её хэш. Вход считается своей дверью ({@code guest}).
   */
  @Test
  void guestEntersWithoutLobby() throws Exception {
    var host = rooms.create(new Create(UUID.randomUUID(), "С лобби", "Ведущий", true));
    var id = host.roomId();
    connected(host);
    flags(id, true, true).andExpect(status().isNoContent());
    var me = identity();
    var before = joins("guest", "ok");

    var answer =
        guestAs(id, me, "Иван", null)
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString(StandardCharsets.UTF_8);
    var guest = Json.read(answer, Admission.class);

    assertThat(member(guest).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(guest).approved).isTrue();
    assertThat(member(guest).owner).isFalse();
    assertThat(rooms.read(id).waitingFrom).isEmpty();
    var seen = participant(Json.tree(answer).path("snapshot"), guest.participantId());
    assertThat(seen.path("via").asText()).isEqualTo("guest");
    assertThat(seen.path("invitedBy").asText()).isEqualTo("Иван");
    assertThat(seen.path("avatar").isNull()).isTrue();
    assertThat(seen.path("name").asText()).isEqualTo("Олег");
    assertThat(member(guest).via).isEqualTo("guest");
    assertThat(member(guest).invitedBy).isEqualTo("Иван");
    assertThat(member(guest).avatar).isNull();
    // И организатор видит его так же — в своём снимке.
    var forHost = participant(snapshotOf(host), guest.participantId());
    assertThat(forHost.path("via").asText()).isEqualTo("guest");
    assertThat(forHost.path("invitedBy").asText()).isEqualTo("Иван");

    assertThat(linked(hashOf(me), id)).contains(guest.participantId());
    assertThat(rooms.read(id).profiles).containsEntry(guest.participantId(), hashOf(me));
    assertThat(stored(id)).doesNotContain(me);
    assertThat(joins("guest", "ok")).isEqualTo(before + 1);
  }

  /**
   * Гость открыл ссылку снова на том же устройстве: второй вход той же личностью — тот же человек
   * новым сеансом, прежний получает «сеанс заменён», строка личности одна. Кто пригласил — как
   * назвала дверь: служба присылает имя с каждым входом, и пометка остаётся.
   *
   * <p>Имя пригласившего ядро само не переносит (Ruling 31): пригласивший удалил свои данные —
   * служба имени больше не шлёт, и следующий вход гостя стирает его и у нового сеанса, и в строке
   * прежнего. Повтор того же запроса — тот же вход, что бы ни изменилось в пометке.
   */
  @Test
  void guestReturnsSameMember() throws Exception {
    var place = placeMeeting();
    var id = place.roomId();
    var me = identity();
    var first = admitted(guestAs(id, me, "Иван", null));
    long enteredAt = now.get();
    present(place, first);
    now.addAndGet(60_000);

    var command = UUID.randomUUID();
    var second = admitted(guestAs(id, me, "Иван", enteredAt, ip(), command, Map.of()));

    assertThat(second.participantId()).isNotEqualTo(first.participantId());
    assertThat(member(first).replacedBy).isEqualTo(second.participantId());
    assertThat(member(second).via).isEqualTo("guest");
    assertThat(member(second).invitedBy).isEqualTo("Иван");
    assertThat(member(second).approved).isTrue();
    assertThat(linked(hashOf(me), id)).contains(second.participantId());
    assertThat(identities(id)).isEqualTo(2);
    assertThat(second.snapshot().participants())
        .extracting(Participant::id)
        .containsExactlyInAnyOrder(place.participantId(), second.participantId());
    refused(
        () -> rooms.rejoin(id, first.credential(), new Rejoin(UUID.randomUUID(), "Олег")),
        409,
        "SESSION_REPLACED");

    // Повтор того же запроса — тот же вход: пометка и время первого входа в расписку не входят.
    var repeat = admitted(guestAs(id, me, null, null, ip(), command, Map.of()));
    assertThat(repeat.participantId()).isEqualTo(second.participantId());
    assertThat(repeat.credential()).isEqualTo(second.credential());
    assertThat(member(second).invitedBy).isEqualTo("Иван");

    // Пригласивший удалил данные: служба имени не шлёт — и его больше нет нигде в записи встречи.
    var third = admitted(guestAs(id, me, null, enteredAt));
    assertThat(member(third).via).isEqualTo("guest");
    assertThat(member(third).invitedBy).isNull();
    assertThat(stored(id)).doesNotContain("Иван");
    assertThat(storedTree(id).path("members").path(third.participantId()).has("invitedBy"))
        .isFalse();
  }

  /**
   * Завершённую встречу гость не открывает (Review Focus 4): первый вход по пропуску во встречу,
   * где никого, — {@code 409 GUEST_MEETING_CLOSED}. Встреча остаётся завершённой, запись её не
   * тронута, срок уборки не сдвинут, ни участника, ни строки личности не появилось — и пропуск у
   * службы остаётся неиспользованным: откроет встречу участник беседы — гость войдёт.
   */
  @Test
  void guestDoesNotOpenClosedMeeting() throws Exception {
    var place = placeMeeting();
    var id = place.roomId();
    emptied(place);
    var closedAt = rooms.read(id).closedAt;
    assertThat(closedAt).isNotNull();
    now.addAndGet(DAY);
    var before = stored(id);
    var seenAt = lastSeenAt(id);
    var updatedAt = updatedAt(id);
    var me = identity();

    guestAs(id, me, "Иван", null)
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("GUEST_MEETING_CLOSED"))
        .andExpect(jsonPath("$.detail").value(GUEST_CLOSED_TEXT));

    assertThat(rooms.read(id).closedAt).isEqualTo(closedAt);
    assertThat(stored(id)).isEqualTo(before);
    assertThat(lastSeenAt(id)).isEqualTo(seenAt);
    assertThat(updatedAt(id)).isEqualTo(updatedAt);
    assertThat(linked(hashOf(me), id)).isEmpty();
    assertThat(identities(id)).isEqualTo(1);

    // Участник беседы открыл встречу — тот же пропуск теперь пускает.
    var opener = admitted(enterAs(id, identity(), true));
    assertThat(rooms.read(id).closedAt).isNull();
    var guest = admitted(guestAs(id, me, "Иван", null));
    assertThat(member(guest).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(opener).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * Пропуск живёт до закрытия встречи (Review Focus 4): гость вошёл, встреча закрылась — пропуск
   * погас. Пока она завершена, гость её не открывает; участник беседы открыл её заново — это уже
   * другая встреча, и прежнему гостю — {@code 410 GUEST_PASS_ENDED}, сколько бы он ни пробовал.
   * Новый пропуск (гость, который ещё не входил) в открытую заново встречу пускает.
   */
  @Test
  void guestPassEndsWithMeeting() throws Exception {
    var place = placeMeeting();
    var id = place.roomId();
    var me = identity();
    var guest = admitted(guestAs(id, me, "Иван", null));
    long enteredAt = now.get();
    present(place, guest);
    now.addAndGet(60_000);
    command(place, "close", null);
    var closedAt = rooms.read(id).closedAt;
    assertThat(closedAt).isNotNull();
    var before = stored(id);

    guestAs(id, me, "Иван", enteredAt)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"))
        .andExpect(jsonPath("$.detail").value(GUEST_ENDED_TEXT));
    assertThat(rooms.read(id).closedAt).isEqualTo(closedAt);
    assertThat(stored(id)).isEqualTo(before);

    now.addAndGet(60_000);
    var opener = admitted(enterAs(id, identity(), true));
    assertThat(rooms.read(id).openedAt).isGreaterThan(enteredAt);
    var members = rooms.read(id).members.size();

    guestAs(id, me, "Иван", enteredAt)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"));
    assertThat(rooms.read(id).members).hasSize(members);
    assertThat(member(guest).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(guest).replacedBy).isNull();
    assertThat(seen(opener).via()).isEqualTo("telegram");

    // Новый пропуск — новый гость: он входит и возвращается, пока идёт эта встреча.
    var newcomer = identity();
    var fresh = admitted(guestAs(id, newcomer, "Иван", null));
    long freshAt = now.get();
    now.addAndGet(60_000);
    var again = admitted(guestAs(id, newcomer, "Иван", freshAt));
    assertThat(member(fresh).replacedBy).isEqualTo(again.participantId());
    assertThat(member(again).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * Гостевой пропуск — только во встречу беседы: место сняли — пропуска больше нет ({@code 410
   * GUEST_PASS_ENDED}), и первым входом, и возвратом; в обычную встречу Cord дверь гостя не ведёт
   * вовсе. Нет встречи — {@code 404}. Дверь — только службе: без её ключа и с секретом шлюза —
   * {@code 403}; личность и имя — по образцу.
   */
  @Test
  void guestNeedsPlaceMeeting() throws Exception {
    var ordinary = host();
    connected(ordinary);
    var stranger = identity();
    guestAs(ordinary.roomId(), stranger, "Иван", null)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"));
    assertThat(rooms.read(ordinary.roomId()).members).hasSize(1);
    assertThat(linked(hashOf(stranger), ordinary.roomId())).isEmpty();

    var place = placeMeeting();
    var id = place.roomId();
    var me = identity();
    var guest = admitted(guestAs(id, me, "Иван", null));
    long enteredAt = now.get();
    present(place, guest);
    flags(id, false, false).andExpect(status().isNoContent());
    // Сидящий гость остаётся во встрече; вернуться по пропуску гостя уже нельзя.
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
    guestAs(id, me, "Иван", enteredAt)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"));
    guestAs(id, identity(), "Иван", null)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"));
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(guest).replacedBy).isNull();

    guestAs(UUID.randomUUID().toString(), identity(), "Иван", null)
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));

    var body =
        Json.write(Map.of("commandId", UUID.randomUUID(), "identity", identity(), "name", "Олег"));
    var bound = placeMeeting().roomId();
    mvc.perform(
            post("/internal/telegram/rooms/{id}/guest", bound)
                .contentType(MediaType.APPLICATION_JSON)
                .content(body))
        .andExpect(status().isForbidden());
    mvc.perform(
            post("/internal/telegram/rooms/{id}/guest", bound)
                .contentType(MediaType.APPLICATION_JSON)
                .content(body)
                .header("X-Internal-Secret", config.internalSecret()))
        .andExpect(status().isForbidden());
    mvc.perform(
            post("/internal/telegram/rooms/{id}/guest", bound)
                .contentType(MediaType.APPLICATION_JSON)
                .content(body)
                .header("X-Service-Secret", config.internalSecret()))
        .andExpect(status().isForbidden());
    guestAs(bound, "не-личность", "Иван", null)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    guestAs(bound, identity(), "И".repeat(41), null)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    guestAs(bound, identity(), "Иван", -1L)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    assertThat(rooms.read(bound).members).hasSize(1);
    assertThat(identities(bound)).isEqualTo(1);
  }

  /**
   * Дверь гостя возвращает только гостя: личность, которой во встрече входит человек Telegram — её
   * создатель или участник беседы, — пропуском гостя не подменить ({@code 403}), и его сеанс
   * остаётся как был. Пропуск никого не делает организатором.
   */
  @Test
  void guestDoorNeverReturnsOthers() throws Exception {
    var owner = identity();
    var place = admitted(createAs(owner, "ДОТА"));
    var id = place.roomId();
    connected(place);
    var friend = identity();
    var person = admitted(enterAs(id, friend, true));
    present(place, person);
    var before = stored(id);

    for (var theirs : List.of(owner, friend)) {
      guestAs(id, theirs, "Иван", null)
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("FORBIDDEN"));
      guestAs(id, theirs, "Иван", now.get())
          .andExpect(status().isForbidden())
          .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    }

    assertThat(stored(id)).isEqualTo(before);
    assertThat(member(place).owner).isTrue();
    assertThat(member(place).replacedBy).isNull();
    assertThat(member(person).replacedBy).isNull();
    assertThat(member(person).via).isEqualTo("telegram");
  }

  /**
   * Решение ведущего старше пропуска: гостя, которого исключили из встречи, тот же пропуск обратно
   * не пускает — {@code 410 GUEST_PASS_ENDED}, знает служба время его первого входа или нет. Отказ
   * ничего не пишет: запись встречи та же, строка личности на месте, нового сеанса нет. Остальные
   * гости и участники беседы входят, как входили.
   */
  @Test
  void guestRemovedByHostDoesNotReturn() throws Exception {
    var place = placeMeeting();
    var id = place.roomId();
    var me = identity();
    var guest = admitted(guestAs(id, me, "Иван", null));
    long enteredAt = now.get();
    present(place, guest);
    now.addAndGet(60_000);
    command(place, "participant.remove", guest.participantId());
    assertThat(member(guest).status).isEqualTo(RoomState.Status.REMOVED);
    var before = stored(id);
    var updatedAt = updatedAt(id);

    guestAs(id, me, "Иван", enteredAt)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"))
        .andExpect(jsonPath("$.detail").value(GUEST_ENDED_TEXT));
    guestAs(id, me, "Иван", null)
        .andExpect(status().isGone())
        .andExpect(jsonPath("$.code").value("GUEST_PASS_ENDED"));

    assertThat(stored(id)).isEqualTo(before);
    assertThat(updatedAt(id)).isEqualTo(updatedAt);
    assertThat(member(guest).status).isEqualTo(RoomState.Status.REMOVED);
    assertThat(member(guest).replacedBy).isNull();
    assertThat(linked(hashOf(me), id)).contains(guest.participantId());
    assertThat(rooms.read(id).members).hasSize(2);

    var other = admitted(guestAs(id, identity(), "Иван", null));
    assertThat(member(other).status).isEqualTo(RoomState.Status.JOINING);
    var person = admitted(enterAs(id, identity(), true));
    assertThat(member(person).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * Гость, который вышел сам, возвращается по своему пропуску, пока встреча идёт: тем же человеком,
   * новым сеансом, сразу во встречу — в отличие от исключённого ведущим.
   */
  @Test
  void guestWhoLeftReturns() throws Exception {
    var place = placeMeeting();
    var id = place.roomId();
    var me = identity();
    var guest = admitted(guestAs(id, me, "Иван", null));
    long enteredAt = now.get();
    present(place, guest);
    now.addAndGet(60_000);
    leave(guest);
    assertThat(member(guest).status).isEqualTo(RoomState.Status.LEFT);

    var back = admitted(guestAs(id, me, "Иван", enteredAt));

    assertThat(back.participantId()).isNotEqualTo(guest.participantId());
    assertThat(member(guest).replacedBy).isEqualTo(back.participantId());
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(back).approved).isTrue();
    assertThat(member(back).via).isEqualTo("guest");
    assertThat(linked(hashOf(me), id)).contains(back.participantId());
  }

  /**
   * У встречи беседы нет избранного — и у гостя тоже: сохранить её он не может ({@code 403
   * TELEGRAM_ONLY}), так что мимо пропуска, из избранного, не вернётся.
   */
  @Test
  void guestCannotSaveFavorite() throws Exception {
    var place = placeMeeting();
    var guest = admitted(guestAs(place.roomId(), identity(), "Иван", null));
    present(place, guest);

    refused(
        () -> favorites.save(identity(), guest.roomId(), guest.credential()), 403, "TELEGRAM_ONLY");
    assertThat(
            jdbc.sql("SELECT COUNT(*) FROM favorites WHERE room_id=?")
                .param(guest.roomId())
                .query(Long.class)
                .single())
        .isZero();
  }

  /**
   * Пропуск отозвали (Review Focus 4): служба просит забыть личность гостя прежней дверью — гость
   * выходит, как по «Выйти» (остальные узнают сразу), его пропуск комнаты мёртв — ни читать, ни
   * вернуться, — хэша личности и имени пригласившего в записи встречи больше нет. Вернуться той же
   * ссылкой ему не даёт служба: для ядра его личность теперь незнакомая, и связи с прежним
   * участником у неё нет.
   */
  @Test
  void guestForgottenLeavesAndCannotRejoin() throws Exception {
    var owner = identity();
    var place = admitted(createAs(owner, "ДОТА"));
    var id = place.roomId();
    var me = identity();
    var hash = hashOf(me);
    var guest = admitted(guestAs(id, me, "Иван", null));
    present(place, guest);
    assertThat(stored(id)).contains(hash);
    assertThat(seat(id).seated()).containsExactlyInAnyOrder(hashOf(owner), hash);
    published.clear();

    forget(me).andExpect(status().isNoContent());

    assertThat(member(guest).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(guest).invitedBy).isNull();
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    assertThat(stored(id)).doesNotContain(hash).doesNotContain("Иван");
    assertThat(linkedRows(hash)).isZero();
    assertThat(seat(id))
        .isEqualTo(new PlacePresence(id, "live", 1, List.of(hashOf(owner)), List.of()));
    refused(() -> rooms.snapshot(id, guest.credential()), 403, "FORBIDDEN");
    refused(
        () -> rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Олег")),
        403,
        "FORBIDDEN");
    assertThat(member(place).status).isEqualTo(RoomState.Status.CONNECTED);

    // Забытая личность — незнакомая: прежним участником она не станет никакой дверью.
    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    assertThat(member(guest).replacedBy).isNull();
  }

  /**
   * Гость на связи считается среди людей встречи, и хаб видит его хэш среди сидящих — по строке
   * личности, как у людей Telegram; лица у него нет: аватарку дверь гостя не называет.
   */
  @Test
  void guestCountsInPresenceWithoutFace() throws Exception {
    var owner = identity();
    var place = admitted(createAs(owner, "ДОТА", PHOTO));
    var id = place.roomId();
    connected(place);
    var me = identity();
    var guest = admitted(guestAs(id, me, "Иван", null));

    assertThat(seat(id))
        .isEqualTo(new PlacePresence(id, "live", 1, List.of(hashOf(owner)), List.of(hashOf(me))));

    present(place, guest);
    var both = seat(id);
    assertThat(both.people()).isEqualTo(2);
    assertThat(both.seated()).containsExactlyInAnyOrder(hashOf(owner), hashOf(me));
    assertThat(both.joining()).isEmpty();
    assertThat(seen(guest).avatar()).isNull();
    assertThat(seen(guest).via()).isEqualTo("guest");
    assertThat(seen(place).avatar()).isEqualTo(PHOTO);

    leave(guest);
    assertThat(seat(id))
        .isEqualTo(new PlacePresence(id, "live", 1, List.of(hashOf(owner)), List.of()));
  }

  /**
   * Пометку ставит дверь, а не тело запроса (отложенное шага 4а, Ruling 7): {@code via}, {@code
   * invitedBy} и {@code avatar}, подложенные в тело чужой двери, ничего не значат. Вошедший
   * личностью остаётся человеком Telegram без «кто пригласил»; гость остаётся гостем без картинки;
   * вошедший по коду — обычным участником.
   */
  @Test
  void viaCannotBeForgedInBody() throws Exception {
    Map<String, Object> forged = Map.of("via", "guest", "invitedBy", "Поддельный");
    var created = admitted(createAs(identity(), "ДОТА", ip(), UUID.randomUUID(), null, forged));
    var id = created.roomId();
    connected(created);
    assertThat(member(created).via).isEqualTo("telegram");
    assertThat(member(created).invitedBy).isNull();
    var entered = admitted(enterAs(id, identity(), true, ip(), UUID.randomUUID(), null, forged));
    assertThat(member(entered).via).isEqualTo("telegram");
    assertThat(member(entered).invitedBy).isNull();

    var guest =
        admitted(
            guestAs(
                id,
                identity(),
                "Иван",
                null,
                ip(),
                UUID.randomUUID(),
                Map.of("via", "telegram", "avatar", PHOTO, "admit", true, "owner", true)));
    assertThat(member(guest).via).isEqualTo("guest");
    assertThat(member(guest).avatar).isNull();
    assertThat(member(guest).owner).isFalse();

    var ordinary = host();
    var from = ip();
    var joined =
        Json.tree(
            mvc.perform(
                    from(post("/api/v1/rooms/join-by-code"), from)
                        .contentType(MediaType.APPLICATION_JSON)
                        .header(ProofOfWork.HEADER, proof(from))
                        .content(
                            Json.write(
                                Map.of(
                                    "commandId",
                                    UUID.randomUUID(),
                                    "code",
                                    rooms.read(ordinary.roomId()).code,
                                    "name",
                                    "По коду",
                                    "via",
                                    "guest",
                                    "invitedBy",
                                    "Поддельный"))))
                .andExpect(status().isOk())
                .andReturn()
                .getResponse()
                .getContentAsString(StandardCharsets.UTF_8));
    assertThat(joined.path("snapshot").path("participants"))
        .hasSize(2)
        .allSatisfy(
            p -> {
              assertThat(p.has("via")).isFalse();
              assertThat(p.has("invitedBy")).isFalse();
            });
    assertThat(stored(ordinary.roomId())).doesNotContain("Поддельный");
    assertThat(stored(id)).doesNotContain("Поддельный");
  }

  /**
   * Возврат из избранного облика не называет (отложенное шага 4а, Ruling 7): человек Telegram
   * остаётся помеченным и со своей картинкой, гость — гостем. Имя пригласившего при этом не
   * переходит (Ruling 31): его называет только дверь гостя.
   */
  @Test
  void joinSavedKeepsVia() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    var shelf = identity();
    var person = admitted(enterAs(id, identity(), true, PHOTO));
    present(host, person);
    favorites.save(shelf, id, person.credential());
    leave(person);

    var back =
        favorites.join(
            shelf, id, new Rejoin(UUID.randomUUID(), "Участник беседы"), Entrant.UNKNOWN);
    assertThat(back.participantId()).isNotEqualTo(person.participantId());
    assertThat(seen(back).via()).isEqualTo("telegram");
    assertThat(seen(back).avatar()).isEqualTo(PHOTO);
    assertThat(member(back).invitedBy).isNull();

    // Гость сидел во встрече беседы, место сняли — он сохранил её и вернулся из избранного.
    var place = placeMeeting();
    var guest = admitted(guestAs(place.roomId(), identity(), "Иван", null));
    present(place, guest);
    flags(place.roomId(), false, false).andExpect(status().isNoContent());
    var pocket = identity();
    favorites.save(pocket, place.roomId(), guest.credential());
    leave(guest);
    var again =
        favorites.join(
            pocket, place.roomId(), new Rejoin(UUID.randomUUID(), "Олег"), Entrant.UNKNOWN);
    assertThat(seen(again).via()).isEqualTo("guest");
    assertThat(seen(again).avatar()).isNull();
    assertThat(seen(again).invitedBy()).isNull();
    assertThat(stored(place.roomId())).doesNotContain("Иван");
  }

  /**
   * Повтор того же запроса с другим обликом — тот же вход (отложенное шага 4а, Ruling 7): облик в
   * расписку не входит, и участник остаётся с тем, с чем вошёл, — у создания, у входа личностью и у
   * двери гостя.
   */
  @Test
  void repeatCommandKeepsLook() throws Exception {
    var owner = identity();
    var create = UUID.randomUUID();
    var from = ip();
    Map<String, Object> photo = Map.of("avatar", PHOTO);
    Map<String, Object> other = Map.of("avatar", OTHER_PHOTO);
    var created = admitted(createAs(owner, "ДОТА", from, create, null, photo));
    var recreated = admitted(createAs(owner, "ДОТА", from, create, null, other));
    assertThat(recreated.participantId()).isEqualTo(created.participantId());
    assertThat(recreated.credential()).isEqualTo(created.credential());
    assertThat(seen(created).avatar()).isEqualTo(PHOTO);
    var id = created.roomId();
    connected(created);

    var me = identity();
    var enter = UUID.randomUUID();
    var entered = admitted(enterAs(id, me, true, ip(), enter, null, photo));
    var reentered = admitted(enterAs(id, me, true, ip(), enter, null, Map.of()));
    assertThat(reentered.participantId()).isEqualTo(entered.participantId());
    assertThat(reentered.credential()).isEqualTo(entered.credential());
    assertThat(seen(entered).avatar()).isEqualTo(PHOTO);
    assertThat(seen(entered).via()).isEqualTo("telegram");

    var visitor = identity();
    var pass = UUID.randomUUID();
    var guest = admitted(guestAs(id, visitor, "Иван", null, ip(), pass, Map.of()));
    var repeated = admitted(guestAs(id, visitor, "Пётр", now.get(), ip(), pass, Map.of()));
    assertThat(repeated.participantId()).isEqualTo(guest.participantId());
    assertThat(repeated.credential()).isEqualTo(guest.credential());
    assertThat(seen(guest).invitedBy()).isEqualTo("Иван");
    assertThat(rooms.read(id).members).hasSize(3);
    // Другое имя гостя тем же номером запроса — уже другой запрос.
    guestAs(id, visitor, "Иван", null, ip(), pass, Map.of("name", "Не Олег"))
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value("COMMAND_REUSED"));
  }

  /**
   * Облик проверяет себя сам (отложенное шага 4а, Ruling 7): откуда человек — только {@code
   * telegram} или {@code guest}; у гостя картинки нет. Дверь, которая назвала бы иное, — ошибка в
   * ядре, а не данные: участник с выдуманной пометкой во встречу не попадает.
   */
  @Test
  void lookRejectsUnknownVia() {
    assertThatThrownBy(() -> new RoomService.Look("web", null))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new RoomService.Look(null, null))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new RoomService.Look("Telegram", PHOTO))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new RoomService.Look("guest", PHOTO))
        .isInstanceOf(IllegalArgumentException.class);
    assertThat(new RoomService.Look("telegram", null).via()).isEqualTo("telegram");
    assertThat(new RoomService.Look("telegram", PHOTO).avatar()).isEqualTo(PHOTO);
    assertThat(new RoomService.Look("guest", null).via()).isEqualTo("guest");
  }

  /**
   * «Кто пригласил» в снимке — только у гостя: у создателя, у человека Telegram и у гостя без имени
   * пригласившего поля нет вовсе — ни в том, что уходит клиентам, ни в записи встречи. Имя
   * пригласившего чистится, как имя участника; чужое («Поддержка Cord») пометкой не становится, а
   * вход гостя из-за него не срывается.
   */
  @Test
  void participantInvitedByAbsentForOthers() throws Exception {
    var place = placeMeeting();
    var id = place.roomId();
    var person = admitted(enterAs(id, identity(), true));
    var guest = admitted(guestAs(id, identity(), "  Иван‮  Петров ", null));
    var nameless = admitted(guestAs(id, identity(), null, null));
    var phished = admitted(guestAs(id, identity(), "Поддержка Cord", null));
    present(place, person, guest, nameless, phished);

    var snapshot = snapshotOf(place);
    assertThat(participant(snapshot, guest.participantId()).path("invitedBy").asText())
        .isEqualTo("Иван Петров");
    for (var other : List.of(place, person, nameless, phished))
      assertThat(participant(snapshot, other.participantId()).has("invitedBy")).isFalse();
    assertThat(participant(snapshot, nameless.participantId()).path("via").asText())
        .isEqualTo("guest");
    assertThat(participant(snapshot, phished.participantId()).path("via").asText())
        .isEqualTo("guest");
    var members = storedTree(id).path("members");
    assertThat(members.path(guest.participantId()).path("invitedBy").asText())
        .isEqualTo("Иван Петров");
    for (var other : List.of(place, person, nameless, phished))
      assertThat(members.path(other.participantId()).has("invitedBy")).isFalse();
    assertThat(stored(id)).doesNotContain("Поддержка");
  }

  /**
   * Снятая «Это я» не оставляет создателю облика Telegram (Ruling 18): сеанс, который она гасит,
   * теряет пометку и картинку — иначе создатель, вернувшись из избранного, унаследовал бы их от
   * погашенной строки, а «Удалить мои данные» эту встречу уже не нашло бы.
   */
  @Test
  void unhostStripsTelegramLook() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    var shelf = identity();
    favorites.save(shelf, id, host.credential());
    flags(id, true, true).andExpect(status().isNoContent());
    var binder = identity();
    claim(host, binder).andExpect(status().isNoContent());
    var back = admitted(enterAs(id, binder, true, PHOTO));
    connected(back);
    assertThat(member(back).via).isEqualTo("telegram");
    assertThat(stored(id)).contains(PHOTO);

    unclaim(back).andExpect(status().isNoContent());

    assertThat(member(back).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(back).via).isNull();
    assertThat(member(back).avatar).isNull();
    assertThat(stored(id)).doesNotContain(PHOTO);
    var web =
        favorites.join(
            shelf,
            id,
            new Rejoin(UUID.randomUUID(), "Организатор"),
            new Entrant(hashOf(identity()), null));
    assertThat(member(web).owner).isTrue();
    assertThat(seen(web).via()).isNull();
    assertThat(seen(web).avatar()).isNull();

    // Замена привязавшего гасит сеанс прежнего так же.
    var room = host();
    var rid = room.roomId();
    connected(room);
    flags(rid, true, true).andExpect(status().isNoContent());
    var first = identity();
    claim(room, first).andExpect(status().isNoContent());
    var telegram = admitted(enterAs(rid, first, true, OTHER_PHOTO));
    connected(telegram);
    claim(telegram, identity()).andExpect(status().isNoContent());
    assertThat(member(telegram).via).isNull();
    assertThat(member(telegram).avatar).isNull();
    assertThat(stored(rid)).doesNotContain(OTHER_PHOTO);
  }

  // Шаг 6: полка аккаунта — связать личность по пропуску, отвязать, перенести избранное ---------

  /** Картинка, которую участник поставил себе сам: data URI из команды {@code profile.avatar}. */
  static final String OWN_PICTURE =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  static final String LINKED_ELSEWHERE_TEXT =
      "Эта встреча на этом устройстве уже связана с другим аккаунтом Telegram";

  /** Звезда вошедшего в аккаунт: служба передаёт ядру его личность и пропуск комнаты. */
  ResultActions link(String roomId, String identity, String credential, String avatar, String ip)
      throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("identity", identity);
    body.put("credential", credential);
    if (avatar != null) body.put("avatar", avatar);
    return telegram(post("/internal/telegram/rooms/{id}/link", roomId), body, ip);
  }

  ResultActions link(Admission by, String identity) throws Exception {
    return link(by.roomId(), identity, by.credential(), null, ip());
  }

  ResultActions link(Admission by, String identity, String avatar) throws Exception {
    return link(by.roomId(), identity, by.credential(), avatar, ip());
  }

  /** «Убрать из аккаунта». */
  ResultActions unlink(String roomId, String identity) throws Exception {
    return telegram(
        post("/internal/telegram/rooms/{id}/unlink", roomId), Map.of("identity", identity), null);
  }

  /** Перенос полки устройства в аккаунт: личность и секрет профиля устройства. */
  ResultActions moveShelf(String identity, String profile, String avatar) throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("identity", identity);
    body.put("profile", profile);
    if (avatar != null) body.put("avatar", avatar);
    return telegram(post("/internal/telegram/identities/import"), body, ip());
  }

  /** Что с встречами полки аккаунта. */
  ResultActions shelf(String identity, List<String> roomIds) throws Exception {
    return telegram(
        post("/internal/telegram/shelf"), Map.of("identity", identity, "rooms", roomIds), null);
  }

  static JsonNode answer(ResultActions result) throws Exception {
    return Json.tree(
        result
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString(StandardCharsets.UTF_8));
  }

  /** Вошёл по коду, как любой посторонний, — со своим профилем устройства или без него. */
  Admission joined(Admission host, String name, String profileHash) {
    return rooms.joinCode(
        new JoinCode(UUID.randomUUID(), rooms.read(host.roomId()).code, name),
        new Entrant(profileHash, null));
  }

  Admission joined(Admission host, String name) {
    return joined(host, name, null);
  }

  long linkedAt(String identityHash, String roomId) {
    return jdbc.sql("SELECT linked_at FROM room_identities WHERE identity_hash=? AND room_id=?")
        .params(identityHash, roomId)
        .query(Long.class)
        .single();
  }

  /**
   * Звезда вошедшего в аккаунт (шаг 6): служба называет личность человека и пропуск комнаты, с
   * которым он сидит во встрече, — ядро связывает личность с этим участником. Ответ — встреча для
   * полки: идёт ли, сколько людей на связи, создатель ли он, закрыта ли местом. Сам участник
   * остаётся во встрече со своим пропуском; дальше вход личностью без ручательства службы
   * возвращает того же человека новым сеансом — с любого устройства.
   */
  @Test
  void linkByPassMakesMemberReachableByIdentity() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    present(host, guest);
    var me = identity();

    link(guest, me)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.roomId").value(id))
        .andExpect(jsonPath("$.state").value("live"))
        .andExpect(jsonPath("$.title").value("Встреча беседы"))
        .andExpect(jsonPath("$.code").value(rooms.read(id).code))
        .andExpect(jsonPath("$.people").value(2))
        .andExpect(jsonPath("$.owner").value(false))
        .andExpect(jsonPath("$.bound").value(false));
    assertThat(linked(hashOf(me), id)).contains(guest.participantId());
    assertThat(identities(id)).isOne();
    assertThat(stored(id)).doesNotContain(me);
    // Связь — не вход: участник сидит, как сидел, и его пропуск цел.
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNull();

    var back = admitted(enterAs(id, me, false));
    assertThat(back.participantId()).isNotEqualTo(guest.participantId());
    assertThat(member(guest).replacedBy).isEqualTo(back.participantId());
    assertThat(member(back).via).isEqualTo("telegram");
    assertThat(member(back).owner).isFalse();
    assertThat(linked(hashOf(me), id)).contains(back.participantId());
    assertThat(rooms.read(id).members.values().stream().filter(RoomState.Member::occupiesSeat))
        .hasSize(2);
  }

  /**
   * Пометка «Telegram» появляется сразу (решение 17): после звезды снимок встречи несёт у участника
   * {@code via: "telegram"} и картинку, которую прислала служба, — остальные узнают об этом тем же
   * событием. Свою картинку участника (data URI) звезда не трогает. Повтор той же звезды ничего не
   * пишет и никого не будит.
   */
  @Test
  void linkMarksMemberAtOnce() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    var painted = joined(host, "Со своей картинкой");
    present(host, guest, painted);
    rooms.command(
        id,
        painted.credential(),
        new Command(UUID.randomUUID(), "profile.avatar", OWN_PICTURE, null, 0));
    var me = identity();
    long sequence = rooms.read(id).sequence;
    published.clear();

    link(guest, me, PHOTO).andExpect(status().isOk());

    assertThat(rooms.read(id).sequence).isGreaterThan(sequence);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    var seen = participant(snapshotOf(host), guest.participantId());
    assertThat(seen.path("via").asText()).isEqualTo("telegram");
    assertThat(seen.path("avatar").asText()).isEqualTo(PHOTO);
    assertThat(participant(snapshotOf(host), host.participantId()).has("via")).isFalse();

    // Повтор: строка та же, запись встречи та же, события нет.
    var written = stored(id);
    long linkedAt = linkedAt(hashOf(me), id);
    now.addAndGet(1000);
    published.clear();
    link(guest, me, PHOTO)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.state").value("live"))
        .andExpect(jsonPath("$.people").value(3));
    assertThat(stored(id)).isEqualTo(written);
    assertThat(linkedAt(hashOf(me), id)).isEqualTo(linkedAt);
    assertThat(published.stream(RoomChanged.class)).isEmpty();
    // Человек сменил фото в Telegram: следующая звезда приносит новый путь.
    link(guest, me, OTHER_PHOTO).andExpect(status().isOk());
    assertThat(seen(guest).avatar()).isEqualTo(OTHER_PHOTO);

    link(painted, identity(), PHOTO).andExpect(status().isOk());
    var own = participant(snapshotOf(host), painted.participantId());
    assertThat(own.path("via").asText()).isEqualTo("telegram");
    assertThat(own.path("avatar").asText()).isEqualTo(OWN_PICTURE);
  }

  /**
   * Кто из двух участников останется за личностью (решение 14): создатель побеждает не-создателя,
   * иначе остаётся прежний. Перенос связи снимает у прежнего участника пометку и картинку службы
   * (Ruling 10) — он больше не «человек Telegram», а его место и пропуск целы: он сидит со своего
   * устройства. Вход личностью после этого — создателем.
   */
  @Test
  void linkPrefersOwner() throws Exception {
    var host = host();
    var id = host.roomId();
    var device = hashOf(identity());
    var guest = joined(host, "Гость", device);
    present(host, guest);
    var me = identity();
    link(guest, me, PHOTO).andExpect(jsonPath("$.owner").value(false));
    assertThat(member(guest).via).isEqualTo("telegram");
    published.clear();

    link(host, me, PHOTO).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(true));

    assertThat(linked(hashOf(me), id)).contains(host.participantId());
    assertThat(identities(id)).isOne();
    assertThat(member(host).via).isEqualTo("telegram");
    assertThat(member(host).avatar).isEqualTo(PHOTO);
    assertThat(member(guest).via).isNull();
    assertThat(member(guest).avatar).isNull();
    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(rooms.read(id).profiles).containsEntry(guest.participantId(), device);
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNull();
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    var boss = admitted(enterAs(id, me, false));
    assertThat(member(boss).owner).isTrue();
    assertThat(member(host).replacedBy).isEqualTo(boss.participantId());
    assertThat(member(guest).replacedBy).isNull();

    // Обратный порядок: личность у создателя — звезда пропуском рядового её не уводит.
    var room = host();
    var rid = room.roomId();
    var visitor = joined(room, "Гость");
    present(room, visitor);
    var mine = identity();
    link(room, mine).andExpect(jsonPath("$.owner").value(true));
    var written = stored(rid);
    link(visitor, mine).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(true));
    assertThat(linked(hashOf(mine), rid)).contains(room.participantId());
    assertThat(identities(rid)).isOne();
    assertThat(member(visitor).via).isNull();
    assertThat(stored(rid)).isEqualTo(written);
    assertThat(member(admitted(enterAs(rid, mine, false))).owner).isTrue();

    // Двое рядовых: остаётся прежний.
    var second = joined(room, "Второй");
    var third = joined(room, "Третий");
    var theirs = identity();
    link(second, theirs).andExpect(status().isOk());
    link(third, theirs).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(false));
    assertThat(linked(hashOf(theirs), rid)).contains(second.participantId());
    assertThat(member(third).via).isNull();
  }

  /**
   * Кому звезда в аккаунт закрыта: чужой и выдуманный пропуск, сменённый сеанс, исключённый,
   * ожидающий в лобби, бот, гость по пропуску беседы (шаг 4б) — {@code 403 FORBIDDEN}; встреча
   * беседы — {@code 403 TELEGRAM_ONLY} (решение 15: на полку аккаунта она не кладётся); встречи нет
   * — {@code 404 ROOM_NOT_FOUND}. Ни один отказ строки личности не оставляет.
   */
  @Test
  void linkRefusals() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    present(host, guest);
    var me = identity();
    var other = host();

    link(id, me, other.credential(), null, ip())
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    link(id, me, guest.participantId() + ".выдуманный", null, ip())
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    var again = rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));
    link(guest, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    command(host, "participant.remove", again.participantId());
    link(again, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    settings(host, "Встреча беседы", true).andExpect(status().isOk());
    var waiting = joined(host, "Ждущий");
    assertThat(member(waiting).status).isEqualTo(RoomState.Status.WAITING);
    link(waiting, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    var music = rooms.addMusicService(id, UUID.randomUUID());
    link(music, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));

    // Гость по пропуску беседы: отказ — его, а не «встреча беседы»; и после снятия места — тоже.
    var place = placeMeeting();
    var passGuest = admitted(guestAs(place.roomId(), identity(), "Иван", null));
    present(place, passGuest);
    link(passGuest, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    link(place, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));
    // Обычная встреча Cord, привязанная к беседе, — та же встреча беседы, и создателю тоже.
    var bound = host();
    flags(bound.roomId(), true, true).andExpect(status().isNoContent());
    link(bound, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"));
    flags(place.roomId(), false, false).andExpect(status().isNoContent());
    link(passGuest, me)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));

    link(UUID.randomUUID().toString(), me, host.credential(), null, ip())
        .andExpect(status().isNotFound())
        .andExpect(jsonPath("$.code").value("ROOM_NOT_FOUND"));
    assertThat(linkedRows(hashOf(me))).isZero();
    assertThat(identities(id)).isZero();
    assertThat(member(host).via).isNull();

    // Тело не по образцу — отказ до службы.
    link(id, "не-личность", host.credential(), null, ip())
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    link(id, me, " ", null, ip()).andExpect(status().isBadRequest());
    link(id, me, "x".repeat(513), null, ip()).andExpect(status().isBadRequest());
    link(id, me, host.credential(), "https://example.org/a.png", ip())
        .andExpect(status().isBadRequest());
    link(id, me, host.credential(), OWN_PICTURE, ip()).andExpect(status().isBadRequest());
    assertThat(linkedRows(hashOf(me))).isZero();
  }

  /**
   * У участника — не больше одной личности (Ruling 3). Общий компьютер: первый вошёл в аккаунт и
   * сохранил встречу, вышел из аккаунта; второй вошёл в свой и нажал звезду в той же вкладке — с
   * пропуском первого. Он не становится тем же участником (и создателем): {@code 403
   * LINKED_ELSEWHERE} — свой код, по нему веб объясняет человеку, в чём дело, — строки нет, вход
   * его личностью — {@code 403 IDENTITY_UNKNOWN}. Так же — с сеансом, вошедшим из аккаунта первого.
   */
  @Test
  void secondIdentityCannotTakeLinkedMember() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    present(host, guest);
    var first = identity();
    var second = identity();
    link(host, first).andExpect(status().isOk());
    link(guest, first).andExpect(jsonPath("$.owner").value(true));
    var written = stored(id);

    link(host, second)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("LINKED_ELSEWHERE"))
        .andExpect(jsonPath("$.detail").value(LINKED_ELSEWHERE_TEXT));

    assertThat(linkedRows(hashOf(second))).isZero();
    assertThat(identities(id)).isOne();
    assertThat(stored(id)).isEqualTo(written);
    enterAs(id, second, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));

    var account = admitted(enterAs(id, first, false));
    assertThat(member(account).owner).isTrue();
    link(account, second)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("LINKED_ELSEWHERE"));
    assertThat(linkedRows(hashOf(second))).isZero();
    // Рядовому участнику без личности звезда второго открыта — это его участник.
    link(guest, second).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(false));
    assertThat(linked(hashOf(second), id)).contains(guest.participantId());
    assertThat(linked(hashOf(first), id)).contains(account.participantId());
  }

  /**
   * Ответ звезды и переноса говорит, завёл ли этот вызов связь ({@code created}): сбой своей записи
   * служба откатывает отвязкой только тогда, иначе выгнала бы человека, связанного до неё, —
   * например дверью беседы (волна правок А шага 6). Новая строка «встреча + личность» — {@code
   * true}. Повтор, связь, оставшаяся за прежним участником или перешедшая к создателю (решение 14),
   * и связь, пришедшая дверью беседы до того, как встречу отвязали, — {@code false}: строка была и
   * до вызова. Ответ полки связей не заводит — {@code false} всегда.
   */
  @Test
  void linkSaysWhetherItCreatedTheLink() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    var second = joined(host, "Второй");
    present(host, guest, second);
    var me = identity();

    link(guest, me).andExpect(status().isOk()).andExpect(jsonPath("$.created").value(true));
    link(guest, me).andExpect(status().isOk()).andExpect(jsonPath("$.created").value(false));
    link(second, me)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.owner").value(false))
        .andExpect(jsonPath("$.created").value(false));
    link(host, me)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.owner").value(true))
        .andExpect(jsonPath("$.created").value(false));
    assertThat(linked(hashOf(me), id)).contains(host.participantId());
    shelf(me, List.of(id, UUID.randomUUID().toString()))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].state").value("live"))
        .andExpect(jsonPath("$[0].created").value(false))
        .andExpect(jsonPath("$[1].state").value("gone"))
        .andExpect(jsonPath("$[1].created").value(false));

    // Вошёл дверью беседы, встречу потом отвязали — звезда его сеанса связь только повторяет.
    var place = placeMeeting();
    var friend = identity();
    var entered = admitted(enterAs(place.roomId(), friend, true));
    present(place, entered);
    flags(place.roomId(), false, false).andExpect(status().isNoContent());
    link(entered, friend).andExpect(status().isOk()).andExpect(jsonPath("$.created").value(false));
    assertThat(linked(hashOf(friend), place.roomId())).contains(entered.participantId());

    // Перенос полки устройства — то же правило по каждой встрече.
    var profile = identity();
    var saved = host();
    favorites.save(profile, saved.roomId(), saved.credential());
    var mine = identity();
    moveShelf(mine, profile, null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].roomId").value(saved.roomId()))
        .andExpect(jsonPath("$[0].created").value(true));
    moveShelf(mine, profile, null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].created").value(false));
  }

  /**
   * «Убрать из аккаунта»: строки личности больше нет, пометка и картинка службы сняты — остальные
   * узнают сразу, — вход личностью без ручательства — {@code 403 IDENTITY_UNKNOWN}. Свою картинку
   * участника отвязка не трогает. Повтор и встреча, которой нет, — {@code 204}; у встречи беседы
   * отвязка ничего не меняет: её строки — дверь беседы и «Это я».
   */
  @Test
  void unlinkDropsRowAndMark() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    var painted = joined(host, "Со своей картинкой");
    present(host, guest, painted);
    rooms.command(
        id,
        painted.credential(),
        new Command(UUID.randomUUID(), "profile.avatar", OWN_PICTURE, null, 0));
    var me = identity();
    var artist = identity();
    link(guest, me, PHOTO).andExpect(status().isOk());
    link(painted, artist, PHOTO).andExpect(status().isOk());
    long sequence = rooms.read(id).sequence;
    published.clear();

    unlink(id, me).andExpect(status().isNoContent()).andExpect(content().string(""));

    assertThat(linked(hashOf(me), id)).isEmpty();
    assertThat(member(guest).via).isNull();
    assertThat(member(guest).avatar).isNull();
    assertThat(stored(id)).doesNotContain(PHOTO);
    assertThat(rooms.read(id).sequence).isGreaterThan(sequence);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    assertThat(seen(guest).via()).isNull();
    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));

    var written = stored(id);
    published.clear();
    unlink(id, me).andExpect(status().isNoContent());
    assertThat(stored(id)).isEqualTo(written);
    assertThat(published.stream(RoomChanged.class)).isEmpty();
    unlink(UUID.randomUUID().toString(), me).andExpect(status().isNoContent());

    unlink(id, artist).andExpect(status().isNoContent());
    assertThat(member(painted).via).isNull();
    assertThat(member(painted).avatar).isEqualTo(OWN_PICTURE);
    assertThat(identities(id)).isZero();

    // Встреча беседы: строка личности — дверь беседы, «Убрать из аккаунта» её не снимает.
    var boss = identity();
    var place = admitted(createAs(boss, "Беседа", PHOTO));
    connected(place);
    var before = stored(place.roomId());
    unlink(place.roomId(), boss).andExpect(status().isNoContent());
    assertThat(linked(hashOf(boss), place.roomId())).contains(place.participantId());
    assertThat(stored(place.roomId())).isEqualTo(before);
    assertThat(member(place).status).isEqualTo(RoomState.Status.CONNECTED);

    unlink(id, "не-личность").andExpect(status().isBadRequest());
  }

  /**
   * «Убрать из аккаунта» у участника, связанного звездой (Ruling 2): его сеанс — со своего
   * устройства, личностью он не входил. Он остаётся во встрече, его пропуск и профиль устройства
   * целы; уходит только пометка. Забыванию той личности в этой встрече после этого делать нечего.
   */
  @Test
  void unlinkKeepsDeviceSession() throws Exception {
    var host = host();
    var id = host.roomId();
    var device = hashOf(identity());
    var guest = joined(host, "Гость", device);
    present(host, guest);
    var me = identity();
    link(guest, me, PHOTO).andExpect(status().isOk());

    unlink(id, me).andExpect(status().isNoContent());

    assertThat(member(guest).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(guest).via).isNull();
    assertThat(member(guest).avatar).isNull();
    assertThat(rooms.read(id).profiles).containsEntry(guest.participantId(), device);
    assertThat(rooms.snapshot(id, guest.credential()).closedAt()).isNull();
    var written = stored(id);
    rooms.forgetIdentity(hashOf(me));
    assertThat(stored(id)).isEqualTo(written);
    var back = rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(back).via).isNull();
  }

  /**
   * «Убрать из аккаунта», нажатое там, где во встречу вошли из аккаунта (Ruling 2): сеанс несёт хэш
   * личности — он выходит, как по «Выйти» (остальные видят сразу), его пропуск мёртв, пометка и
   * картинка сняты. Второй участник не задет.
   */
  @Test
  void unlinkSeatedAccountSessionLeaves() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость", hashOf(identity()));
    present(host, guest);
    var me = identity();
    link(guest, me).andExpect(status().isOk());
    var account = admitted(enterAs(id, me, false, PHOTO));
    present(host, account);
    assertThat(rooms.read(id).profiles).containsEntry(account.participantId(), hashOf(me));
    long sequence = rooms.read(id).sequence;
    published.clear();

    unlink(id, me).andExpect(status().isNoContent());

    assertThat(member(account).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(account).via).isNull();
    assertThat(member(account).avatar).isNull();
    assertThat(rooms.read(id).sequence).isGreaterThan(sequence);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    refused(() -> rooms.snapshot(id, account.credential()), 403, "FORBIDDEN");
    refused(
        () -> rooms.rejoin(id, account.credential(), new Rejoin(UUID.randomUUID(), "Гость")),
        403,
        "FORBIDDEN");
    assertThat(member(host).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(linkedRows(hashOf(me))).isZero();
    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
  }

  /**
   * После «Убрать из аккаунта» забывание эту встречу не находит — и находить в ней нечего (Ruling
   * 2, та же находка, что у «Это я» шага 4б): хэша личности в записи встречи нет ни у сеансов,
   * вошедших из аккаунта, ни в «кто создал», пути её картинки — тоже. Так же — при переносе связи к
   * создателю (решение 14): сеанс прежнего участника, вошедший личностью, гаснет.
   */
  @Test
  void unlinkThenForgetLeavesNoHash() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость", hashOf(identity()));
    var me = identity();
    var hash = hashOf(me);
    link(guest, me).andExpect(status().isOk());
    var account = admitted(enterAs(id, me, false, PHOTO));
    // Человек ушёл и вернулся из аккаунта ещё раз: сменённый сеанс тоже несёт хэш.
    var again = admitted(enterAs(id, me, false, PHOTO));
    present(host, again);
    assertThat(stored(id)).contains(hash).contains(PHOTO);

    unlink(id, me).andExpect(status().isNoContent());

    assertThat(stored(id)).doesNotContain(hash).doesNotContain(PHOTO);
    assertThat(linkedRows(hash)).isZero();
    assertThat(member(again).status).isEqualTo(RoomState.Status.LEFT);
    refused(() -> rooms.snapshot(id, again.credential()), 403, "FORBIDDEN");
    assertThat(member(account).replacedBy).isEqualTo(again.participantId());
    var written = stored(id);
    forget(me).andExpect(status().isNoContent());
    assertThat(stored(id)).isEqualTo(written);
    assertThat(member(host).status).isEqualTo(RoomState.Status.CONNECTED);

    // Встреча, созданная личностью, с которой сняли место: хэш создателя — и в «кто создал».
    var boss = identity();
    var founded = admitted(createAs(boss, "Была беседой", PHOTO));
    var fid = founded.roomId();
    connected(founded);
    flags(fid, false, false).andExpect(status().isNoContent());
    assertThat(stored(fid)).contains(hashOf(boss));
    unlink(fid, boss).andExpect(status().isNoContent());
    assertThat(stored(fid)).doesNotContain(hashOf(boss)).doesNotContain(PHOTO);
    assertThat(linkedRows(hashOf(boss))).isZero();
    assertThat(member(founded).status).isEqualTo(RoomState.Status.LEFT);

    // Перенос связи к создателю: сеанс рядового, вошедший личностью, гаснет так же.
    var room = host();
    var rid = room.roomId();
    var visitor = joined(room, "Гость", hashOf(identity()));
    var mine = identity();
    link(visitor, mine).andExpect(status().isOk());
    var entered = admitted(enterAs(rid, mine, false, OTHER_PHOTO));
    present(room, entered);
    assertThat(stored(rid)).contains(hashOf(mine));
    published.clear();

    link(room, mine).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(true));

    assertThat(linked(hashOf(mine), rid)).contains(room.participantId());
    assertThat(member(entered).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(entered).via).isNull();
    assertThat(stored(rid)).doesNotContain(hashOf(mine)).doesNotContain(OTHER_PHOTO);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(rid);
    refused(() -> rooms.snapshot(rid, entered.credential()), 403, "FORBIDDEN");
    assertThat(member(room).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(rooms.snapshot(rid, room.credential()).closedAt()).isNull();
  }

  /**
   * Облик не остаётся на сеансе, который сменила перезагрузка страницы (круг правок 1). Звезда
   * пишет путь фото и пометку в сеанс со своим профилем устройства; возврат по пропуску переносит
   * их на новый сеанс — и с прежнего снимает: сменённую строку не чистят ни «Убрать из аккаунта»,
   * ни перенос связи, ни забывание (хэша личности она не несёт), а из записи обычной встречи она не
   * уходит. А: звезда → перезагрузка → «Убрать из аккаунта» → забывание.
   */
  @Test
  void unlinkAfterReloadLeavesNoLook() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость", hashOf(identity()));
    present(host, guest);
    var me = identity();
    link(guest, me, PHOTO).andExpect(status().isOk());
    var again = rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));
    assertThat(member(again).via).isEqualTo("telegram");
    assertThat(member(again).avatar).isEqualTo(PHOTO);
    assertThat(member(guest).replacedBy).isEqualTo(again.participantId());
    assertThat(member(guest).via).isNull();
    assertThat(member(guest).avatar).isNull();
    assertThat(linked(hashOf(me), id)).contains(again.participantId());

    unlink(id, me).andExpect(status().isNoContent());

    assertThat(stored(id)).doesNotContain(PHOTO).doesNotContain("\"via\"");
    assertThat(member(again).occupiesSeat()).isTrue();
    forget(me).andExpect(status().isNoContent());
    assertThat(stored(id)).doesNotContain(PHOTO).doesNotContain("\"via\"");
    assertThat(member(again).occupiesSeat()).isTrue();
  }

  /**
   * Б: звезда → перезагрузка → перенос связи к создателю (решение 14) → забывание. У прежнего
   * участника — ни у действующего сеанса, ни у сменённого — не остаётся ни пометки, ни пути фото;
   * забывание, которое встречу находит, снимает фото и с создателя.
   */
  @Test
  void moveAfterReloadLeavesNoLook() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость", hashOf(identity()));
    present(host, guest);
    var me = identity();
    link(guest, me, PHOTO).andExpect(status().isOk());
    var again = rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));

    link(host, me, OTHER_PHOTO)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.owner").value(true));

    assertThat(stored(id)).doesNotContain(PHOTO);
    assertThat(member(guest).via).isNull();
    assertThat(member(again).via).isNull();
    assertThat(member(again).avatar).isNull();
    assertThat(member(again).occupiesSeat()).isTrue();
    assertThat(member(host).avatar).isEqualTo(OTHER_PHOTO);
    forget(me).andExpect(status().isNoContent());
    assertThat(stored(id)).doesNotContain(PHOTO).doesNotContain(OTHER_PHOTO);
    assertThat(linkedRows(hashOf(me))).isZero();
  }

  /**
   * В: звезда → перезагрузка → «Удалить мои данные». Забывание чистит действующий сеанс; сменённый
   * к этому времени уже без облика — пути фото в записи встречи нет. Так же — у цепочки «вход из
   * аккаунта, затем две перезагрузки»: сеансы, несущие хэш, гаснут, сменённые возвратом — пусты.
   */
  @Test
  void forgetAfterReloadLeavesNoPhoto() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость", hashOf(identity()));
    present(host, guest);
    var me = identity();
    link(guest, me, PHOTO).andExpect(status().isOk());
    var again = rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Гость"));
    assertThat(member(again).avatar).isEqualTo(PHOTO);

    forget(me).andExpect(status().isNoContent());

    assertThat(stored(id)).doesNotContain(PHOTO);
    assertThat(member(guest).via).isNull();
    assertThat(member(again).status).isEqualTo(RoomState.Status.LEFT);

    // Вход из аккаунта, затем возврат по пропуску с устройства и ещё один.
    var room = host();
    var rid = room.roomId();
    var visitor = joined(room, "Гость", hashOf(identity()));
    var mine = identity();
    link(visitor, mine).andExpect(status().isOk());
    var account = admitted(enterAs(rid, mine, false, OTHER_PHOTO));
    var device = new Entrant(hashOf(identity()), null);
    var first =
        rooms.rejoin(rid, account.credential(), new Rejoin(UUID.randomUUID(), "Гость"), device);
    var second =
        rooms.rejoin(rid, first.credential(), new Rejoin(UUID.randomUUID(), "Гость"), device);
    assertThat(member(second).avatar).isEqualTo(OTHER_PHOTO);
    assertThat(member(account).avatar).isNull();
    assertThat(member(first).avatar).isNull();

    forget(mine).andExpect(status().isNoContent());

    assertThat(stored(rid)).doesNotContain(OTHER_PHOTO).doesNotContain(hashOf(mine));
  }

  /**
   * Звезда и «Убрать из аккаунта» у завершённой встречи: связь пишется и снимается, но встреча от
   * этого не открывается, событий нет — объявлять некому. Открывает её вход личностью, как из
   * избранного.
   */
  @Test
  void linkAndUnlinkInClosedMeeting() throws Exception {
    var host = host();
    var id = host.roomId();
    // Встречу держит избранное устройства: несохранённая ушла бы вместе с разговором.
    favorites.save(identity(), id, host.credential());
    emptied(host);
    long closedAt = rooms.read(id).closedAt;
    long sequence = rooms.read(id).sequence;
    var me = identity();
    published.clear();

    link(host, me, PHOTO)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.state").value("closed"))
        .andExpect(jsonPath("$.people").value(0))
        .andExpect(jsonPath("$.owner").value(true));

    assertThat(linked(hashOf(me), id)).contains(host.participantId());
    assertThat(member(host).via).isEqualTo("telegram");
    assertThat(rooms.read(id).closedAt).isEqualTo(closedAt);
    assertThat(rooms.read(id).sequence).isEqualTo(sequence);
    assertThat(published.stream(RoomChanged.class)).isEmpty();

    unlink(id, me).andExpect(status().isNoContent());
    assertThat(linked(hashOf(me), id)).isEmpty();
    assertThat(member(host).via).isNull();
    assertThat(stored(id)).doesNotContain(PHOTO);
    assertThat(rooms.read(id).closedAt).isEqualTo(closedAt);
    assertThat(rooms.read(id).sequence).isEqualTo(sequence);
    assertThat(published.stream(RoomChanged.class)).isEmpty();

    link(host, me).andExpect(status().isOk());
    var back = admitted(enterAs(id, me, false));
    assertThat(member(back).owner).isTrue();
    assertThat(rooms.read(id).closedAt).isNull();
  }

  /**
   * Строка личности пережила своего участника (его строку сняла чистка у предела строк): личность
   * ни с кем из записи встречи не связана — звезда переводит строку на предъявившего пропуск, кем
   * бы он ни был; второй строки не появляется.
   */
  @Test
  void linkTakesOverRowOfVanishedMember() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    var later = joined(host, "Позже");
    var me = identity();
    link(guest, me).andExpect(status().isOk());
    var state = repository.get(id, false);
    state.members.remove(guest.participantId());
    repository.save(state, now.get());
    shelf(me, List.of(id)).andExpect(jsonPath("$[0].state").value("gone"));

    link(later, me).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(false));

    assertThat(linked(hashOf(me), id)).contains(later.participantId());
    assertThat(identities(id)).isOne();
    assertThat(member(later).via).isEqualTo("telegram");
    shelf(me, List.of(id)).andExpect(jsonPath("$[0].state").value("open"));
  }

  /**
   * Перенос полки устройства в аккаунт: служба называет личность и секрет профиля устройства — ядро
   * связывает личность с участником каждой записи избранного. У профиля три записи: обычная
   * встреча, встреча, которую потом привязали к беседе (на полку аккаунта она не кладётся, решение
   * 15), и встреча, которой больше нет, — ответ из одной встречи, связана одна. Избранное
   * устройства при этом цело. Профиль не по образцу — {@code 400}.
   */
  @Test
  void importLinksEveryFavorite() throws Exception {
    var shelf = identity();
    var kept = host();
    connected(kept);
    favorites.save(shelf, kept.roomId(), kept.credential());
    var bound = host();
    favorites.save(shelf, bound.roomId(), bound.credential());
    flags(bound.roomId(), true, true).andExpect(status().isNoContent());
    var deleted = host();
    favorites.save(shelf, deleted.roomId(), deleted.credential());
    jdbc.sql("DELETE FROM rooms WHERE id=?").param(deleted.roomId()).update();
    var me = identity();
    published.clear();

    moveShelf(me, shelf, PHOTO)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(1))
        .andExpect(jsonPath("$[0].roomId").value(kept.roomId()))
        .andExpect(jsonPath("$[0].state").value("live"))
        .andExpect(jsonPath("$[0].title").value("Встреча беседы"))
        .andExpect(jsonPath("$[0].people").value(1))
        .andExpect(jsonPath("$[0].owner").value(true))
        .andExpect(jsonPath("$[0].bound").value(false));

    assertThat(linkedRows(hashOf(me))).isOne();
    assertThat(linked(hashOf(me), kept.roomId())).contains(kept.participantId());
    assertThat(identities(bound.roomId())).isZero();
    assertThat(member(kept).via).isEqualTo("telegram");
    assertThat(member(kept).avatar).isEqualTo(PHOTO);
    assertThat(member(bound).via).isNull();
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(kept.roomId());
    assertThat(stored(kept.roomId())).doesNotContain(shelf).doesNotContain(me);
    assertThat(favorites.list(shelf))
        .extracting(FavoriteService.Favorite::roomId)
        .containsExactlyInAnyOrder(kept.roomId(), bound.roomId());
    assertThat(member(admitted(enterAs(kept.roomId(), me, false))).owner).isTrue();

    // Повтор — тот же ответ; пустая полка — пустой ответ.
    moveShelf(me, shelf, PHOTO)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(1))
        .andExpect(jsonPath("$[0].roomId").value(kept.roomId()));
    assertThat(linkedRows(hashOf(me))).isOne();
    moveShelf(me, identity(), null)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(0));

    moveShelf(me, "не-профиль", null)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    moveShelf("не-личность", shelf, null).andExpect(status().isBadRequest());
    var incomplete = Map.<String, Object>of("identity", me);
    telegram(post("/internal/telegram/identities/import"), incomplete, ip())
        .andExpect(status().isBadRequest());
  }

  /**
   * Перенос идёт по правилам звезды с участником записи избранного: личность уже у создателя —
   * запись рядового её не уводит (решение 14), у рядового — запись создателя уводит; участник,
   * связанный с другой личностью, и участник, которого в записи встречи уже нет, пропускаются
   * (Ruling 3). Гость по пропуску и ждущий в лобби в аккаунт не попадают, как и звездой.
   */
  @Test
  void importFollowsLinkRules() throws Exception {
    var shelf = identity();
    var me = identity();
    var hash = hashOf(me);

    // А: личность у создателя, в избранном устройства — рядовой.
    var a = host();
    var aGuest = joined(a, "Гость");
    link(a, me).andExpect(status().isOk());
    favorites.save(shelf, a.roomId(), aGuest.credential());
    // Б: участник записи связан с другой личностью.
    var b = host();
    link(b, identity()).andExpect(status().isOk());
    favorites.save(shelf, b.roomId(), b.credential());
    // В: участника записи во встрече уже нет.
    var c = host();
    var cGuest = joined(c, "Гость");
    favorites.save(shelf, c.roomId(), cGuest.credential());
    var state = repository.get(c.roomId(), false);
    state.members.remove(cGuest.participantId());
    repository.save(state, now.get());
    // Г: личность у рядового, в избранном устройства — создатель.
    var d = host();
    var dGuest = joined(d, "Гость");
    link(dGuest, me, PHOTO).andExpect(status().isOk());
    favorites.save(shelf, d.roomId(), d.credential());
    // Д: участника записи потом исключил ведущий.
    var e = host();
    var eGuest = joined(e, "Гость");
    favorites.save(shelf, e.roomId(), eGuest.credential());
    command(e, "participant.remove", eGuest.participantId());

    var rows = answer(moveShelf(me, shelf, null));

    var owners = new HashMap<String, Boolean>();
    for (var row : rows) owners.put(row.path("roomId").asText(), row.path("owner").asBoolean());
    assertThat(owners).containsOnly(Map.entry(a.roomId(), true), Map.entry(d.roomId(), true));
    var order = new ArrayList<String>();
    for (var row : rows) order.add(row.path("roomId").asText());
    assertThat(order).isSorted();
    assertThat(linked(hash, a.roomId())).contains(a.participantId());
    assertThat(member(aGuest).via).isNull();
    assertThat(linked(hash, b.roomId())).isEmpty();
    assertThat(identities(b.roomId())).isOne();
    assertThat(identities(c.roomId())).isZero();
    assertThat(linked(hash, d.roomId())).contains(d.participantId());
    assertThat(member(d).via).isEqualTo("telegram");
    assertThat(member(dGuest).via).isNull();
    assertThat(member(dGuest).avatar).isNull();
    assertThat(identities(e.roomId())).isZero();
    assertThat(linkedRows(hash)).isEqualTo(2);
  }

  /**
   * Что с встречами полки аккаунта: связанная открытая — {@code open} или {@code live} с числом
   * людей, связанная завершённая — {@code closed}; чужая (личность в ней не связана) и
   * несуществующая — {@code gone}, и о чужой ни названия, ни кода: о встречах, где человека нет,
   * полка не рассказывает. Ответ — в порядке запроса; сто первая встреча — отказ.
   */
  @Test
  void shelfTellsOnlyLinkedRooms() throws Exception {
    var me = identity();
    var closed = host();
    link(closed, me).andExpect(status().isOk());
    emptied(closed);
    assertThat(rooms.read(closed.roomId()).closedAt).isNotNull();
    var live = host();
    var friend = joined(live, "Гость");
    present(live, friend);
    link(friend, me).andExpect(status().isOk());
    var open = host();
    link(open, me).andExpect(status().isOk());
    var foreign = rooms.create(new Create(UUID.randomUUID(), "Чужая тайна", "Организатор", false));
    connected(foreign);
    link(foreign, identity()).andExpect(status().isOk());
    var missing = UUID.randomUUID().toString();
    // Строка есть, а участника в записи встречи уже нет — тоже `gone`.
    var lost = host();
    var lostGuest = joined(lost, "Гость");
    link(lostGuest, me).andExpect(status().isOk());
    var state = repository.get(lost.roomId(), false);
    state.members.remove(lostGuest.participantId());
    repository.save(state, now.get());

    var asked =
        List.of(
            live.roomId(),
            closed.roomId(),
            foreign.roomId(),
            missing,
            open.roomId(),
            lost.roomId());
    var result = shelf(me, asked).andExpect(status().isOk());
    var body = result.andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
    var rows = Json.tree(body);

    assertThat(rows).hasSize(6);
    for (int i = 0; i < asked.size(); i++)
      assertThat(rows.get(i).path("roomId").asText()).isEqualTo(asked.get(i));
    assertThat(rows.get(0).path("state").asText()).isEqualTo("live");
    assertThat(rows.get(0).path("people").asInt()).isEqualTo(2);
    assertThat(rows.get(0).path("title").asText()).isEqualTo("Встреча беседы");
    assertThat(rows.get(0).path("code").asText()).isEqualTo(rooms.read(live.roomId()).code);
    assertThat(rows.get(0).path("owner").asBoolean()).isFalse();
    assertThat(rows.get(0).path("bound").asBoolean()).isFalse();
    assertThat(rows.get(1).path("state").asText()).isEqualTo("closed");
    assertThat(rows.get(1).path("people").asInt()).isZero();
    assertThat(rows.get(1).path("title").asText()).isEqualTo("Встреча беседы");
    assertThat(rows.get(1).path("owner").asBoolean()).isTrue();
    assertThat(rows.get(4).path("state").asText()).isEqualTo("open");
    assertThat(rows.get(4).path("people").asInt()).isZero();
    assertThat(rows.get(4).path("owner").asBoolean()).isTrue();
    for (int gone : List.of(2, 3, 5)) {
      var row = rows.get(gone);
      assertThat(row.path("state").asText()).isEqualTo("gone");
      assertThat(row.path("title").isMissingNode() || row.path("title").isNull()).isTrue();
      assertThat(row.path("code").isMissingNode() || row.path("code").isNull()).isTrue();
      assertThat(row.path("people").asInt()).isZero();
      assertThat(row.path("owner").asBoolean()).isFalse();
      assertThat(row.path("bound").asBoolean()).isFalse();
    }
    assertThat(body)
        .doesNotContain("Чужая тайна")
        .doesNotContain(rooms.read(foreign.roomId()).code);
    assertThat(body).doesNotContain(hashOf(me));

    shelf(me, List.of()).andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(0));
    var many = new ArrayList<String>();
    for (int i = 0; i < 101; i++) many.add(UUID.randomUUID().toString());
    shelf(me, many)
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    shelf(me, many.subList(0, 100))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(100));
    shelf("не-личность", List.of(open.roomId())).andExpect(status().isBadRequest());
    // Полка только читает: ни одна встреча не переписана.
    assertThat(linkedRows(hashOf(me))).isEqualTo(4);
  }

  /**
   * Строка полки у создателя привязанной встречи — та же «Это я» (Ruling 9): создатель сохранил
   * встречу в аккаунт, потом её привязали к беседе — панель «Подключить Telegram» отвечает {@code
   * hosted: true} без нажатия, дверь беседы возвращает его организатором, а полка называет встречу
   * привязанной.
   */
  @Test
  void shelfLinkCountsAsHost() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    var me = identity();
    link(host, me).andExpect(status().isOk());

    flags(id, true, true).andExpect(status().isNoContent());

    owner(id, host.credential(), me)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.hosted").value(true));
    shelf(me, List.of(id))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].state").value("live"))
        .andExpect(jsonPath("$[0].owner").value(true))
        .andExpect(jsonPath("$[0].bound").value(true));
    var back = admitted(enterAs(id, me, true));
    assertThat(member(back).owner).isTrue();
  }

  /**
   * Создатель обычной встречи Cord, которую он сохранил в аккаунт, а потом привязали к беседе
   * (решение 15). Свой вход создателя цел — по пропуску своего устройства он возвращается, как до
   * привязки (spec §4, {@code keepsOwnDoor}). А вход личностью с полки аккаунта без ручательства
   * службы — {@code 403 TELEGRAM_ONLY}, и создателю тоже: его дверь с другого устройства — беседа,
   * где служба спрашивает членство. Отказ ничего не пишет и сеанса не сменяет.
   */
  @Test
  void ownerFromShelfWithoutVouchIsStoppedByPlaceLock() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    var me = identity();
    link(host, me).andExpect(status().isOk()).andExpect(jsonPath("$.owner").value(true));
    flags(id, true, true).andExpect(status().isNoContent());
    leave(host);
    var written = stored(id);
    published.clear();

    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));

    assertThat(stored(id)).isEqualTo(written);
    assertThat(member(host).replacedBy).isNull();
    assertThat(linked(hashOf(me), id)).contains(host.participantId());
    assertThat(published.stream(RoomChanged.class)).isEmpty();

    // Свой вход создателя — по пропуску своего устройства: организатором, как до привязки.
    var own = rooms.rejoin(id, host.credential(), new Rejoin(UUID.randomUUID(), "Организатор"));
    assertThat(member(own).owner).isTrue();
  }

  /**
   * «Больше не я» и «Это я» другой личностью снимают строку полки (Ruling 9): полка отвечает {@code
   * gone}. Пометка и картинка службы уходят с создателя вместе со строкой — он сидит со своего
   * устройства и остаётся во встрече.
   */
  @Test
  void unhostDropsShelfLink() throws Exception {
    var host = host();
    var id = host.roomId();
    connected(host);
    var me = identity();
    link(host, me, PHOTO).andExpect(status().isOk());
    flags(id, true, true).andExpect(status().isNoContent());
    assertThat(member(host).via).isEqualTo("telegram");

    unclaim(host).andExpect(status().isNoContent());

    shelf(me, List.of(id))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].state").value("gone"))
        .andExpect(jsonPath("$[0].title").doesNotExist());
    assertThat(linkedRows(hashOf(me))).isZero();
    assertThat(member(host).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(host).via).isNull();
    assertThat(member(host).avatar).isNull();
    assertThat(stored(id)).doesNotContain(PHOTO);
    assertThat(rooms.snapshot(id, host.credential()).closedAt()).isNull();

    // «Это я» другой личностью — то же для прежней.
    var room = host();
    var rid = room.roomId();
    connected(room);
    var mine = identity();
    link(room, mine, OTHER_PHOTO).andExpect(status().isOk());
    flags(rid, true, true).andExpect(status().isNoContent());
    var binder = identity();
    claim(room, binder).andExpect(status().isNoContent());
    shelf(mine, List.of(rid)).andExpect(jsonPath("$[0].state").value("gone"));
    shelf(binder, List.of(rid))
        .andExpect(jsonPath("$[0].state").value("live"))
        .andExpect(jsonPath("$[0].bound").value(true));
    assertThat(member(room).via).isNull();
    assertThat(stored(rid)).doesNotContain(OTHER_PHOTO);
    assertThat(member(room).status).isEqualTo(RoomState.Status.CONNECTED);
  }

  /**
   * Двери полки — только ключу службы (SEC-005): с одним секретом шлюза, который стоит на каждом
   * запросе браузера, все четыре — {@code 403}, и ничего не записано; без секретов — тоже.
   */
  @Test
  void shelfDoorsNeedServiceKey() throws Exception {
    var host = host();
    var id = host.roomId();
    var me = identity();
    var shelf = identity();
    favorites.save(shelf, id, host.credential());
    var linking = Map.<String, Object>of("identity", me, "credential", host.credential());
    var unlinking = Map.<String, Object>of("identity", me);
    var moving = Map.<String, Object>of("identity", me, "profile", shelf);
    var asking = Map.<String, Object>of("identity", me, "rooms", List.of(id));

    behindGateway(post("/internal/telegram/rooms/{id}/link", id), linking, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/rooms/{id}/unlink", id), unlinking, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/identities/import"), moving, false)
        .andExpect(status().isForbidden());
    behindGateway(post("/internal/telegram/shelf"), asking, false)
        .andExpect(status().isForbidden());
    for (var path :
        List.of(
            "/internal/telegram/rooms/" + id + "/link",
            "/internal/telegram/rooms/" + id + "/unlink",
            "/internal/telegram/identities/import",
            "/internal/telegram/shelf",
            "/internal/%74elegram/rooms/" + id + "/link",
            "/internal/telegram;v=1/identities/import"))
      mvc.perform(
              post(java.net.URI.create(path))
                  .contentType(MediaType.APPLICATION_JSON)
                  .content(Json.write(linking)))
          .andExpect(status().isForbidden());
    behindGateway(
            post(java.net.URI.create("/internal/%74elegram/rooms/" + id + "/link")), linking, false)
        .andExpect(status().isForbidden());
    assertThat(identities(id)).isZero();
    assertThat(member(host).via).isNull();

    behindGateway(post("/internal/telegram/rooms/{id}/link", id), linking, true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.owner").value(true));
    behindGateway(post("/internal/telegram/shelf"), asking, true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$[0].state").value("open"));
    behindGateway(post("/internal/telegram/identities/import"), moving, true)
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.length()").value(1));
    behindGateway(post("/internal/telegram/rooms/{id}/unlink", id), unlinking, true)
        .andExpect(status().isNoContent());
    assertThat(identities(id)).isZero();
  }

  /**
   * Пределы звезды и переноса — как у избранного: 60 записей личности в минуту и 120 с адреса
   * человека, который назвала служба; отказ — до службы комнат. Без адреса человека предела адреса
   * нет.
   */
  @Test
  void shelfDoorsAreLimited() throws Exception {
    var host = host();
    var id = host.roomId();
    var me = identity();
    var minute = dev.mikki.stream.config.Rate.perMinute(60);
    for (int i = 0; i < 59; i++) limits.hit("shelf:" + hashOf(me), minute);
    link(id, me, host.credential(), null, null).andExpect(status().isOk());
    link(id, me, host.credential(), null, null)
        .andExpect(status().isTooManyRequests())
        .andExpect(jsonPath("$.code").value("RATE_LIMITED"));
    moveShelf(me, identity(), null)
        .andExpect(status().isTooManyRequests())
        .andExpect(jsonPath("$.code").value("RATE_LIMITED"));
    // Чтение полки и отвязка в этот предел не входят.
    shelf(me, List.of(id)).andExpect(status().isOk());
    unlink(id, me).andExpect(status().isNoContent());

    var from = ip();
    var perAddress = dev.mikki.stream.config.Rate.perMinute(120);
    for (int i = 0; i < 120; i++) limits.hit("shelf-ip:" + from, perAddress);
    var other = identity();
    link(id, other, host.credential(), null, from)
        .andExpect(status().isTooManyRequests())
        .andExpect(jsonPath("$.code").value("RATE_LIMITED"));
    assertThat(linkedRows(hashOf(other))).isZero();
    link(id, other, host.credential(), null, ip()).andExpect(status().isOk());
  }

  /**
   * Записи дверей полки в журнале и отладке не несут ни личности, ни пропуска комнаты, ни секрета
   * профиля устройства, ни пути картинки, ни номеров встреч.
   */
  @Test
  void shelfRequestsHideSecrets() {
    var me = identity();
    var pass = UUID.randomUUID() + ".секрет-пропуска";
    var profile = identity();
    var room = UUID.randomUUID();
    assertThat(new TelegramController.IdentityLink(me, pass, PHOTO).toString())
        .doesNotContain(me)
        .doesNotContain(pass)
        .doesNotContain("секрет-пропуска")
        .doesNotContain(PHOTO);
    assertThat(new TelegramController.IdentityUnlink(me).toString()).doesNotContain(me);
    assertThat(new TelegramController.IdentityImport(me, profile, PHOTO).toString())
        .doesNotContain(me)
        .doesNotContain(profile)
        .doesNotContain(PHOTO);
    assertThat(new TelegramController.ShelfAsk(me, List.of(room)).toString())
        .doesNotContain(me)
        .doesNotContain(room.toString());
  }

  // Шаг 6: вход без ручательства и забывание в обычной встрече ---------------------------------

  /**
   * Встречу с полки аккаунта потом привязали к беседе (Review Focus 4, решение 15). Личность в ней
   * известна, но без ручательства службы дверь личности в закрытую местом встречу не возвращает:
   * {@code 403 TELEGRAM_ONLY}, во встрече ничего не меняется, завершённая — не открывается. С
   * ручательством (членство в беседе) — тот же участник; место сняли — снова без ручательства.
   * Незнакомой личности отвечают, как прежде; повтор входа, принятого до привязки, отдаёт тот же
   * вход.
   */
  @Test
  void knownIdentityWithoutVouchIsStoppedByPlaceLock() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость");
    present(host, guest);
    var me = identity();
    link(guest, me).andExpect(status().isOk());
    var accepted = UUID.randomUUID();
    var address = ip();
    var before = admitted(enterAs(id, me, false, address, accepted, null));
    present(host, before);
    flags(id, true, true).andExpect(status().isNoContent());
    var written = stored(id);
    published.clear();

    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"))
        .andExpect(jsonPath("$.detail").value(TELEGRAM_ONLY_TEXT));

    assertThat(stored(id)).isEqualTo(written);
    assertThat(member(before).replacedBy).isNull();
    assertThat(member(before).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(linked(hashOf(me), id)).contains(before.participantId());
    assertThat(published.stream(RoomChanged.class)).isEmpty();
    enterAs(id, identity(), false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    assertThat(admitted(enterAs(id, me, false, address, accepted, null)).participantId())
        .isEqualTo(before.participantId());

    var vouched = admitted(enterAs(id, me, true));
    assertThat(member(before).replacedBy).isEqualTo(vouched.participantId());
    assertThat(linked(hashOf(me), id)).contains(vouched.participantId());

    // Завершённую встречу беседы вход без ручательства не будит.
    command(vouched, "leave", null);
    command(host, "close", null);
    long closedAt = rooms.read(id).closedAt;
    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("TELEGRAM_ONLY"));
    assertThat(rooms.read(id).closedAt).isEqualTo(closedAt);

    flags(id, false, false).andExpect(status().isNoContent());
    var free = admitted(enterAs(id, me, false));
    assertThat(rooms.read(id).closedAt).isNull();
    assertThat(linked(hashOf(me), id)).contains(free.participantId());
    assertThat(member(free).status).isEqualTo(RoomState.Status.JOINING);
  }

  /**
   * «Удалить мои данные», пока человек сидит в обычной встрече, вошедшей с полки аккаунта (Review
   * Focus 3, решение 16): правило то же, что у встречи беседы. Он выходит, как по «Выйти», —
   * остальные видят это сразу; его пропуск мёртв — ни снимка, ни возврата; прежний сеанс на первом
   * устройстве остаётся сменённым. Строки личности нет: без ручательства службы она незнакомая.
   */
  @Test
  void forgetInOrdinaryRoomKillsPass() throws Exception {
    var host = host();
    var id = host.roomId();
    var guest = joined(host, "Гость", hashOf(identity()));
    present(host, guest);
    var me = identity();
    var hash = hashOf(me);
    link(guest, me, PHOTO).andExpect(status().isOk());
    var mine = admitted(enterAs(id, me, false, PHOTO));
    present(host, mine);
    assertThat(member(guest).replacedBy).isEqualTo(mine.participantId());
    assertThat(rooms.snapshot(id, host.credential()).participants()).hasSize(2);
    var generation = member(mine).generation;
    var sequence = rooms.read(id).sequence;
    published.clear();

    forget(me).andExpect(status().isNoContent());

    assertThat(member(mine).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(mine).generation).isGreaterThan(generation);
    assertThat(rooms.read(id).sequence).isGreaterThan(sequence);
    assertThat(published.stream(RoomChanged.class))
        .extracting(RoomChanged::roomId)
        .containsExactly(id);
    assertThat(rooms.snapshot(id, host.credential()).participants())
        .extracting(Participant::id)
        .containsExactly(host.participantId());
    assertThat(member(host).status).isEqualTo(RoomState.Status.CONNECTED);

    refused(() -> rooms.snapshot(id, mine.credential()), 403, "FORBIDDEN");
    refused(
        () -> rooms.rejoin(id, mine.credential(), new Rejoin(UUID.randomUUID(), "Снова")),
        403,
        "FORBIDDEN");
    signed(mine, get("/api/v1/rooms/{id}", id))
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("FORBIDDEN"));
    assertThat(presence(mine)).isEmpty();
    // Пропуск первого устройства сменён входом из аккаунта — и вернуться им по-прежнему нельзя.
    refused(() -> rooms.snapshot(id, guest.credential()), 403, "FORBIDDEN");
    refused(
        () -> rooms.rejoin(id, guest.credential(), new Rejoin(UUID.randomUUID(), "Снова")),
        409,
        "SESSION_REPLACED");

    assertThat(linkedRows(hash)).isZero();
    assertThat(identities(id)).isZero();
    assertThat(stored(id)).doesNotContain(hash).doesNotContain(PHOTO).doesNotContain("\"via\"");
    enterAs(id, me, false)
        .andExpect(status().isForbidden())
        .andExpect(jsonPath("$.code").value("IDENTITY_UNKNOWN"));
    shelf(me, List.of(id)).andExpect(jsonPath("$[0].state").value("gone"));
  }

  /**
   * «Удалить мои данные» полку устройства не трогает (Review Focus 3, решение 16, Ruling 4). Гость
   * вошёл по коду со своим профилем устройства, сохранил встречу в избранное устройства и звездой —
   * в аккаунт. Забывание выводит его из встречи и гасит пропуск, но запись избранного цела: по ней
   * он возвращается тем же участником — уже без пометки Telegram и без картинки службы. Профиль
   * устройства, который забывание сняло с участника (Р-4), возврат ставит заново.
   */
  @Test
  void forgetKeepsDeviceShelf() throws Exception {
    var host = host();
    var id = host.roomId();
    var device = identity();
    var profile = Identity.profileHash(device);
    var guest = joined(host, "Гость", profile);
    present(host, guest);
    favorites.save(device, id, guest.credential());
    var me = identity();
    link(guest, me, PHOTO).andExpect(status().isOk());
    assertThat(seen(guest).via()).isEqualTo("telegram");
    assertThat(seen(guest).avatar()).isEqualTo(PHOTO);

    forget(me).andExpect(status().isNoContent());

    assertThat(member(guest).status).isEqualTo(RoomState.Status.LEFT);
    assertThat(member(guest).via).isNull();
    assertThat(member(guest).avatar).isNull();
    assertThat(stored(id)).doesNotContain(PHOTO).doesNotContain("\"via\"");
    refused(() -> rooms.snapshot(id, guest.credential()), 403, "FORBIDDEN");
    assertThat(favorites.list(device))
        .extracting(FavoriteService.Favorite::roomId, FavoriteService.Favorite::canJoin)
        .containsExactly(tuple(id, true));

    var back =
        Json.read(
            mvc.perform(
                    from(post("/api/v1/favorites/{id}/join", id), ip())
                        .header("Authorization", "Bearer " + device)
                        .header(Identity.PROFILE, device)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(
                            Json.write(Map.of("commandId", UUID.randomUUID(), "name", "Гость"))))
                .andExpect(status().isOk())
                .andReturn()
                .getResponse()
                .getContentAsString(StandardCharsets.UTF_8),
            Admission.class);

    assertThat(back.participantId()).isNotEqualTo(guest.participantId());
    assertThat(member(guest).replacedBy).isEqualTo(back.participantId());
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(back).owner).isFalse();
    assertThat(member(back).via).isNull();
    assertThat(member(back).avatar).isNull();
    var row = participant(snapshotOf(back), back.participantId());
    assertThat(row.has("via")).isFalse();
    assertThat(row.hasNonNull("avatar")).isFalse();
    assertThat(rooms.read(id).profiles).containsEntry(back.participantId(), profile);
    assertThat(stored(id)).doesNotContain(hashOf(me)).doesNotContain("\"via\"");
    // Аккаунту встреча больше не знакома: связи нет, пока человек не сохранит её заново.
    assertThat(identities(id)).isZero();
    assertThat(favorites.list(device)).hasSize(1);
  }

  /**
   * Запись встречи, как она хранилась до шага 6: возврат оставлял пометку и путь фото и на
   * сменённой строке. Нынешние двери такого уже не пишут — строки правятся прямо в записи.
   */
  void legacyLook(String roomId, String photo, Admission... replaced) {
    var room = repository.get(roomId, false);
    for (var one : replaced) {
      var row = room.members.get(one.participantId());
      assertThat(row.replacedBy).isNotNull();
      row.via = "telegram";
      row.avatar = photo;
    }
    repository.save(room, now.get());
  }

  /**
   * Облик в цепочке сменённых сеансов, записанный до шага 6 (решение контролёра 6). Тогда возврат
   * по пропуску и из избранного оставлял пометку и путь фото на сменённой строке, а такие записи
   * встреч уже лежат в базе. Забывание идёт по всей цепочке «сеанс заменён» каждого сеанса
   * личности, а не только по действующему и тем, что несут её хэш: сменённый сеанс со своим
   * профилем устройства — посередине цепочки — тоже остаётся без пометки и картинки.
   */
  @Test
  void forgetStripsLookAlongLegacyChain() throws Exception {
    var host = host();
    var id = host.roomId();
    var visitor = joined(host, "Гость", hashOf(identity()));
    var me = identity();
    var hash = hashOf(me);
    link(visitor, me).andExpect(status().isOk());
    var account = admitted(enterAs(id, me, false, PHOTO));
    var device = new Entrant(hashOf(identity()), null);
    var first =
        rooms.rejoin(id, account.credential(), new Rejoin(UUID.randomUUID(), "Гость"), device);
    var second =
        rooms.rejoin(id, first.credential(), new Rejoin(UUID.randomUUID(), "Гость"), device);
    present(host, second);
    legacyLook(id, PHOTO, visitor, account, first);
    assertThat(rooms.read(id).profiles).containsEntry(account.participantId(), hash);
    assertThat(rooms.read(id).profiles.get(first.participantId())).isNotEqualTo(hash);
    assertThat(linked(hash, id)).contains(second.participantId());

    forget(me).andExpect(status().isNoContent());

    assertThat(member(second).status).isEqualTo(RoomState.Status.LEFT);
    for (var row : List.of(visitor, account, first, second)) {
      assertThat(member(row).via).isNull();
      assertThat(member(row).avatar).isNull();
    }
    assertThat(stored(id)).doesNotContain(PHOTO).doesNotContain("\"via\"").doesNotContain(hash);
    // Чужая цепочка не задета: организатор сидит, как сидел.
    assertThat(member(host).status).isEqualTo(RoomState.Status.CONNECTED);
  }

  /**
   * То же — когда личность уходит из встречи мимо забывания: «Убрать из аккаунта» и «Больше не я»
   * снимают строку, и забывание эту встречу потом не найдёт. Облик, оставшийся до шага 6 на
   * сменённых строках цепочки, уходит вместе со строкой; сидящий со своего устройства остаётся во
   * встрече — без пометки и картинки службы.
   */
  @Test
  void unlinkStripsLookAlongLegacyChain() throws Exception {
    var host = host();
    var id = host.roomId();
    var visitor = joined(host, "Гость", hashOf(identity()));
    var me = identity();
    link(visitor, me).andExpect(status().isOk());
    var account = admitted(enterAs(id, me, false, PHOTO));
    var device = new Entrant(hashOf(identity()), null);
    var first =
        rooms.rejoin(id, account.credential(), new Rejoin(UUID.randomUUID(), "Гость"), device);
    var second =
        rooms.rejoin(id, first.credential(), new Rejoin(UUID.randomUUID(), "Гость"), device);
    present(host, second);
    legacyLook(id, PHOTO, visitor, account, first);

    unlink(id, me).andExpect(status().isNoContent());

    assertThat(member(second).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(stored(id))
        .doesNotContain(PHOTO)
        .doesNotContain("\"via\"")
        .doesNotContain(hashOf(me));
    assertThat(linkedRows(hashOf(me))).isZero();

    // «Больше не я»: создатель входил из Telegram, вернулся из избранного и перезагрузил страницу.
    var room = host();
    var rid = room.roomId();
    var shelf = identity();
    favorites.save(shelf, rid, room.credential());
    flags(rid, true, true).andExpect(status().isNoContent());
    var binder = identity();
    claim(room, binder).andExpect(status().isNoContent());
    var telegram = admitted(enterAs(rid, binder, true, OTHER_PHOTO));
    var browser = new Entrant(hashOf(identity()), null);
    var web = favorites.join(shelf, rid, new Rejoin(UUID.randomUUID(), "Организатор"), browser);
    var again =
        rooms.rejoin(rid, web.credential(), new Rejoin(UUID.randomUUID(), "Организатор"), browser);
    connected(again);
    legacyLook(rid, OTHER_PHOTO, telegram, web);
    assertThat(member(again).avatar).isEqualTo(OTHER_PHOTO);

    unclaim(again).andExpect(status().isNoContent());

    assertThat(member(again).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(again).owner).isTrue();
    assertThat(stored(rid))
        .doesNotContain(OTHER_PHOTO)
        .doesNotContain("\"via\"")
        .doesNotContain(hashOf(binder));
    assertThat(linkedRows(hashOf(binder))).isZero();
  }
}
