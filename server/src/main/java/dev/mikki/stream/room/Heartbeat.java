package dev.mikki.stream.room;

import dev.mikki.stream.config.StreamProperties;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Пульс ядра: когда оно в последний раз снова пошло после простоя (05.12.2026).
 *
 * <p>Сроки комнат — по настенным часам. Ядро хост замораживал на 30 с – 3 мин, и за это время срок
 * восстановления связи выходил сам собой, хотя вернуть связь, пока ядро стояло, было нельзя: людей
 * на здоровых медиаузлах выводило из встречи первое же место, которое после простоя смотрело на
 * срок. То же после перезапуска ядра.
 *
 * <p>КАК УЗНАЁТСЯ ПРОСТОЙ. Свой поток раз в полсекунды записывает показания двух часов и больше
 * ничего не делает: ни базы, ни замков, ни сети. Между двумя записями прошло больше {@link
 * #STALL_MS} — процесс стоял, и миг этой записи запоминается как миг возобновления. Часов двое, и
 * хватает любых: монотонные показывают, что стоял сам процесс; но когда машину ставит на паузу
 * гипервизор, монотонные часы гостя могут не уйти вперёд вовсе, а настенные потом одним шагом
 * подводит синхронизация времени — и сроки, которые стоят по настенным, выходят так же разом.
 * Перевод настенных часов назад — не простой.
 *
 * <p>КАК ЭТО ДОХОДИТ ДО СРОКОВ. В комнатах ничего не переписывается. Срок считается там, где на
 * него смотрят: не раньше, чем через окно восстановления после возобновления ({@link #deadline}), а
 * пустота комнаты — не раньше самого возобновления ({@link #since}). Срок, назначенный после
 * возобновления, и так не меньше, и для него ничего не меняется; срок, назначенный до простоя или
 * вышедший за него, получает ровно одно целое окно — и дальше выходит как всегда. Счёт один и тот
 * же на любом потоке и по любому снимку комнаты, поэтому местам, которые смотрят на срок (проход
 * сроков, сверка с медиаузлом, проверка участника при выдаче токена и на сигналинге), не о чем
 * договариваться между собой.
 *
 * <p>ПОЧЕМУ НЕ ИНАЧЕ. Сначала простой узнавался по разрыву между проходами сроков, а сроки после
 * него переписывались в каждой комнате («прощение»). Проход сроков ходит в базу, и отличить
 * замёрзший процесс от прохода, который ждёт замок строки или соединение, такая схема не могла:
 * одна медленная комната — и каждый проход «прощал» всех, никто не выходил. А переписывание шло
 * наперегонки с остальными местами, и каждая заплатка добавляла свою гонку: заморозка посреди
 * прощения, снимок старше прощения, комната, до которой прощение не дошло.
 *
 * <p>Первый, кто спрашивает после простоя, может успеть раньше потока пульса — тот ещё не
 * проснулся. Поэтому спрашивающий сам смотрит, не устарела ли последняя запись, и если да —
 * возобновление считается от его «сейчас». Запись при этом он не трогает: её ведёт только поток
 * пульса. Запуск ядра — тоже возобновление: от мига, когда о сроке спросили впервые.
 *
 * <p>БАЗА ЛЕЖИТ — ТОЖЕ ПРОСТОЙ (06.12.2026). Процесс идёт, пульс пишется, а вернуться во встречу
 * нельзя. Об этом пульсу говорит проход сроков: отказ списка комнат — {@link #outage}, и пока база
 * не вернулась, возобновление — «сейчас» спрашивающего; первое удачное чтение — {@link #resume}
 * (или {@link #restored}, если отказ был короче порога). Чтение списка, которое ждёт дольше порога,
 * — тоже недоступность, пока ждёт ({@link #readStarted}). И то и другое держит сроки не дольше
 * {@link #OUTAGE_MAX_MS}: снять их может только удачное чтение, а оно может не прийти никогда.
 *
 * <p>Здоровье узлов смотрит только на отмеченное возобновление ({@link #stampedResumeAt}), без
 * недоступности базы, которая ещё идёт: иначе при недоступной базе мёртвый узел не объявлялся бы
 * мёртвым.
 *
 * <p>Без расписания ({@code stream.scheduling-enabled=false}: тесты и разовые запуски ядра) пульса
 * нет, и сроки считаются как записаны.
 */
@Component
public class Heartbeat {
  /**
   * Тишина между двумя записями пульса, после которой считается, что ядро стояло. Пульс идёт раз в
   * полсекунды; три секунды без записи — уже не задержка планировщика.
   */
  public static final long STALL_MS = 3_000;

  /**
   * Сколько устаревшая запись пульса считается простоем, если новой так и нет.
   *
   * <p>Страховка от мёртвого потока пульса: без неё каждый, кто спрашивает, видел бы «ядро только
   * что проснулось», и сроки отодвигались бы вечно — призраки в {@code RECOVERING} не уходят,
   * пустые комнаты не закрываются. Считается от мига, когда устаревшую запись увидели впервые, а не
   * от самой записи: ядру, простоявшему три минуты, окно нужно после того, как оно проснулось.
   */
  public static final long LENIENCY_MAX_MS = 60_000;

  /** Как часто идёт пульс. */
  static final long TICK_MS = 500;

  private static final Logger log = LoggerFactory.getLogger(Heartbeat.class);

  /** Показания обоих часов: настенные — мс, монотонные — нс. */
  private record Mark(long wall, long nanos) {}

  private final boolean watching;
  private final LongSupplier wall;
  private final LongSupplier monotonic;
  private final long windowMs;
  private final ScheduledExecutorService ticker;

  /** Последняя запись пульса. Пишет только {@link #tick}. */
  private Mark last;

  /** Когда ядро в последний раз снова пошло, по настенным часам. */
  private long resumedAt;

  /** О сроке ещё никто не спрашивал: первый вопрос после запуска и есть начало работы. */
  private boolean fresh = true;

  /** Когда устаревшую запись пульса увидели впервые, монотонные нс; {@code null} — она свежая. */
  private Long staleSince;

  /** Поток пульса признан мёртвым, и об этом уже сказано в журнале — до следующей записи. */
  private boolean dead;

  /**
   * Когда недоступность базы объявлена в последний раз ({@link #outage}), монотонные нс; {@code
   * null} — не объявлена или снята.
   */
  private Long outageSince;

  /** Об истечении этой недоступности уже сказано в журнале. */
  private boolean outageLapsed;

  /**
   * С какого мига ждёт чтение списка комнат ({@link #readStarted}), монотонные нс; {@code null} —
   * не ждёт.
   */
  private Long readingSince;

  /** О чтении, ждущем дольше предела, уже сказано в журнале. */
  private boolean readingLapsed;

  @Autowired
  public Heartbeat(
      Clock clock,
      StreamProperties config,
      @Value("${stream.scheduling-enabled:true}") boolean scheduled) {
    this(
        clock::millis,
        System::nanoTime,
        config.recoverySeconds() * 1000L,
        scheduled,
        scheduled,
        TICK_MS);
  }

  /**
   * Со своими часами и без своего потока — для тестов простоя: пульс там ведут руками ({@link
   * #tick}).
   */
  public Heartbeat(LongSupplier wall, LongSupplier monotonic, long windowMs) {
    this(wall, monotonic, windowMs, true, false, TICK_MS);
  }

  /**
   * Со своими часами и со своим потоком, который пишет пульс раз в {@code tickMs}, — для теста
   * самого потока: часы ведёт тест, и ждать настоящие секунды не нужно (06.12.2026).
   */
  public Heartbeat(LongSupplier wall, LongSupplier monotonic, long windowMs, long tickMs) {
    this(wall, monotonic, windowMs, true, true, tickMs);
  }

  private Heartbeat(
      LongSupplier wall,
      LongSupplier monotonic,
      long windowMs,
      boolean watching,
      boolean ticking,
      long tickMs) {
    this.watching = watching;
    this.wall = wall;
    this.monotonic = monotonic;
    this.windowMs = windowMs;
    this.last = new Mark(wall.getAsLong(), monotonic.getAsLong());
    this.resumedAt = last.wall;
    if (ticking) {
      ticker =
          Executors.newSingleThreadScheduledExecutor(
              task -> {
                var thread = new Thread(task, "heartbeat");
                thread.setDaemon(true);
                return thread;
              });
      ticker.scheduleWithFixedDelay(this::pulse, tickMs, tickMs, TimeUnit.MILLISECONDS);
    } else ticker = null;
  }

  @PreDestroy
  public void stop() {
    if (ticker != null) ticker.shutdownNow();
  }

  /** Шаг потока пульса: что бы ни случилось, следующий шаг состоится. */
  private void pulse() {
    try {
      tick();
    } catch (Throwable e) {
      log.error("Heartbeat tick failed", e);
    }
  }

  /**
   * Запись пульса. Между этой и прошлой прошло больше {@link #STALL_MS} по любым из двух часов —
   * ядро стояло и сейчас возобновилось. Настенные часы ушли назад — возобновление не может быть
   * позже «сейчас»: иначе сроки, назначенные после перевода, получали бы лишнее время.
   */
  public synchronized void tick() {
    var at = new Mark(wall.getAsLong(), monotonic.getAsLong());
    if (gap(at.wall, at.nanos) > STALL_MS) resumedAt = Math.max(resumedAt, at.wall);
    if (resumedAt > at.wall) resumedAt = at.wall;
    last = at;
    staleSince = null;
    dead = false;
  }

  /**
   * Ядро возобновилось в миг {@code now} по причине, которую пульс не видит: база была недоступна,
   * и вернуться во встречу всё это время было нельзя, хотя сам процесс шёл.
   */
  public synchronized void resume(long now) {
    resumedAt = Math.max(resumedAt, now);
    outageSince = null;
  }

  /**
   * Сколько недоступность базы и ждущее чтение списка комнат держат сроки, если их никто не снял.
   *
   * <p>Страховка (06.12.2026): снимает недоступность только удачное чтение, а зависшее соединение
   * может держать чтение четверть часа. Всё это время никто не выходил бы ни по одному пути, пустые
   * комнаты не закрывались бы. Каждый новый отказ продлевает недоступность: база, которая
   * продолжает отказывать, держит её.
   */
  public static final long OUTAGE_MAX_MS = 60_000;

  /**
   * База недоступна (06.12.2026): с этого мига и до {@link #resume} или {@link #restored}, но не
   * дольше {@link #OUTAGE_MAX_MS} от последнего вызова, возобновление — это «сейчас» спрашивающего,
   * и срок, на который смотрят, не раньше целого окна от «сейчас». Проход сроков узнаёт об отказе
   * базы первым — по отказу списка комнат, — но в базу ходят и другие места (выдача токена, сверка
   * с SFU, проверка сигналинга), и раньше любое из них, дошедшее до базы прежде прохода, выводило
   * по сроку, вышедшему, пока вернуться было нельзя. В комнатах при этом ничего не переписывается,
   * как и при простое процесса. Здоровье узлов на это не смотрит ({@link #stampedResumeAt}).
   */
  public synchronized void outage() {
    outageSince = monotonic.getAsLong();
    outageLapsed = false;
  }

  /**
   * База снова отвечает, а отказ был короче {@link #STALL_MS}: простоем он не считается, сроки
   * снова действуют как записаны или от прежнего возобновления. Отказ дольше — {@link #resume}.
   */
  public synchronized void restored() {
    outageSince = null;
  }

  /**
   * Проход сроков начал читать список комнат (06.12.2026). Чтение, которое ждёт дольше {@link
   * #STALL_MS}, — недоступность базы, пока оно ждёт: пул или база заняты целиком, и тот, кто
   * получил соединение раньше, не должен выводить по сроку, вышедшему за это время. Не дольше
   * {@link #OUTAGE_MAX_MS}. Возвращает миг начала по монотонным часам — от него {@link #msSince}.
   */
  public synchronized long readStarted() {
    long nanos = monotonic.getAsLong();
    readingSince = nanos;
    readingLapsed = false;
    return nanos;
  }

  /** Чтение списка комнат закончилось — удачно или нет. */
  public synchronized void readEnded() {
    readingSince = null;
  }

  /** Сколько прошло с мига {@code started} ({@link #readStarted}), мс, по монотонным часам. */
  public long msSince(long started) {
    return (monotonic.getAsLong() - started) / 1_000_000L;
  }

  /**
   * Когда ядро в последний раз снова пошло — для того, кто смотрит на срок в миг {@code now}.
   *
   * <p>Последняя запись пульса устарела — ядро только что проснулось, а поток пульса ещё нет:
   * возобновление — это «сейчас» спрашивающего. Так длится не дольше {@link #LENIENCY_MAX_MS} от
   * первого такого вопроса: дальше поток пульса считается мёртвым, и устаревшая запись больше
   * ничего не значит, пока не появится новая.
   *
   * <p>Пока объявлена недоступность базы ({@link #outage}) или чтение списка комнат ждёт дольше
   * порога ({@link #readStarted}), возобновление — тоже «сейчас»; записи пульса и мига
   * возобновления это не трогает. Только для сроков восстановления и пустоты комнат.
   */
  public synchronized long resumedAt(long now) {
    long stamped = stampedResumeAt(now);
    if (stamped == Long.MIN_VALUE) return stamped;
    long nanos = monotonic.getAsLong();
    return outageInForce(nanos) || readingInForce(nanos) ? now : stamped;
  }

  /**
   * Отмеченное возобновление ядра: простой процесса (в том числе увиденный тем, кто спросил раньше
   * потока пульса), запуск, конец отказа базы ({@link #resume}). Без недоступности базы, которая
   * ещё идёт (06.12.2026): по нему здоровье узлов начинает полосу промахов заново, и при
   * недоступности базы каждый промах начинал бы её снова — мёртвый узел не объявлялся бы мёртвым.
   */
  public synchronized long stampedResumeAt(long now) {
    if (!watching) return Long.MIN_VALUE;
    long nanos = monotonic.getAsLong();
    if (fresh) {
      fresh = false;
      resumedAt = Math.max(resumedAt, now);
    }
    if (gap(now, nanos) > STALL_MS) {
      if (staleSince == null) staleSince = nanos;
      long stale = (nanos - staleSince) / 1_000_000L;
      if (stale <= LENIENCY_MAX_MS) resumedAt = Math.max(resumedAt, now);
      else if (!dead) {
        dead = true;
        log.error(
            "Heartbeat has not ticked for {} s after a stall was seen — deadlines count as stored",
            stale / 1000);
      }
    }
    return Math.min(resumedAt, now);
  }

  private boolean outageInForce(long nanos) {
    if (outageSince == null) return false;
    long raised = (nanos - outageSince) / 1_000_000L;
    if (raised < OUTAGE_MAX_MS) return true;
    if (!outageLapsed) {
      outageLapsed = true;
      log.warn(
          "Database outage was never cleared for {} s — deadlines count as stored", raised / 1000);
    }
    return false;
  }

  private boolean readingInForce(long nanos) {
    if (readingSince == null) return false;
    long pending = (nanos - readingSince) / 1_000_000L;
    if (pending <= STALL_MS) return false;
    if (pending < OUTAGE_MAX_MS) return true;
    if (!readingLapsed) {
      readingLapsed = true;
      log.warn(
          "Room list read has been pending for {} s — deadlines count as stored", pending / 1000);
    }
    return false;
  }

  /**
   * Срок, как он действует в миг {@code now}: записанный, но не раньше, чем через окно
   * восстановления после возобновления ядра.
   */
  public long deadline(long stored, long now) {
    long resumed = resumedAt(now);
    return resumed == Long.MIN_VALUE ? stored : Math.max(stored, resumed + windowMs);
  }

  /** С какого мига считать пустоту комнаты: с записанного, но не раньше возобновления ядра. */
  public long since(long stored, long now) {
    return Math.max(stored, resumedAt(now));
  }

  /** Сколько прошло с последней записи пульса, мс: большее из двух часов. */
  private long gap(long wallNow, long nanosNow) {
    return Math.max((nanosNow - last.nanos) / 1_000_000L, wallNow - last.wall);
  }
}
