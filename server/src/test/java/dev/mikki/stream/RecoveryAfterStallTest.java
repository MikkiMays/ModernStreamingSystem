package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doCallRealMethod;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaReconciler;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.nodes.MediaNodes;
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
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongSupplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

/**
 * Сроки восстановления переживают простой и перезапуск ядра (05.12.2026).
 *
 * <p>Сроки — по настенным часам, а ядро хост замораживал на 30 с – 3 мин: первое же место, которое
 * после этого смотрело на срок, выводило из встречи всех, кто восстанавливал связь, а пустые
 * комнаты закрывались как давно пустые — хотя вернуться, пока ядро стояло, было некуда. Теперь срок
 * считается там, где на него смотрят, — не раньше, чем через окно после возобновления ядра ({@link
 * Heartbeat}); в комнатах при этом ничего не переписывается.
 *
 * <p>Часов у ядра двое, и тест ведёт оба сам: настенные ({@link #now}) и монотонные ({@link
 * #ticks}). Пульс подменён своим, на часах теста и без своего потока: {@link #advance} — ядро идёт,
 * пульс пишется раз в полсекунды; {@link #freeze} — часы ушли, а записи пульса не было. Расписание
 * в тестах выключено, поэтому проход сроков собирается здесь же.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:stall;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
@ExtendWith(OutputCaptureExtension.class)
class RecoveryAfterStallTest {
  /** Настенные часы, мс: по ним стоят сроки. Одни на класс — их читает бин пульса. */
  static final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  /** Монотонные часы ядра, нс. */
  static final AtomicLong ticks = new AtomicLong(System.nanoTime());

  /** Пульс на часах теста; {@link #restart} — ядро запущено заново. */
  static class Pulse extends Heartbeat {
    private final long windowMs;
    private volatile Heartbeat core;

    Pulse(long windowMs) {
      super(now::get, ticks::get, windowMs);
      this.windowMs = windowMs;
      restart();
    }

    void restart() {
      core = new Heartbeat(now::get, ticks::get, windowMs);
    }

    @Override
    public void tick() {
      core.tick();
    }

    @Override
    public void resume(long at) {
      resumes.incrementAndGet();
      core.resume(at);
    }

    @Override
    public long resumedAt(long at) {
      return core.resumedAt(at);
    }

    /** Сколько раз проход сроков отметил возобновление. */
    final java.util.concurrent.atomic.AtomicInteger resumes =
        new java.util.concurrent.atomic.AtomicInteger();

    @Override
    public long stampedResumeAt(long at) {
      return core.stampedResumeAt(at);
    }

    @Override
    public void outage() {
      core.outage();
    }

    @Override
    public long readStarted() {
      return core.readStarted();
    }

    @Override
    public void readEnded() {
      core.readEnded();
    }

    @Override
    public long msSince(long started) {
      return core.msSince(started);
    }

    @Override
    public void restored() {
      core.restored();
    }
  }

  @TestConfiguration
  static class Clocks {
    @Bean
    @Primary
    Pulse pulse(StreamProperties config) {
      return new Pulse(config.recoverySeconds() * 1000L);
    }
  }

  @Autowired RoomService rooms;
  @Autowired MediaService media;
  @Autowired FavoriteService favorites;
  @Autowired StreamProperties config;
  @Autowired MaintenanceWindows windows;
  @Autowired Retention retention;
  @Autowired Pulse pulse;
  @Autowired JdbcClient jdbc;
  @Autowired MediaNodes nodes;
  @MockitoSpyBean RoomRepository repository;
  @MockitoSpyBean Lifecycle lifecycle;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;

  /** Проход сроков этого ядра. */
  MediaReconciler core;

  /** Ядро давно работает: запуск позади, о сроках уже спрашивали. */
  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
    pulse.restart();
    pulse.resumedAt(now.get());
    core =
        new MediaReconciler(
            repository, rooms, media, gateway, nodes, lifecycle, config, windows, retention, pulse);
  }

  /** Ядро идёт: время движется по обоим часам, пульс пишется раз в полсекунды. */
  void advance(long ms) {
    for (long left = ms; left > 0; left -= 500) {
      long step = Math.min(500, left);
      now.addAndGet(step);
      ticks.addAndGet(step * 1_000_000);
      pulse.tick();
    }
  }

  /** Часы ушли на {@code ms}, а пульс не записан: ядро стояло — или поток пульса мёртв. */
  void freeze(long ms) {
    now.addAndGet(ms);
    ticks.addAndGet(ms * 1_000_000);
  }

  /** Ядро идёт, и проход сроков — раз в секунду. */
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
    advance(2000);
    media.observe(admission.roomId(), Map.of(admission.participantId(), "PA_first"), now.get());
  }

  /** Человек был на связи, и SFU его потерял: восстановление, окно — от этого мига. */
  Admission recovering() {
    var host = create();
    connected(host);
    advance(2000);
    unseen(host);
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

  RoomState.Status status(Admission admission) {
    return member(admission).status;
  }

  /** Сверка с SFU: узел этого человека не видит. */
  void unseen(Admission admission) {
    media.observe(admission.roomId(), Map.of(), now.get());
  }

  /** Выдача токена — первое, что делает клиент, возвращаясь. */
  void token(Admission admission) {
    media.token(admission.roomId(), admission.credential());
  }

  /** Срок вышел — токена нет: отказ 410. */
  void assertTokenRefused(Admission admission) {
    assertThatThrownBy(() -> token(admission))
        .isInstanceOfSatisfying(
            Problem.class,
            refusal -> {
              assertThat(refusal.status()).isEqualTo(410);
              assertThat(refusal.code()).isEqualTo("SESSION_ENDED");
            });
  }

  /** Что лежит в строке комнаты: снимок, когда он записан и когда в комнате был человек. */
  record Row(String state, long updatedAt, long lastSeenAt) {}

  Row row(Admission admission) {
    return jdbc.sql("SELECT state, updated_at, last_seen_at FROM rooms WHERE id=?")
        .param(admission.roomId())
        .query((rs, n) -> new Row(rs.getString(1), rs.getLong(2), rs.getLong(3)))
        .single();
  }

  // После простоя по вышедшему сроку не выводит никто ----------------------------------------

  /**
   * Ядро стояло три минуты, срок восстановления за это время вышел. Ни проход сроков, ни сверка с
   * SFU, ни выдача токена человека не выводят — и в комнате ничего не переписано: срок в строке
   * прежний, записи не было.
   */
  @Test
  void afterAStallNoSiteExpiresAndNothingIsWritten() {
    var swept = recovering();
    var observed = recovering();
    var asked = recovering();
    run(2000);
    var rows = List.of(row(swept), row(observed), row(asked));
    freeze(180_000);
    pulse.tick();
    lifecycle.sweepRoom(swept.roomId());
    unseen(observed);
    assertThatCode(() -> token(asked)).doesNotThrowAnyException();
    core.deadlines();
    for (var host : List.of(swept, observed, asked)) {
      assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
      assertThat(member(host).recoveryDeadline).isLessThan(now.get());
    }
    assertThat(List.of(row(swept), row(observed), row(asked))).isEqualTo(rows);
  }

  /**
   * Окно после простоя — одно, а не навсегда: кто не вернулся и через окно после возобновления,
   * выходит в каждом из трёх мест, как всегда.
   */
  @Test
  void oneWindowAfterTheResumeEverySiteExpires() {
    var swept = recovering();
    var observed = recovering();
    var asked = recovering();
    run(2000);
    freeze(180_000);
    pulse.tick();
    advance(window() - 1000);
    lifecycle.sweepRoom(swept.roomId());
    unseen(observed);
    assertThatCode(() -> token(asked)).doesNotThrowAnyException();
    assertThat(status(swept)).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(status(observed)).isEqualTo(RoomState.Status.RECOVERING);
    advance(1000);
    lifecycle.sweepRoom(swept.roomId());
    unseen(observed);
    assertThat(status(swept)).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(status(observed)).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(status(asked)).isEqualTo(RoomState.Status.RECOVERING);
    assertTokenRefused(asked);
  }

  /**
   * Ядро проснулось, а поток пульса ещё нет: первым о сроке спрашивает кто-то другой — сверка,
   * запрос токена, проход. Он сам видит, что запись пульса устарела, и никого не выводит. Окно
   * считается от этого мига.
   */
  @Test
  void whoeverAsksFirstAfterTheWakeSeesTheStallHimself() {
    var swept = recovering();
    var observed = recovering();
    var asked = recovering();
    run(2000);
    freeze(180_000);
    unseen(observed);
    assertThatCode(() -> token(asked)).doesNotThrowAnyException();
    lifecycle.sweepRoom(swept.roomId());
    for (var host : List.of(swept, observed, asked))
      assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    // Теперь проснулся и поток пульса: возобновление — тот же миг, окно от него не удваивается.
    pulse.tick();
    advance(window() - 1000);
    lifecycle.sweepRoom(swept.roomId());
    assertThat(status(swept)).isEqualTo(RoomState.Status.RECOVERING);
    advance(1000);
    lifecycle.sweepRoom(swept.roomId());
    assertThat(status(swept)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Тот, кого SFU всё это время видел, после простоя снова на связи — а не выведен по сроку,
   * который вышел, пока ядро стояло: ради этих людей всё и делается. И тот, кто вернулся на узел
   * уже после простоя, услышан: событие узла о входе не отбрасывается из-за записанного срока.
   */
  @Test
  void afterAStallWhoeverIsOnTheNodeIsBackOnline() {
    var seen = recovering();
    var returned = recovering();
    run(2000);
    freeze(180_000);
    media.observe(seen.roomId(), Map.of(seen.participantId(), "PA_first"), now.get());
    media.webhook(
        returned.roomId(), returned.participantId(), "PA_second", "participant_joined", now.get());
    for (var host : List.of(seen, returned)) {
      assertThat(status(host)).isEqualTo(RoomState.Status.CONNECTED);
      assertThat(member(host).recoveryDeadline).isNull();
    }
  }

  /**
   * Перезапуск — тот же простой, и считается он от мига, когда ядро заработало, а не когда процесс
   * начал подниматься: запуск здесь дольше окна. Кто не вернулся и за окно после запуска — выходит.
   */
  @Test
  void startUpIsAResume() {
    var host = recovering();
    freeze(180_000);
    pulse.restart();
    advance(30_000);
    lifecycle.sweepRoom(host.roomId());
    unseen(host);
    assertThatCode(() -> token(host)).doesNotThrowAnyException();
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(window() - 1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Заморозки ходят пачками: ядро проснулось, и через миг встало ещё на семьдесят секунд — дольше и
   * окна, и предела для мёртвого пульса. После второго пробуждения окно снова целое.
   */
  @Test
  void twoStallsInARowEachGetAWindow() {
    var host = recovering();
    run(2000);
    freeze(180_000);
    pulse.tick();
    lifecycle.sweepRoom(host.roomId());
    freeze(70_000);
    lifecycle.sweepRoom(host.roomId());
    unseen(host);
    assertThatCode(() -> token(host)).doesNotThrowAnyException();
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    pulse.tick();
    run(window() - 1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * После заморозки первый запрос к базе часто падает на оборванном соединении. Комнате, на которой
   * проход упал, ничего за это не бывает: окно ей никто не «выдавал» отдельно, оно считается, — и
   * следующий удачный проход её не выводит.
   */
  @Test
  void aRoomWhoseFirstSweepFailedAfterTheWakeKeepsItsWindow() {
    var host = recovering();
    run(2000);
    freeze(180_000);
    pulse.tick();
    clearInvocations(lifecycle);
    doThrow(new DataAccessResourceFailureException("соединение оборвано"))
        .doCallRealMethod()
        .when(lifecycle)
        .sweepRoom(host.roomId());
    core.deadlines();
    run(window() - 1000);
    verify(lifecycle, times(config.recoverySeconds())).sweepRoom(host.roomId());
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  // Что простоем не считается ----------------------------------------------------------------

  /**
   * Медленный проход — не простой. Проход пятнадцать секунд ждал замок строки, срок за это время
   * вышел; процесс всё это время шёл, пульс писался — человек выходит как всегда. Когда простой
   * узнавался по разрыву между проходами, такая комната отодвигала сроки всем и каждый проход.
   */
  @Test
  void aSlowPassIsNotAStall() {
    var slow = recovering();
    var other = recovering();
    run(window() - 6000);
    doAnswer(
            sweep -> {
              advance(15_000);
              return sweep.callRealMethod();
            })
        .doCallRealMethod()
        .when(lifecycle)
        .sweepRoom(slow.roomId());
    run(1000);
    assertThat(status(slow)).isEqualTo(RoomState.Status.EXPIRED);
    run(1000);
    assertThat(status(other)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Ядро шло без разрыва, а человек за окно не вернулся — проход сроков выводит его в срок. Тишина
   * пульса ровно в порог — ещё не простой: срок действует как записан.
   */
  @Test
  void withoutAStallTheDeadlineExpiresAsBefore() {
    var host = recovering();
    long deadline = member(host).recoveryDeadline;
    run(window() - 1000 - Heartbeat.STALL_MS);
    freeze(Heartbeat.STALL_MS);
    assertThat(pulse.deadline(deadline, now.get())).isEqualTo(deadline);
    pulse.tick();
    core.deadlines();
    assertThat(pulse.deadline(deadline, now.get())).isEqualTo(deadline);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(member(host).recoveryDeadline).isNull();
  }

  /**
   * То же — сверка с SFU: срок вышел между двумя проходами, и она выводит, не дожидаясь прохода.
   */
  @Test
  void withoutAStallTheSfuCheckExpiresAsBefore() {
    var host = recovering();
    run(window() - 1000);
    advance(1000);
    unseen(host);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /** То же — токен: срок вышел, проход до человека ещё не дошёл, а отказ уже есть. */
  @Test
  void withoutAStallAPassedDeadlineRefusesTheTokenAsBefore() {
    var host = recovering();
    run(window() - 1000);
    advance(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    assertTokenRefused(host);
  }

  // Двое часов -------------------------------------------------------------------------------

  /**
   * Гипервизор держал машину на паузе: монотонные часы гостя этого не заметили, а настенные
   * синхронизация времени подвела одним шагом на минуту. Сроки стоят по настенным — это простой.
   */
  @Test
  void aWallClockStepForwardIsAResume() {
    var host = recovering();
    run(2000);
    now.addAndGet(60_000);
    ticks.addAndGet(500_000_000);
    pulse.tick();
    run(window() - 1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Настенные часы перевели на минуту назад — не простой. Раньше срока никто не выходит (записанный
   * срок теперь просто дальше), и лишнего времени не получает никто: срок, назначенный после
   * перевода, действует как записан и выходит секунда в секунду.
   */
  @Test
  void aWallClockStepBackIsNotAResume() {
    var early = recovering();
    long deadline = member(early).recoveryDeadline;
    run(5000);
    now.addAndGet(-60_000);
    ticks.addAndGet(500_000_000);
    pulse.tick();
    assertThat(pulse.deadline(deadline, now.get())).isEqualTo(deadline);
    var late = recovering();
    long stored = member(late).recoveryDeadline;
    assertThat(pulse.deadline(stored, now.get())).isEqualTo(stored);
    run(window() - 1000);
    assertThat(status(late)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(late)).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(status(early)).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(early).recoveryDeadline).isEqualTo(deadline);
  }

  // Поток пульса умер ------------------------------------------------------------------------

  /**
   * Запись пульса устарела, а новой всё нет: поток пульса мёртв. Минуту от первого, кто это увидел,
   * устаревшая запись считается простоем, дальше — нет: сроки снова выходят, иначе не выходил бы
   * никто и никогда. Новая запись возвращает всё на место: следующая тишина — снова простой.
   */
  @Test
  void aDeadTickerDoesNotHoldDeadlinesForever(CapturedOutput output) {
    var host = recovering();
    var later = recovering();
    run(2000);
    freeze(4000);
    lifecycle.sweepRoom(host.roomId());
    freeze(Heartbeat.LENIENCY_MAX_MS);
    lifecycle.sweepRoom(host.roomId());
    assertThat(output).doesNotContain("Heartbeat has not ticked");
    freeze(1);
    lifecycle.sweepRoom(host.roomId());
    assertThat(output).containsOnlyOnce("Heartbeat has not ticked");
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    freeze(window() - 1);
    lifecycle.sweepRoom(host.roomId());
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
    assertThat(output).containsOnlyOnce("Heartbeat has not ticked");

    pulse.tick();
    freeze(10_000);
    lifecycle.sweepRoom(later.roomId());
    freeze(15_000);
    lifecycle.sweepRoom(later.roomId());
    assertThat(status(later)).isEqualTo(RoomState.Status.RECOVERING);
  }

  /**
   * Настоящий поток пульса идёт сам: за три с половиной секунды работы ядра простоя не видно.
   * Расписание в тестах выключено, и больше этот поток не проверяет никто. С запуска —
   * возобновление: срок, вышедший до него, действует ещё окно.
   *
   * <p>Часы ведёт тест, а поток пишет пульс раз в миллисекунду (06.12.2026): раньше тест спал три с
   * половиной настоящих секунды и на занятой машине мог упасть. Каждый шаг часов — четверть
   * секунды, и тест ждёт, пока поток запишет пульс уже после шага.
   */
  @Test
  void theRealTickerKeepsTheHeartbeatFresh() throws InterruptedException {
    var ticked = new AtomicLong();
    LongSupplier wall =
        () -> {
          if ("heartbeat".equals(Thread.currentThread().getName())) ticked.incrementAndGet();
          return now.get();
        };
    var real = new Heartbeat(wall, ticks::get, window(), 1);
    try {
      long started = now.get();
      assertThat(real.deadline(0, started)).isEqualTo(started + window());
      for (long passed = 0; passed < Heartbeat.STALL_MS + 500; passed += 250) {
        long seen = ticked.get();
        now.addAndGet(250);
        ticks.addAndGet(250_000_000);
        // Две записи после шага: первая могла начаться до него.
        long until = System.nanoTime() + 5_000_000_000L;
        while (ticked.get() < seen + 2) {
          assertThat(System.nanoTime()).as("heartbeat thread ticks").isLessThan(until);
          Thread.sleep(1);
        }
      }
      assertThat(real.resumedAt(now.get())).isEqualTo(started);
    } finally {
      real.stop();
    }
  }

  /**
   * Без расписания пульса нет, и сроки действуют как записаны: на этом стоят все остальные тесты
   * ядра, которые зовут уборку сами и двигают часы на минуты.
   */
  @Test
  void withoutSchedulingDeadlinesAreAsStored() {
    var off = new Heartbeat(clock, config, false);
    freeze(180_000);
    assertThat(off.deadline(5, now.get())).isEqualTo(5);
    assertThat(off.since(7, now.get())).isEqualTo(7);
  }

  /**
   * Браузер сказал «связь потерялась», а SFU человека видит; ядро тем временем стояло, и записанный
   * срок вышел. Первую половину окна после возобновления верят браузеру — человек остаётся в
   * восстановлении; дальше верят SFU — он снова на связи. Половина считается от действующего срока,
   * а не от записанного: от записанного она вышла бы ещё в простое, и браузеру не верили бы вовсе.
   */
  @Test
  void afterAStallTheClientsReportOfLossIsTrustedForHalfTheFreshWindow() {
    var host = create();
    connected(host);
    advance(2000);
    rooms.command(
        host.roomId(),
        host.credential(),
        new Command(UUID.randomUUID(), "media.lost", null, null, member(host).generation));
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(member(host).clientReportedLoss).isTrue();
    long deadline = member(host).recoveryDeadline;
    run(2000);
    freeze(180_000);
    pulse.tick();
    long resumed = now.get();
    assertThat(resumed).isGreaterThan(deadline);
    var present = Map.of(host.participantId(), "PA_first");
    media.observe(host.roomId(), present, now.get());
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    advance(window() / 2);
    media.observe(host.roomId(), present, now.get());
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    advance(500);
    media.observe(host.roomId(), present, now.get());
    assertThat(status(host)).isEqualTo(RoomState.Status.CONNECTED);
    assertThat(member(host).clientReportedLoss).isFalse();
  }

  // Срок пустой комнаты ----------------------------------------------------------------------

  /**
   * Пустая комната простояла вместе с ядром дольше своего срока: она не закрыта, пустота считается
   * от возобновления, — и через свой срок без людей комната закрывается, как раньше. В строке при
   * этом ничего не переписано: {@code emptySince} прежний, по нему же считается срок хранения.
   */
  @Test
  void aStallDoesNotCloseARoomAsLongEmpty() {
    var host = left();
    run(2000);
    long emptySince = rooms.read(host.roomId()).emptySince;
    var settled = row(host);
    freeze(config.emptyRoomSeconds() * 1000L + 120_000);
    pulse.tick();
    core.deadlines();
    run(config.emptyRoomSeconds() * 1000L - 1000);
    var room = rooms.read(host.roomId());
    assertThat(room.closedAt).isNull();
    assertThat(room.emptySince).isEqualTo(emptySince);
    assertThat(row(host)).isEqualTo(settled);
    run(1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();
  }

  /** Без простоя пустая комната закрывается через свой срок, как раньше. */
  @Test
  void withoutAStallAnEmptyRoomClosesAsBefore() {
    var host = left();
    run(1000);
    run(config.emptyRoomSeconds() * 1000L - 1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNull();
    run(1000);
    assertThat(rooms.read(host.roomId()).closedAt).isNotNull();
  }

  // Проход сроков ----------------------------------------------------------------------------

  /**
   * Комнату не удаётся пройти — ни в одном проходе, и в проходе она первая (порядок задан здесь же,
   * от порядка строк в базе тест не зависит). Остальные проходятся как всегда: не вернувшийся
   * выходит в срок, общие таблицы убираются. В журнале о больной комнате — строка раз в минуту, а
   * не каждую секунду.
   */
  @Test
  void aRoomThatCannotBeSweptDoesNotStopTheOthers(CapturedOutput output) {
    var bad = recovering();
    var good = recovering();
    doReturn(List.of(bad.roomId(), good.roomId())).when(repository).ids();
    doThrow(new IllegalStateException("снимок не читается"))
        .when(lifecycle)
        .sweepRoom(bad.roomId());
    clearInvocations(lifecycle);
    run(window());
    assertThat(status(good)).isEqualTo(RoomState.Status.EXPIRED);
    verify(lifecycle, times(config.recoverySeconds())).sweepLedger();
    String line = "Deadline pass skipped room " + bad.roomId();
    assertThat(output).containsOnlyOnce(line);
    run(MediaReconciler.SKIP_WARN_MS - window());
    assertThat(output).containsOnlyOnce(line);
    run(1000);
    assertThat(output.toString().split(line, -1)).hasSize(3);
  }

  /**
   * База лежала десять секунд: процесс шёл, пульс писался, но вернуться во встречу было нельзя —
   * это тоже простой, и окно считается от первого удачного прохода.
   */
  @Test
  void aDatabaseOutageIsAResume() {
    var host = recovering();
    run(window() - 12_000);
    doThrow(new DataAccessResourceFailureException("база недоступна")).when(repository).ids();
    for (int second = 0; second < 10; second++) {
      advance(1000);
      assertThatThrownBy(() -> core.deadlines())
          .isInstanceOf(DataAccessResourceFailureException.class);
    }
    doCallRealMethod().when(repository).ids();
    run(1000);
    long resumed = now.get();
    assertThat(pulse.deadline(member(host).recoveryDeadline, now.get()))
        .isEqualTo(resumed + window());
    run(window() - 1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * База ушла, и запрос списка комнат тридцать секунд ждал соединения (по умолчанию столько ждёт
   * пул), а потом отказал; следующий проход через секунду удачен. Простой — эти тридцать с лишним
   * секунд, а не секунда после отказа: срок, вышедший, пока запрос ждал, не выводит, — и выводит
   * через окно после возобновления, если человек так и не вернулся.
   */
  @Test
  void aDatabaseOutageCountsFromTheStartOfTheFailedRequest() {
    var host = recovering();
    long deadline = member(host).recoveryDeadline;
    run(window() - 12_000);
    doAnswer(
            list -> {
              advance(30_000);
              throw new DataAccessResourceFailureException("соединение не получено за 30 с");
            })
        .doCallRealMethod()
        .when(repository)
        .ids();
    assertThatThrownBy(() -> core.deadlines())
        .isInstanceOf(DataAccessResourceFailureException.class);
    assertThat(now.get()).isGreaterThan(deadline);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(window() - 1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Один отказ, вернувшийся сразу, и удачный проход через секунду — не простой: срок, вышедший за
   * эту секунду, выводит как всегда.
   */
  @Test
  void aSingleQuickDatabaseFailureIsNotAResume() {
    var host = recovering();
    long deadline = member(host).recoveryDeadline;
    run(window() - 2000);
    doThrow(new DataAccessResourceFailureException("соединение оборвано"))
        .doCallRealMethod()
        .when(repository)
        .ids();
    advance(1000);
    assertThatThrownBy(() -> core.deadlines())
        .isInstanceOf(DataAccessResourceFailureException.class);
    run(1000);
    assertThat(now.get()).isGreaterThanOrEqualTo(deadline);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Список комнат читался пятнадцать секунд, но прочитался — это тоже простой (06.12.2026). Список
   * читается без замка строки, и долго он читается, только когда пул соединений или база заняты
   * целиком: пока он ждал, ждали и команды {@code media.restored}, и вебхуки узла, — вернуться во
   * встречу было нельзя. Срок, вышедший за это время, не выводит; окно — от конца чтения.
   */
  @Test
  void aSlowListOfRoomsIsAResume() {
    var host = recovering();
    run(window() - 6000);
    doAnswer(
            list -> {
              advance(15_000);
              return list.callRealMethod();
            })
        .doCallRealMethod()
        .when(repository)
        .ids();
    core.deadlines();
    long resumed = now.get();
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(pulse.deadline(member(host).recoveryDeadline, now.get()))
        .isEqualTo(resumed + window());
    run(window() - 1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.RECOVERING);
    run(1000);
    assertThat(status(host)).isEqualTo(RoomState.Status.EXPIRED);
  }

  /**
   * Пока база лежит, никого не выводит и другой путь, который дошёл до неё раньше прохода сроков
   * (06.12.2026): выдача токена и проверка «вход не кончился», сверка с SFU. Отказ списка комнат
   * объявляет недоступность базы, и до первого удачного чтения каждый срок действует не меньше окна
   * от «сейчас»; с удачного чтения окно считается от него, как после простоя.
   */
  @Test
  void duringADatabaseOutageNoOtherPathExpires() {
    var observed = recovering();
    var asked = recovering();
    long deadline = member(asked).recoveryDeadline;
    run(window() - 6000);
    doThrow(new DataAccessResourceFailureException("база недоступна")).when(repository).ids();
    advance(1000);
    assertThatThrownBy(() -> core.deadlines())
        .isInstanceOf(DataAccessResourceFailureException.class);
    advance(6000);
    assertThat(now.get()).isGreaterThan(deadline);
    unseen(observed);
    assertThatCode(() -> token(asked)).doesNotThrowAnyException();
    assertThat(status(observed)).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(status(asked)).isEqualTo(RoomState.Status.RECOVERING);

    doCallRealMethod().when(repository).ids();
    run(1000);
    long resumed = now.get();
    for (var host : List.of(observed, asked))
      assertThat(pulse.deadline(member(host).recoveryDeadline, now.get()))
          .isEqualTo(resumed + window());
    advance(window() - 1000);
    unseen(observed);
    assertThat(status(observed)).isEqualTo(RoomState.Status.RECOVERING);
    advance(1000);
    unseen(observed);
    assertThat(status(observed)).isEqualTo(RoomState.Status.EXPIRED);
    assertTokenRefused(asked);
  }

  /**
   * Недоступность базы — счёт пульса без записи в комнаты: пока она объявлена, срок — не раньше
   * окна от «сейчас», пустота — не раньше «сейчас»; возобновление снимает её, и дальше срок
   * считается от него. Короткий отказ, который снят без возобновления, сроков не двигает.
   */
  @Test
  void anOutageHoldsDeadlinesUntilTheResume() {
    var beat = new Heartbeat(now::get, ticks::get, window());
    beat.resumedAt(now.get());
    // Запуск позади: окно после него вышло, пульс писался.
    beating(beat, window() + 1000);
    long stored = now.get() - 1;
    assertThat(beat.deadline(stored, now.get())).isEqualTo(stored);
    beat.outage();
    assertThat(beat.deadline(stored, now.get())).isEqualTo(now.get() + window());
    assertThat(beat.since(stored, now.get())).isEqualTo(now.get());
    beating(beat, 5000);
    assertThat(beat.deadline(stored, now.get())).isEqualTo(now.get() + window());
    long resumed = now.get();
    beat.resume(resumed);
    beating(beat, 1000);
    assertThat(beat.deadline(stored, now.get())).isEqualTo(resumed + window());
    beating(beat, window());
    assertThat(beat.deadline(stored, now.get())).isLessThanOrEqualTo(now.get());

    long passed = now.get() - 1;
    beat.outage();
    assertThat(beat.deadline(passed, now.get())).isEqualTo(now.get() + window());
    beat.restored();
    assertThat(beat.deadline(passed, now.get())).isEqualTo(passed);
  }

  /** Пульс {@code beat} идёт {@code ms}: часы движутся, запись — раз в полсекунды. */
  static void beating(Heartbeat beat, long ms) {
    for (long left = ms; left > 0; left -= 500) {
      long step = Math.min(500, left);
      now.addAndGet(step);
      ticks.addAndGet(step * 1_000_000);
      beat.tick();
    }
  }

  // Недоступность базы — с пределом; чтение, которое застряло, — тоже недоступность (06.12.2026) --

  /** Пульс на часах теста, запуск позади: окно после него вышло. */
  Heartbeat settled() {
    var beat = new Heartbeat(now::get, ticks::get, window());
    beat.resumedAt(now.get());
    beating(beat, window() + 1000);
    return beat;
  }

  /**
   * Недоступность базы, которую никто не снял, действует не дольше {@link Heartbeat#OUTAGE_MAX_MS}:
   * иначе зависшее соединение держало бы сроки, пустые комнаты и узлы бесконечно. Каждый новый
   * отказ продлевает её. Об истечении — одна строка журнала.
   */
  @Test
  void anOutageThatIsNeverClearedLapsesAfterAMinute(CapturedOutput output) {
    var beat = settled();
    long stored = now.get() - 1;
    beat.outage();
    beating(beat, Heartbeat.OUTAGE_MAX_MS - 500);
    assertThat(beat.resumedAt(now.get())).isEqualTo(now.get());
    beating(beat, 500);
    assertThat(beat.resumedAt(now.get())).isLessThan(now.get());
    assertThat(beat.deadline(stored, now.get())).isEqualTo(stored);
    beating(beat, 5000);
    beat.resumedAt(now.get());
    assertThat(output).containsOnlyOnce("Database outage was never cleared");

    var again = settled();
    long passed = now.get() - 1;
    again.outage();
    beating(again, 50_000);
    again.outage();
    beating(again, 50_000);
    assertThat(again.resumedAt(now.get())).isEqualTo(now.get());
    assertThat(again.deadline(passed, now.get())).isEqualTo(now.get() + window());
  }

  /**
   * Чтение списка комнат, которое ждёт дольше порога, — недоступность базы, пока оно ждёт: тот, кто
   * успел к базе раньше, не выводит. Ждёт меньше порога — сроки как записаны; дольше {@link
   * Heartbeat#OUTAGE_MAX_MS} — тоже как записаны, и об этом одна строка журнала.
   */
  @Test
  void aPendingReadHoldsDeadlinesOnlyBetweenTheStallAndTheBound(CapturedOutput output) {
    var beat = settled();
    long stored = now.get() - 1;
    beat.readStarted();
    beating(beat, 2000);
    assertThat(beat.deadline(stored, now.get())).isEqualTo(stored);
    beating(beat, 18_000);
    assertThat(beat.deadline(stored, now.get())).isEqualTo(now.get() + window());
    beating(beat, 50_000);
    assertThat(beat.deadline(stored, now.get())).isEqualTo(stored);
    beat.resumedAt(now.get());
    assertThat(output).containsOnlyOnce("Room list read has been pending");
    beat.readEnded();
    assertThat(beat.deadline(stored, now.get())).isEqualTo(stored);
  }

  /**
   * Пул занят: проход сроков двадцать секунд ждёт список комнат, а сверка с SFU и выдача токена
   * получают соединение раньше — и никого не выводят. Когда список наконец прочитан, это
   * возобновление, как прежде.
   */
  @Test
  void whileTheListOfRoomsIsStuckOtherPathsDoNotExpire() {
    var observed = recovering();
    var asked = recovering();
    long deadline = member(asked).recoveryDeadline;
    run(window() - 6000);
    doAnswer(
            list -> {
              advance(20_000);
              assertThat(now.get()).isGreaterThan(deadline);
              unseen(observed);
              assertThatCode(() -> token(asked)).doesNotThrowAnyException();
              assertThat(status(observed)).isEqualTo(RoomState.Status.RECOVERING);
              return list.callRealMethod();
            })
        .doCallRealMethod()
        .when(repository)
        .ids();
    core.deadlines();
    assertThat(status(observed)).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(status(asked)).isEqualTo(RoomState.Status.RECOVERING);
  }

  /**
   * Длительность чтения — по монотонным часам: шаг настенных часов на 10 с посреди быстрого чтения
   * проход сроков возобновлением не отмечает.
   */
  @Test
  void aWallClockJumpDuringAFastReadIsNotTheReconcilersResume(CapturedOutput output) {
    recovering();
    run(2000);
    int before = pulse.resumes.get();
    doAnswer(
            list -> {
              now.addAndGet(10_000);
              return list.callRealMethod();
            })
        .doCallRealMethod()
        .when(repository)
        .ids();
    core.deadlines();
    assertThat(pulse.resumes.get()).isEqualTo(before);
    assertThat(output).doesNotContain("Rooms took");
  }

  /** Чтение каждый раз дольше порога — строка журнала о медленном чтении раз в минуту, не чаще. */
  @Test
  void aSlowReadIsLoggedOncePerMinute(CapturedOutput output) {
    doAnswer(
            list -> {
              advance(Heartbeat.STALL_MS + 1000);
              return list.callRealMethod();
            })
        .when(repository)
        .ids();
    for (int pass = 0; pass < 10; pass++) core.deadlines();
    assertThat(output).containsOnlyOnce("Rooms took");
    for (int pass = 0; pass < 6; pass++) core.deadlines();
    assertThat(output.toString().split("Rooms took", -1)).hasSize(3);
  }
}
