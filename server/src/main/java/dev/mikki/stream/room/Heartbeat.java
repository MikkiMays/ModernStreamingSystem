package dev.mikki.stream.room;

import java.time.Clock;
import java.util.function.LongSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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

  /**
   * Сколько сторож держит сроки после того, как простой замечен, а отметки пульса всё нет.
   *
   * <p>Без предела всё держалось бы на одном потоке: проход сроков встал (ждёт замок, не достаёт
   * соединения, упал планировщик) — и по сроку не выходит никто и никогда: призраки в {@code
   * RECOVERING} занимают места, пустые комнаты не закрываются, перевод встречи отвечает «занято».
   * Минуты проходу хватает с запасом, чтобы простить простой и отметиться; не отметился — сроки
   * снова считаются как до сторожа, без прощения.
   *
   * <p>Считается от мига, когда простой ЗАМЕЧЕН, а не от последней отметки: ядру, простоявшему три
   * минуты, снисхождение нужно после того, как оно проснулось, — а от последней отметки к этому
   * мигу прошло бы уже втрое больше предела.
   */
  public static final long LENIENCY_MAX_MS = 60_000;

  private static final Logger log = LoggerFactory.getLogger(Heartbeat.class);

  /** Миг по обоим часам: настенные — мс, монотонные — нс. */
  public record Mark(long wall, long nanos) {}

  private final boolean watching;
  private final LongSupplier wall;
  private final LongSupplier monotonic;

  /** Последняя отметка пульса; {@code null} — с запуска их ещё не было. */
  private Mark last;

  /** Когда нынешний простой замечен, монотонные нс; {@code null} — простоя нет или не замечен. */
  private Long noticed;

  /** Предел снисхождения вышел, и об этом уже сказано в журнале — до следующей отметки. */
  private boolean spent;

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

  /** Который сейчас миг по обоим часам. */
  public Mark mark() {
    return new Mark(wall.getAsLong(), monotonic.getAsLong());
  }

  /**
   * Сколько прошло между двумя мигами, мс: большее из двух часов. Назад настенные часы уходят,
   * монотонные — нет, поэтому перевод времени назад простоем не выглядит.
   */
  public static long between(Mark from, Mark to) {
    return Math.max((to.nanos - from.nanos) / 1_000_000L, to.wall - from.wall);
  }

  /**
   * Тишина от последней отметки пульса до мига {@code at}, мс; {@code null} — отметок с запуска не
   * было. Это для самого прохода сроков: он решает, прощать ли, по тому, сколько молчал, а не по
   * тому, держит ли ещё сторож ({@link #stalled}), — кого не вывели до его возвращения, тех он
   * простит и после предела.
   */
  public synchronized Long silence(Mark at) {
    return last == null ? null : between(last, at);
  }

  /**
   * Ядро стояло, и это ещё не прощено: с запуска отметок не было или с последней прошло больше
   * {@link #STALL_MS} по любым из двух часов — и с мига, когда это замечено, прошло не больше
   * {@link #LENIENCY_MAX_MS}. Замечает простой первый же такой вопрос.
   *
   * <p>Кто собирается вывести человека по сроку — сначала читает настенное время, потом спрашивает
   * здесь: заморозка между двумя чтениями тогда не во вред.
   */
  public synchronized boolean stalled() {
    if (!watching) return false;
    var at = mark();
    if (last != null && between(last, at) <= STALL_MS) return false;
    if (noticed == null) noticed = at.nanos;
    long lenient = (at.nanos - noticed) / 1_000_000L;
    if (lenient <= LENIENCY_MAX_MS) return true;
    if (!spent) {
      spent = true;
      log.error(
          "Deadline pass has not completed for {} s — expiry resumes without forgiveness",
          lenient / 1000);
    }
    return false;
  }

  /**
   * Проход сроков жив: зовёт только он, и после простоя — не раньше, чем простил его. Миг отметки
   * берётся ДО проверки, которую она подтверждает: заморозка между проверкой и отметкой тогда
   * остаётся видна следующему, кто спросит.
   */
  public synchronized void beat(Mark at) {
    last = at;
    noticed = null;
    spent = false;
  }

  public void beat() {
    beat(mark());
  }
}
