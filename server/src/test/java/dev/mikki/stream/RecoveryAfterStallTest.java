package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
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
import dev.mikki.stream.room.Heartbeat;
import dev.mikki.stream.room.Lifecycle;
import dev.mikki.stream.room.MaintenanceWindows;
import dev.mikki.stream.room.Retention;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomState;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

/**
 * Сроки восстановления переживают простой и перезапуск ядра (05.12.2026).
 *
 * <p>Сроки — по настенным часам, а ядро хост замораживал на 30 с – 3 мин: первое же место, которое
 * после этого смотрело на срок, выводило из встречи всех, кто восстанавливал связь, а пустые
 * комнаты закрывались как давно пустые — хотя вернуться, пока ядро стояло, было некуда. Таких мест
 * три (проход сроков, сверка с SFU, проверка участника при выдаче токена), и сторож у них один —
 * {@link Heartbeat}: пока простой не прощён, по сроку не выводит ни одно.
 *
 * <p>Часов у ядра двое, и тест ведёт оба сам: настенные ({@link #now}) и монотонные ({@link
 * #ticks}). Расписание в тестах выключено, поэтому проход сроков собирается здесь же, а пульс
 * подменён своим: {@link Pulse#restart} — это ядро сразу после запуска.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:stall;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
class RecoveryAfterStallTest {
  /** Настенные часы, мс: по ним стоят сроки. Одни на класс — их читает бин пульса. */
  static final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  /** Монотонные часы ядра, нс. */
  static final AtomicLong ticks = new AtomicLong(System.nanoTime());

  /** Пульс на часах теста; сам пульс каждый раз новый — как после запуска ядра. */
  static class Pulse extends Heartbeat {
    private volatile Heartbeat core;

    Pulse() {
      super(now::get, ticks::get);
      restart();
    }

    void restart() {
      core = new Heartbeat(now::get, ticks::get);
    }

    @Override
    public Mark mark() {
      return core.mark();
    }

    @Override
    public Long silence(Mark at) {
      return core.silence(at);
    }

    @Override
    public boolean stalled() {
      return core.stalled();
    }

    @Override
    public void beat(Mark at) {
      core.beat(at);
    }
  }

  @TestConfiguration
  static class Clocks {
    @Bean
    @Primary
    Pulse pulse() {
      return new Pulse();
    }
  }

  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaService media;
  @Autowired FavoriteService favorites;
  @Autowired StreamProperties config;
  @Autowired MaintenanceWindows windows;
  @Autowired Retention retention;
  @Autowired Pulse pulse;
  @Autowired JdbcClient jdbc;
  @MockitoSpyBean Lifecycle lifecycle;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;

  /** Проход сроков этого ядра. */
  MediaReconciler core;

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
    pulse.restart();
    core =
        new MediaReconciler(
            repository, rooms, media, gateway, lifecycle, config, windows, retention, pulse);
  }

  /** Время идёт по обоим часам, а прохода сроков нет: между проходами или пока ядро стоит. */
  void advance(long ms) {
    now.addAndGet(ms);
    ticks.addAndGet(ms * 1_000_000);
  }

  /** Ядро идёт: проход сроков раз в секунду. */
  void run(long ms) {
    for (long passed = 0; passed < ms; passed += 1000) {
      advance(1000);
      core.deadlines();
    }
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

  /** Та из встреч, до которой проход доходит первой: что случится на ней, заденет остальные. */
  Admission firstInPass(Admission... admissions) {
    var order = repository.ids();
    return java.util.Arrays.stream(admissions)
        .min(java.util.Comparator.comparingInt(a -> order.indexOf(a.roomId())))
        .orElseThrow();
  }

  /** SFU этого человека не видит — так сверка говорит об этом ядру. */
  void unseen(Admission admission) {
    media.observe(admission.roomId(), Map.of(), now.get());
  }

  /** Выдача токена — первое, что делает клиент, возвращаясь: срок вышел — отказ 410. */
  void assertTokenRefused(Admission admission) {
    assertThatThrownBy(() -> media.token(admission.roomId(), admission.credential()))
        .isInstanceOfSatisfying(
            Problem.class,
            refusal -> {
              assertThat(refusal.status()).isEqualTo(410);
              assertThat(refusal.code()).isEqualTo("SESSION_ENDED");
            });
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

  // Проход сроков после простоя --------------------------------------------------------------

  /**
   * Ядро стояло три минуты, срок восстановления за это время вышел: человек остаётся во встрече, и
   * окно у него целое — от мига, когда ядро снова пошло.
   */
  @Test
  void aStallDoesNotTakeTheRecoveryWindowAway() {
    var host = recovering();
    core.deadlines();
    advance(180_000);
    core.deadlines();
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
  }

  /** Перезапуск — тот же простой: первый проход нового ядра никого не выводит. */
  @Test
  void theFirstPassAfterStartIsAStall() {
    var host = recovering();
    core.deadlines();
    advance(180_000);
    pulse.restart();
    core.deadlines();
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
  }

  /**
   * Прощение — одно окно, а не навсегда: кто после перезапуска ядра так и не вернулся, выходит
   * через окно восстановления.
   */
  @Test
  void afterForgivenessOneMoreWindowWithoutReturnExpires() {
    var host = recovering();
    advance(180_000);
    core.deadlines();
    run(window() - 1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Заморозка застала проход посередине: одну комнату он успел пройти до неё, другую — после.
   * Прощены обе, и следующий проход тоже никого не выводит.
   */
  @Test
  void aFreezeInTheMiddleOfAPassIsForgivenToo() {
    var first = recovering();
    var second = recovering();
    core.deadlines();
    var swept = new AtomicInteger();
    doAnswer(
            sweep -> {
              sweep.callRealMethod();
              if (swept.incrementAndGet() == 1) advance(180_000);
              return null;
            })
        .when(lifecycle)
        .sweepRoom(anyString());
    run(1000);
    assertThat(swept.get()).isEqualTo(2);
    long forgivenAt = now.get();
    run(1000);
    for (var host : new Admission[] {first, second}) {
      assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
      assertThat(member(host).recoveryDeadline).isEqualTo(forgivenAt + window());
    }
  }

  // Заморозки подряд ------------------------------------------------------------------------

  /**
   * Ядро проснулось, простило одну комнату — и встало ещё на сорок секунд. Срок, только что
   * выданный первой комнате, за это время вышел: прощение начинается заново, и окно у обеих — от
   * мига после второй заморозки.
   */
  @Test
  void aFreezeBetweenTwoForgivenRoomsStartsForgivenessOver() {
    var first = recovering();
    var second = recovering();
    core.deadlines();
    advance(180_000);
    var forgiven = new AtomicInteger();
    doAnswer(
            forgive -> {
              var moved = forgive.callRealMethod();
              if (forgiven.incrementAndGet() == 1) advance(40_000);
              return moved;
            })
        .when(lifecycle)
        .forgive(anyString(), anyLong());
    core.deadlines();
    assertThat(forgiven.get()).isEqualTo(3);
    for (var host : new Admission[] {first, second}) {
      assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
      assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
    }
  }

  /**
   * Машина, которая встаёт на каждом шаге, не держит проход вечно: прощение начинается заново не
   * больше пяти раз, потом проход идёт дальше.
   */
  @Test
  void aCoreFreezingOnEveryStepStillFinishesThePass() {
    var host = recovering();
    core.deadlines();
    clearInvocations(lifecycle);
    advance(180_000);
    doAnswer(
            forgive -> {
              var moved = forgive.callRealMethod();
              advance(40_000);
              return moved;
            })
        .when(lifecycle)
        .forgive(anyString(), anyLong());
    core.deadlines();
    verify(lifecycle, times(6)).forgive(eq(host.roomId()), anyLong());
    verify(lifecycle).sweepRoom(host.roomId());
  }

  // Снимок старше прощения -------------------------------------------------------------------

  /**
   * Запрос прочитал комнату без замка, а проход сроков тем временем простил простой и отметился:
   * отказывать по сроку из старого снимка нельзя — в базе у человека целое окно. Отказ остаётся,
   * когда срок вышел и там.
   */
  @Test
  void aSnapshotOlderThanForgivenessDoesNotRefuse() {
    var host = recovering();
    core.deadlines();
    advance(180_000);
    var stale = rooms.read(host.roomId());
    core.deadlines();
    assertThat(pulse.stalled()).isFalse();
    assertThat(stale.members.get(host.participantId()).recoveryDeadline).isLessThan(now.get());
    assertThatCode(() -> rooms.requireActive(stale, stale.members.get(host.participantId())))
        .doesNotThrowAnyException();
    run(window() - 1000);
    advance(1000);
    var current = rooms.read(host.roomId());
    assertThat(current.members.get(host.participantId()).status)
        .isEqualTo(RoomState.Status.RECOVERING);
    for (var snapshot : new RoomState[] {stale, current})
      assertThatThrownBy(
              () -> rooms.requireActive(snapshot, snapshot.members.get(host.participantId())))
          .isInstanceOfSatisfying(
              Problem.class, refusal -> assertThat(refusal.code()).isEqualTo("SESSION_ENDED"));
  }

  // Одна больная комната ---------------------------------------------------------------------

  /**
   * Комнату не удаётся простить — ни в одном проходе. Остальные прощены и пройдены, пульс отмечен,
   * и следующий проход — уже не «после простоя»: никого не прощает заново и не переписывает
   * комнату, в которой ничего не изменилось.
   */
  @Test
  void aRoomThatCannotBeForgivenDoesNotStopTheOthers() {
    var one = recovering();
    var two = recovering();
    var empty = left();
    core.deadlines();
    var bad = firstInPass(one, two, empty);
    var good = bad == one ? two : one;
    advance(180_000);
    clearInvocations(lifecycle);
    doThrow(new IllegalStateException("снимок не читается"))
        .when(lifecycle)
        .forgive(eq(bad.roomId()), anyLong());
    core.deadlines();
    assertThat(member(good).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(good).recoveryDeadline).isEqualTo(now.get() + window());
    verify(lifecycle).sweepRoom(good.roomId());
    verify(lifecycle).sweepLedger();
    assertThat(pulse.stalled()).isFalse();
    var settled = bad == empty ? null : row(empty.roomId());
    run(2000);
    verify(lifecycle, times(1)).forgive(eq(good.roomId()), anyLong());
    if (settled != null) assertThat(row(empty.roomId())).isEqualTo(settled);
  }

  /**
   * Комнату не удаётся пройти — ни в одном проходе, и она в проходе первая. Остальные проходятся
   * как всегда (не вернувшийся выходит в срок), общие таблицы убираются, пульс идёт.
   */
  @Test
  void aRoomThatCannotBeSweptDoesNotStopTheOthers() {
    var one = recovering();
    var two = recovering();
    core.deadlines();
    var bad = firstInPass(one, two);
    var good = bad == one ? two : one;
    clearInvocations(lifecycle);
    doThrow(new IllegalStateException("снимок не читается"))
        .when(lifecycle)
        .sweepRoom(bad.roomId());
    run(window());
    assertThat(member(good).status).isEqualTo(RoomState.Status.EXPIRED);
    verify(lifecycle, times(config.recoverySeconds())).sweepLedger();
    verify(lifecycle, never()).forgive(anyString(), anyLong());
    assertThat(pulse.stalled()).isFalse();
  }

  // Предел снисхождения ----------------------------------------------------------------------

  /**
   * Простой замечен, а проход сроков так и не отметился: минуту сторож держит сроки, потом они
   * считаются как до него — во всех трёх местах. Отметка возвращает сторожа на пост: следующий
   * простой снова под защитой.
   */
  @Test
  void leniencyEndsWhenThePassDoesNotComeBack() {
    var swept = recovering();
    var observed = recovering();
    var asked = recovering();
    var later = recovering();
    core.deadlines();
    advance(180_000);
    assertThat(pulse.stalled()).isTrue();
    advance(Heartbeat.LENIENCY_MAX_MS);
    assertThat(pulse.stalled()).isTrue();
    lifecycle.sweepRoom(swept.roomId());
    assertThat(member(swept).status).isEqualTo(RoomState.Status.RECOVERING);
    advance(1);
    assertThat(pulse.stalled()).isFalse();
    lifecycle.sweepRoom(swept.roomId());
    assertThat(member(swept).status).isEqualTo(RoomState.Status.EXPIRED);
    unseen(observed);
    assertThat(member(observed).status).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(member(asked).status).isEqualTo(RoomState.Status.RECOVERING);
    assertTokenRefused(asked);

    pulse.beat();
    assertThat(pulse.stalled()).isFalse();
    advance(10_000);
    assertThat(pulse.stalled()).isTrue();
    lifecycle.sweepRoom(later.roomId());
    assertThat(member(later).status).isEqualTo(RoomState.Status.RECOVERING);
  }

  /**
   * Предел считается от мига, когда простой замечен, а не от последней отметки: ядро простояло
   * втрое дольше предела — и, проснувшись, всё равно под защитой, пока проход не простит.
   */
  @Test
  void aThreeMinuteFreezeStillGetsItsLeniency() {
    var host = recovering();
    core.deadlines();
    advance(3 * Heartbeat.LENIENCY_MAX_MS);
    assertThat(pulse.stalled()).isTrue();
    lifecycle.sweepRoom(host.roomId());
    unseen(host);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThatCode(() -> media.token(host.roomId(), host.credential())).doesNotThrowAnyException();
    core.deadlines();
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
  }

  // Двое часов -------------------------------------------------------------------------------

  /**
   * Гипервизор держал машину на паузе: монотонные часы гостя этого не заметили, а настенные
   * синхронизация времени подвела одним шагом на минуту. Сроки стоят по настенным — это простой.
   */
  @Test
  void aWallClockStepForwardIsAStall() {
    var host = recovering();
    core.deadlines();
    run(2000);
    now.addAndGet(60_000);
    ticks.addAndGet(1_000_000_000);
    core.deadlines();
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
  }

  /**
   * Настенные часы перевели на минуту назад — не простой: ничего не прощается (пустота комнаты
   * считается от прежнего мига) и раньше срока никто не выходит.
   */
  @Test
  void aWallClockStepBackIsNotAStall() {
    var host = recovering();
    var empty = left();
    core.deadlines();
    long deadline = member(host).recoveryDeadline;
    long emptySince = rooms.read(empty.roomId()).emptySince;
    run(5000);
    clearInvocations(lifecycle);
    now.addAndGet(-60_000);
    ticks.addAndGet(1_000_000_000);
    assertThat(pulse.stalled()).isFalse();
    core.deadlines();
    run(3000);
    verify(lifecycle, never()).forgive(anyString(), anyLong());
    assertThat(member(host).recoveryDeadline).isEqualTo(deadline);
    assertThat(rooms.read(empty.roomId()).emptySince).isEqualTo(emptySince);
  }

  // Пока простой не прощён, по сроку не выводит никто ----------------------------------------

  /**
   * Сверка с SFU идёт на своём потоке и после простоя может успеть раньше прохода сроков: вышедший
   * срок она не трогает. Дальше — как всегда: проход прощает, а кто не вернулся и за новое окно,
   * того выводит та же сверка.
   */
  @Test
  void afterAStallTheSfuCheckWaitsForForgiveness() {
    var host = recovering();
    core.deadlines();
    advance(180_000);
    unseen(host);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    core.deadlines();
    assertThat(member(host).recoveryDeadline).isEqualTo(now.get() + window());
    run(window() - 1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    advance(1000);
    unseen(host);
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Тот, кого SFU всё это время видел, после простоя снова на связи — а не выведен по сроку,
   * который вышел, пока ядро стояло: ради этих людей всё и делается.
   */
  @Test
  void afterAStallSomeoneTheSfuSeesIsBackOnline() {
    var host = recovering();
    core.deadlines();
    advance(180_000);
    media.observe(host.roomId(), Map.of(host.participantId(), "PA_first"), now.get());
    assertThat(member(host).status).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(host).recoveryDeadline).isNull();
  }

  /**
   * Клиент вернулся за токеном раньше, чем прошёл первый проход сроков: вышедший за простой срок —
   * не отказ. Кто не вернулся и за новое окно, выходит проходом сроков, и тогда токена ему нет.
   */
  @Test
  void afterAStallTheTokenIsNotRefusedBeforeForgiveness() {
    var host = recovering();
    core.deadlines();
    advance(180_000);
    assertThatCode(() -> media.token(host.roomId(), host.credential())).doesNotThrowAnyException();
    core.deadlines();
    run(window());
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
    assertTokenRefused(host);
  }

  // Без простоя всё как раньше ---------------------------------------------------------------

  /**
   * Ядро шло без разрыва, а человек за окно не вернулся — проход сроков выводит его в срок. Тишина
   * ровно в порог — ещё не простой: срок не сдвинут.
   */
  @Test
  void withoutAStallTheDeadlineExpiresAsBefore() {
    var host = recovering();
    long deadline = member(host).recoveryDeadline;
    core.deadlines();
    run(window() - 1000 - Heartbeat.STALL_MS);
    advance(Heartbeat.STALL_MS);
    core.deadlines();
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).recoveryDeadline).isEqualTo(deadline);
    run(1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(member(host).recoveryDeadline).isNull();
  }

  /**
   * То же — сверка с SFU: срок вышел между двумя проходами, и она выводит, не дожидаясь прохода.
   */
  @Test
  void withoutAStallTheSfuCheckExpiresAsBefore() {
    var host = recovering();
    core.deadlines();
    run(window() - 1000);
    advance(1000);
    unseen(host);
    assertThat(member(host).status).isEqualTo(RoomState.Status.EXPIRED);
  }

  /** То же — токен: срок вышел, проход до человека ещё не дошёл, а отказ уже есть. */
  @Test
  void withoutAStallAPassedDeadlineRefusesTheTokenAsBefore() {
    var host = recovering();
    core.deadlines();
    run(window() - 1000);
    advance(1000);
    assertThat(member(host).status).isEqualTo(RoomState.Status.RECOVERING);
    assertTokenRefused(host);
  }

  /**
   * Без расписания проход сроков не идёт, пульс отмечать некому — сторож выключен: на этом стоят
   * все остальные тесты ядра, которые зовут уборку сами и двигают часы на минуты. С расписанием
   * ядро до первой отметки «стояло».
   */
  @Test
  void withoutSchedulingTheGuardIsOff() {
    assertThat(new Heartbeat(clock, false).stalled()).isFalse();
    var scheduled = new Heartbeat(clock, true);
    assertThat(scheduled.stalled()).isTrue();
    scheduled.beat();
    assertThat(scheduled.stalled()).isFalse();
  }

  // Срок пустой комнаты ----------------------------------------------------------------------

  /**
   * Пустая комната простояла вместе с ядром дольше своего срока: она не закрыта ни до прощения, ни
   * после, пустота считается от мига, когда ядро снова пошло, — и через свой срок без людей комната
   * закрывается, как раньше.
   */
  @Test
  void aStallDoesNotCloseARoomAsLongEmpty() {
    var host = left();
    core.deadlines();
    assertThat(rooms.read(host.roomId()).emptySince).isEqualTo(now.get());
    advance(config.emptyRoomSeconds() * 1000L + 120_000);
    lifecycle.sweepRoom(host.roomId());
    assertThat(rooms.read(host.roomId()).closedAt).isNull();
    core.deadlines();
    var room = rooms.read(host.roomId());
    assertThat(room.closedAt).isNull();
    assertThat(room.emptySince).isEqualTo(now.get());
    run(config.emptyRoomSeconds() * 1000L - 1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNull();
    run(1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();
  }

  /**
   * Завершённую встречу прощение не трогает: по {@code emptySince} у неё считается срок хранения
   * ({@link RoomState#lastSeenAt}), и каждый перезапуск ядра начинал бы неделю тишины заново.
   */
  @Test
  void aClosedMeetingIsLeftAsItIs() {
    var host = left();
    core.deadlines();
    run(config.emptyRoomSeconds() * 1000L);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();
    var settled = row(host.roomId());
    advance(180_000);
    core.deadlines();
    assertThat(lifecycle.forgive(host.roomId(), now.get())).isFalse();
    assertThat(row(host.roomId())).isEqualTo(settled);
  }

  /**
   * Один простой прощается комнате один раз: повтор с тем же мигом конца простоя ничего не сдвигает
   * и комнату не пишет, сколько бы секунд ни прошло. Раньше пустота считалась от «сейчас», и каждый
   * повтор переписывал комнату.
   */
  @Test
  void oneStallIsForgivenToARoomOnce() {
    var host = recovering();
    var empty = left();
    core.deadlines();
    advance(180_000);
    long resumedAt = now.get();
    assertThat(lifecycle.forgive(host.roomId(), resumedAt)).isTrue();
    assertThat(lifecycle.forgive(empty.roomId(), resumedAt)).isTrue();
    assertThat(rooms.read(empty.roomId()).emptySince).isEqualTo(resumedAt);
    var settledHost = row(host.roomId());
    var settledEmpty = row(empty.roomId());
    for (int repeat = 0; repeat < 3; repeat++) {
      advance(1000);
      assertThat(lifecycle.forgive(host.roomId(), resumedAt)).isFalse();
      assertThat(lifecycle.forgive(empty.roomId(), resumedAt)).isFalse();
    }
    assertThat(row(host.roomId())).isEqualTo(settledHost);
    assertThat(row(empty.roomId())).isEqualTo(settledEmpty);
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
    assertThat(lifecycle.forgive(fresh.roomId(), now.get())).isFalse();
    assertThat(row(fresh.roomId())).isEqualTo(joining);
    // На связи, сроков нет — прощать нечего.
    connected(fresh);
    var online = row(fresh.roomId());
    now.addAndGet(180_000);
    assertThat(lifecycle.forgive(fresh.roomId(), now.get())).isFalse();
    assertThat(row(fresh.roomId())).isEqualTo(online);

    var host = recovering();
    long sequence = rooms.read(host.roomId()).sequence;
    long events = events(host.roomId());
    now.addAndGet(180_000);
    assertThat(lifecycle.forgive(host.roomId(), now.get())).isTrue();
    var forgiven = rooms.read(host.roomId());
    assertThat(forgiven.members.get(host.participantId()).recoveryDeadline)
        .isEqualTo(now.get() + window());
    assertThat(forgiven.sequence).isEqualTo(sequence);
    assertThat(events(host.roomId())).isEqualTo(events);
    // Второй раз в тот же миг — уже нечего менять, и строка не переписывается.
    var settled = row(host.roomId());
    assertThat(lifecycle.forgive(host.roomId(), now.get())).isFalse();
    assertThat(row(host.roomId())).isEqualTo(settled);
    // Комнаты уже нет — не ошибка: проход сроков идёт по списку, снятому мигом раньше.
    assertThat(lifecycle.forgive("no-such-room", now.get())).isFalse();
  }
}
