package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaReconciler;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.Contracts.Admission;
import dev.mikki.stream.room.Contracts.Command;
import dev.mikki.stream.room.Contracts.Create;
import dev.mikki.stream.room.FavoriteService;
import dev.mikki.stream.room.Lifecycle;
import dev.mikki.stream.room.MaintenanceWindows;
import dev.mikki.stream.room.Retention;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomState;
import java.time.Clock;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Сроки восстановления переживают простой и перезапуск ядра (05.12.2026).
 *
 * <p>Сроки — по настенным часам, а ядро хост замораживал на 30 с – 3 мин: первый же проход после
 * этого выводил из встречи всех, кто восстанавливал связь, и закрывал пустые комнаты как давно
 * пустые — хотя вернуться, пока ядро стояло, было некуда. Здесь у ядра двое часов, и тест ведёт оба
 * сам: настенные ({@link #now}) и монотонные ({@link #ticks}) — по разрыву во вторых проход сроков
 * ({@link MediaReconciler#deadlines}) и узнаёт, что стоял. Расписание в тестах выключено, поэтому
 * проход собирается здесь же; новый экземпляр — это ядро сразу после запуска.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:stall;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
class RecoveryAfterStallTest {
  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaService media;
  @Autowired Lifecycle lifecycle;
  @Autowired FavoriteService favorites;
  @Autowired StreamProperties config;
  @Autowired MaintenanceWindows windows;
  @Autowired Retention retention;
  @Autowired JdbcClient jdbc;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;

  /** Настенные часы, мс: по ним стоят сроки. */
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  /** Монотонные часы ядра, нс: по ним проход сроков узнаёт, сколько прошло с прошлого прохода. */
  final AtomicLong ticks = new AtomicLong(System.nanoTime());

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
  }

  /** Ядро сразу после запуска: проходов сроков у него ещё не было. */
  MediaReconciler core() {
    return new MediaReconciler(
        repository, rooms, media, gateway, lifecycle, config, windows, retention, ticks::get);
  }

  /** Прошло {@code wallMs} по настенным часам, а между проходами сроков — {@code gapMs}. */
  void pass(MediaReconciler core, long wallMs, long gapMs) {
    now.addAndGet(wallMs);
    ticks.addAndGet(gapMs * 1_000_000);
    core.deadlines();
  }

  long window() {
    return config.recoverySeconds() * 1000L;
  }

  Admission create() {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Хозяин", false));
  }

  void connected(Admission admission) {
    media.observe(
        admission.roomId(), Map.of(admission.participantId(), "PA_first"), now.addAndGet(2000));
  }

  /** Человек был на связи, и SFU его потерял: восстановление, окно — от этого мига. */
  Admission recovering() {
    var host = create();
    connected(host);
    media.observe(host.roomId(), Map.of(), now.addAndGet(2000));
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
    return host;
  }

  /** Встреча, из которой все вышли; сохранена — иначе с закрытием она уходит из базы тут же. */
  Admission left() {
    var host = create();
    favorites.save("C".repeat(43), host.roomId(), host.credential());
    connected(host);
    rooms.command(
        host.roomId(), host.credential(), new Command(UUID.randomUUID(), "leave", null, null, 0));
    return host;
  }

  RoomState.Member member(Admission admission) {
    return rooms.read(admission.roomId()).members.get(admission.participantId());
  }

  /** Что лежит в строке комнаты: снимок, когда он записан и когда в комнате был человек. */
  record Row(String state, long updatedAt, long lastSeenAt) {}

  Row row(String roomId) {
    return jdbc.sql("SELECT state, updated_at, last_seen_at FROM rooms WHERE id=?")
        .param(roomId)
        .query((rs, n) -> new Row(rs.getString(1), rs.getLong(2), rs.getLong(3)))
        .single();
  }

  long events(String roomId) {
    return jdbc.sql("SELECT COUNT(*) FROM room_events WHERE room_id=?")
        .param(roomId)
        .query(Long.class)
        .single();
  }

  // Срок восстановления ----------------------------------------------------------------------

  /**
   * Ядро стояло три минуты, срок восстановления за это время вышел: человек остаётся во встрече, и
   * окно у него целое — от мига, когда ядро снова пошло. Разрыв — всё, что больше порога.
   */
  @Test
  void aStallDoesNotTakeTheRecoveryWindowAway() {
    var host = recovering();
    var core = core();
    pass(core, 0, 0);
    pass(core, 180_000, MediaReconciler.STALL_MS + 1);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
  }

  /** Перезапуск — тот же простой: первый проход нового ядра никого не выводит. */
  @Test
  void theFirstPassAfterStartIsAStall() {
    var host = recovering();
    now.addAndGet(180_000);
    core().deadlines();
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
  }

  /**
   * Ядро шло без разрыва, а человек за окно не вернулся — выходит, как раньше. Разрыв ровно в порог
   * — ещё не разрыв.
   */
  @Test
  void withoutAStallTheDeadlineExpiresAsBefore() {
    var host = recovering();
    var core = core();
    pass(core, 0, 0);
    pass(core, window() - 1, 1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    pass(core, 1, MediaReconciler.STALL_MS);
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(member(host).recoveryDeadline).isNull();
  }

  /**
   * Прощение — одно окно, а не навсегда: кто после перезапуска ядра так и не вернулся, выходит
   * через окно восстановления.
   */
  @Test
  void afterForgivenessOneMoreWindowWithoutReturnExpires() {
    var host = recovering();
    now.addAndGet(180_000);
    var core = core();
    core.deadlines();
    pass(core, window() - 1, 1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    pass(core, 1, 1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
  }

  // Срок пустой комнаты ----------------------------------------------------------------------

  /**
   * Пустая комната простояла вместе с ядром дольше своего срока: она не закрыта, пустота считается
   * от мига, когда ядро снова пошло, — и через свой срок без людей комната закрывается, как раньше.
   */
  @Test
  void aStallDoesNotCloseARoomAsLongEmpty() {
    var host = left();
    var core = core();
    pass(core, 0, 0);
    assertThat(rooms.read(host.roomId()).emptySince).isEqualTo(now.get());
    pass(core, config.emptyRoomSeconds() * 1000L + 120_000, 180_000);
    var room = rooms.read(host.roomId());
    assertThat(room.closedAt).isNull();
    assertThat(room.emptySince).isEqualTo(now.get());
    pass(core, config.emptyRoomSeconds() * 1000L - 1, 1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNull();
    pass(core, 1, 1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();
  }

  /**
   * Завершённую встречу прощение не трогает: по {@code emptySince} у неё считается срок хранения
   * ({@link RoomState#lastSeenAt}), и каждый перезапуск ядра начинал бы неделю тишины заново.
   */
  @Test
  void aClosedMeetingIsLeftAsItIs() {
    var host = left();
    var core = core();
    pass(core, 0, 0);
    pass(core, config.emptyRoomSeconds() * 1000L, 1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();
    var settled = row(host.roomId());
    pass(core, 180_000, 180_000);
    assertThat(lifecycle.forgive(host.roomId())).isFalse();
    assertThat(row(host.roomId())).isEqualTo(settled);
  }

  // Само прощение ----------------------------------------------------------------------------

  /**
   * Прощение — правка сроков, а не новость: событие участникам не уходит, комната пишется только
   * когда срок действительно сдвинулся, а срок, которому ещё идти дольше окна, остаётся своим.
   */
  @Test
  void forgivenessWritesOnlyWhatMovedAndTellsNoOne() {
    // Только что созданная встреча: срок входа хозяина дальше окна восстановления — его не трогаем.
    var fresh = create();
    var joining = row(fresh.roomId());
    assertThat(member(fresh).recoveryDeadline).isGreaterThan(now.get() + window());
    assertThat(lifecycle.forgive(fresh.roomId())).isFalse();
    assertThat(row(fresh.roomId())).isEqualTo(joining);
    // На связи, сроков нет — прощать нечего.
    connected(fresh);
    var online = row(fresh.roomId());
    now.addAndGet(180_000);
    assertThat(lifecycle.forgive(fresh.roomId())).isFalse();
    assertThat(row(fresh.roomId())).isEqualTo(online);

    var host = recovering();
    long sequence = rooms.read(host.roomId()).sequence;
    long events = events(host.roomId());
    now.addAndGet(180_000);
    assertThat(lifecycle.forgive(host.roomId())).isTrue();
    var forgiven = rooms.read(host.roomId());
    assertThat(forgiven.members.get(host.participantId()).recoveryDeadline)
        .isEqualTo(now.get() + window());
    assertThat(forgiven.sequence).isEqualTo(sequence);
    assertThat(events(host.roomId())).isEqualTo(events);
    // Второй раз в тот же миг — уже нечего менять, и строка не переписывается.
    var settled = row(host.roomId());
    assertThat(lifecycle.forgive(host.roomId())).isFalse();
    assertThat(row(host.roomId())).isEqualTo(settled);
    // Комнаты уже нет — не ошибка: проход сроков идёт по списку, снятому мигом раньше.
    assertThat(lifecycle.forgive("no-such-room")).isFalse();
  }
}
