package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Встреча беседы Telegram в ядре (spec §10 пп. 1, 3): строки «встреча + личность → участник» и
 * флаги «закрыта местом» и «закреплена», которые ставит служба.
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
    // С фильтром входа: охрана `/internal/*` — его дело, а не ручки.
    mvc = MockMvcBuilders.webAppContextSetup(web).addFilters(requestGuard).build();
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
}
