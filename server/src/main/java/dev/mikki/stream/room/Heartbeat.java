package dev.mikki.stream.room;

import java.time.Clock;
import java.util.function.LongSupplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Пульс ядра: шёл ли проход сроков или ядро стояло (05.12.2026).
 *
 * <p>Сроки комнат — по настенным часам. Ядро хост замораживал на 30 с – 3 мин, и за это время срок
 * восстановления связи выходил сам собой, хотя вернуть связь, пока ядро стояло, было нельзя: людей
 * на здоровых медиаузлах выводило из встречи первое же место, которое после простоя смотрело на
 * срок. Таких мест несколько, и идут они на разных потоках: секундный проход ({@link
 * Lifecycle#sweepRoom}), сверка с медиаузлом ({@code MediaService.observe}), проверка участника при
 * выдаче токена и на сигналинге ({@link RoomService#requireActive}). Поэтому сторож один на всех:
 * проход сроков отмечает здесь, что он жив ({@link #beat}), а каждое из этих мест, прежде чем
 * вывести человека по сроку, спрашивает, не стояло ли ядро ({@link #stalled}). Пока простой не
 * прощён ({@link Lifecycle#forgive}), по сроку не выводят никого.
 *
 * <p>ЧАСОВ ДВОЕ, И ХВАТАЕТ ЛЮБЫХ. Монотонные показывают, что стоял сам процесс. Но когда машину
 * ставит на паузу гипервизор, монотонные часы гостя могут не уйти вперёд вовсе, а настенные потом
 * одним шагом подводит синхронизация времени — и сроки, которые стоят по настенным, выходят так же
 * разом. Назад настенные тоже переводят; это не простой, и сроки от этого только отодвигаются.
 *
 * <p>С запуска до первой отметки ядро тоже «стояло»: сколько оно лежало до этого, неизвестно.
 *
 * <p>Без расписания ({@code stream.scheduling-enabled=false}: тесты и разовые запуски ядра) прохода
 * сроков нет, отмечать пульс некому — сторож выключен, и сроки считаются как всегда.
 */
@Component
public class Heartbeat {
  /**
   * Тишина между отметками, после которой считается, что ядро стояло.
   *
   * <p>Проход сроков идёт раз в секунду и отмечается после каждой комнаты. Три секунды без отметки
   * — уже не задержка планировщика.
   */
  public static final long STALL_MS = 3_000;

  /** Отметка по обоим часам: настенные — мс, монотонные — нс. */
  private record Beat(long wall, long nanos) {}

  private final boolean watching;
  private final LongSupplier wall;
  private final LongSupplier monotonic;

  /** Последняя отметка; {@code null} — с запуска их ещё не было. */
  private volatile Beat last;

  @Autowired
  public Heartbeat(Clock clock, @Value("${stream.scheduling-enabled:true}") boolean scheduled) {
    this(scheduled, clock::millis, System::nanoTime);
  }

  /** Со своими часами — для тестов простоя ядра. */
  public Heartbeat(LongSupplier wall, LongSupplier monotonic) {
    this(true, wall, monotonic);
  }

  private Heartbeat(boolean watching, LongSupplier wall, LongSupplier monotonic) {
    this.watching = watching;
    this.wall = wall;
    this.monotonic = monotonic;
  }

  /**
   * Ядро стояло, и это ещё не прощено: с запуска отметок не было или с последней прошло больше
   * {@link #STALL_MS} по любым из двух часов. Кто собирается вывести человека по сроку — сначала
   * читает настенное время, потом спрашивает здесь: заморозка между двумя чтениями тогда не во
   * вред.
   */
  public boolean stalled() {
    if (!watching) return false;
    var beat = last;
    return beat == null || silence(beat) > STALL_MS;
  }

  /** Проход сроков жив: зовёт только он, и после простоя — не раньше, чем простил его. */
  public void beat() {
    last = new Beat(wall.getAsLong(), monotonic.getAsLong());
  }

  /** Сколько длится тишина, мс, — для журнала; {@code null} — с запуска отметок не было. */
  public Long silentMs() {
    var beat = last;
    return beat == null ? null : silence(beat);
  }

  /** Большее из двух: назад настенные часы уходят, монотонные — нет, и меньше нуля не бывает. */
  private long silence(Beat beat) {
    return Math.max(
        (monotonic.getAsLong() - beat.nanos) / 1_000_000L, wall.getAsLong() - beat.wall);
  }
}
