package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaRoomCloser;
import dev.mikki.stream.room.RoomState;
import dev.mikki.stream.shared.Problem;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executor;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Комната SFU распускается после фиксации транзакции и не под замком комнаты (R97). */
class MediaRoomCloserTest {
  final MediaGateway gateway = mock(MediaGateway.class);
  final List<Runnable> queued = new ArrayList<>();
  final Executor executor = queued::add;
  final RoomState room = new RoomState();
  final ListAppender<ILoggingEvent> journal = new ListAppender<>();
  final Logger logger = (Logger) LoggerFactory.getLogger(MediaRoomCloser.class);

  @BeforeEach
  void setUp() {
    journal.start();
    logger.addAppender(journal);
  }

  @AfterEach
  void tearDown() {
    logger.detachAppender(journal);
    if (TransactionSynchronizationManager.isSynchronizationActive())
      TransactionSynchronizationManager.clearSynchronization();
  }

  List<ILoggingEvent> warnings() {
    return journal.list.stream().filter(e -> e.getLevel() == Level.WARN).toList();
  }

  private MediaRoomCloser closer() throws Exception {
    var ctor = MediaRoomCloser.class.getDeclaredConstructor(MediaGateway.class, Executor.class);
    ctor.setAccessible(true);
    return ctor.newInstance(gateway, executor);
  }

  @Test
  void waitsForCommitAndLeavesTheLockBeforeTouchingTheSfu() throws Exception {
    room.id = "r1";
    TransactionSynchronizationManager.initSynchronization();
    closer().closed(room, "host", 1L);
    // До фиксации — ничего: ни в исполнитель, ни в SFU.
    assertThat(queued).isEmpty();
    verifyNoInteractions(gateway);
    for (var sync : TransactionSynchronizationManager.getSynchronizations()) sync.afterCommit();
    // После фиксации — задача в своём потоке, SFU всё ещё не тронут (замок комнаты уже снят).
    assertThat(queued).hasSize(1);
    verifyNoInteractions(gateway);
    queued.get(0).run();
    verify(gateway).close(null, "r1");
  }

  @Test
  void withoutATransactionClosesRightAwayThroughTheExecutor() throws Exception {
    room.id = "r2";
    closer().closed(room, "empty", 1L);
    assertThat(queued).hasSize(1);
    queued.get(0).run();
    verify(gateway).close(null, "r2");
  }

  @Test
  void sfuFailureIsLoggedNotThrown() throws Exception {
    room.id = "r3";
    doThrow(new Problem(503, "MEDIA_UNAVAILABLE", "нет")).when(gateway).close(null, "r3");
    closer().closed(room, "host", 1L);
    queued.get(0).run();
    verify(gateway).close(null, "r3");
  }

  /**
   * Пустую комнату LiveKit распускает сам через {@code departure_timeout} (60 с), а встречу по
   * пустоте ядро закрывает почти тогда же: SFU отвечает «такой комнаты нет». Это не сбой —
   * распускать нечего, и в журнале предупреждения нет (12.12 их было три на ровном месте).
   */
  @Test
  void missingSfuRoomIsNotAWarning() throws Exception {
    room.id = "r4";
    when(gateway.close(null, "r4")).thenReturn(false);
    closer().closed(room, "empty", 1L);
    queued.get(0).run();
    verify(gateway).close(null, "r4");
    assertThat(warnings()).isEmpty();
  }

  /** Настоящий отказ медиасервера по-прежнему предупреждение — одно. */
  @Test
  void sfuFailureStillWarns() throws Exception {
    room.id = "r5";
    when(gateway.close(null, "r5")).thenThrow(new Problem(503, "MEDIA_UNAVAILABLE", "нет"));
    closer().closed(room, "host", 1L);
    queued.get(0).run();
    assertThat(warnings()).hasSize(1);
    assertThat(warnings().get(0).getFormattedMessage()).contains("r5");
  }
}
