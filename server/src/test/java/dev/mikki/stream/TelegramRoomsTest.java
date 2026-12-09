package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.access.Blocks;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.api.BlockGuard;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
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
            Secrets.hash("identity:" + "личность-из-теста"),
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
   * образом читаются без потерь.
   */
  @Test
  void oldImageReadsRoom() throws Exception {
    var host = host();
    var before = stored(host.roomId());
    assertThat(Json.tree(before).has("placeLocked")).isFalse();
    assertThat(Json.tree(before).has("pinnedAt")).isFalse();
    assertThat(Json.tree(Json.write(Json.read(before, RoomState.class))))
        .isEqualTo(Json.tree(before));

    flags(host.roomId(), true, true).andExpect(status().isNoContent());
    var flagged = stored(host.roomId());
    assertThat(RoomState.class.getAnnotation(JsonIgnoreProperties.class).ignoreUnknown()).isTrue();
    var again = Json.tree(Json.write(Json.read(flagged, RoomState.class)));
    assertThat(again.path("placeLocked").asBoolean()).isTrue();
    assertThat(again.path("pinnedAt").asLong()).isEqualTo(now.get());
    assertThat(again).isEqualTo(Json.tree(flagged));
  }

  // Вход личностью (задача 2) -----------------------------------------------------------------

  static final SecureRandom RANDOM = new SecureRandom();

  /** Личность человека — как её заводит служба: 32 случайных байта, base64url без дополнения. */
  static String identity() {
    var bytes = new byte[32];
    RANDOM.nextBytes(bytes);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  /** То, что ядро хранит вместо личности. */
  static String hashOf(String identity) {
    return Secrets.hash("identity:" + identity);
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
    var body = new LinkedHashMap<String, Object>();
    body.put("commandId", commandId);
    body.put("identity", identity);
    body.put("title", title);
    body.put("name", "Организатор");
    if (leave != null) body.put("leave", leave);
    return telegram(post("/internal/telegram/rooms"), body, ip);
  }

  ResultActions createAs(String identity, String title) throws Exception {
    return createAs(identity, title, ip(), UUID.randomUUID(), null);
  }

  ResultActions enterAs(
      String roomId, String identity, boolean admit, String ip, UUID commandId, String leave)
      throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("commandId", commandId);
    body.put("identity", identity);
    body.put("name", "Участник беседы");
    if (leave != null) body.put("leave", leave);
    body.put("admit", admit);
    return telegram(post("/internal/telegram/rooms/{id}/enter", roomId), body, ip);
  }

  ResultActions enterAs(String roomId, String identity, boolean admit) throws Exception {
    return enterAs(roomId, identity, admit, ip(), UUID.randomUUID(), null);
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
    var second = admitted(enterAs(first.roomId(), me, false));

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
    var back = admitted(enterAs(created.roomId(), me, false));
    var room = rooms.read(created.roomId());
    assertThat(room.closedAt).isNull();
    assertThat(room.openedAt).isEqualTo(now.get());
    assertThat(member(back).owner).isTrue();

    command(back, "close", null);
    now.addAndGet(DAY);
    var guest = admitted(enterAs(created.roomId(), identity(), true));
    assertThat(rooms.read(created.roomId()).closedAt).isNull();
    assertThat(member(guest).owner).isFalse();

    var again = admitted(enterAs(created.roomId(), me, false));
    assertThat(member(again).owner).isTrue();
    command(again, "close", null);
    var closed = repository.get(created.roomId(), false);
    closed.closedByServer = now.get() + DAY;
    repository.save(closed, now.get());
    enterAs(created.roomId(), me, false)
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

  // Круг исправлений 1 ------------------------------------------------------------------------

  /**
   * Одна встреча на личность и через публичный возврат (T52): человек ушёл из встречи А во встречу
   * Б входом личностью, а старый пропуск А остался у Mini App. Возврат по нему без {@code
   * X-Cord-Profile} — как у Mini App — не возвращает его в А, пока он в Б: {@code 409
   * ALREADY_IN_MEETING} с Б; с согласием выйти оттуда ({@code X-Cord-Leave}) — переход.
   */
  @Test
  void rejoinKeepsOneMeetingPerIdentity() throws Exception {
    var me = identity();
    var a = admitted(createAs(me, "Беседа А"));
    var b = rooms.create(new Create(UUID.randomUUID(), "Встреча Б", "Хозяин", false));
    var inB = admitted(enterAs(b.roomId(), me, true, ip(), UUID.randomUUID(), a.roomId()));
    assertThat(member(a).status).isEqualTo(RoomState.Status.LEFT);

    var noProfile = new Entrant(null, null, ip());
    assertThatThrownBy(
            () ->
                rooms.rejoin(
                    a.roomId(),
                    a.credential(),
                    new Rejoin(UUID.randomUUID(), "Организатор"),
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
            new Rejoin(UUID.randomUUID(), "Организатор"),
            new Entrant(null, b.roomId(), ip()));
    assertThat(member(back).status).isEqualTo(RoomState.Status.JOINING);
    assertThat(member(back).owner).isTrue();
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
    var in = admitted(enterAs(first.roomId(), me, false, back, enter, null));
    var repeat = admitted(enterAs(first.roomId(), me, false, back, enter, null));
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
}
