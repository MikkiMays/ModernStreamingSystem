package dev.mikki.stream.media;

import dev.mikki.stream.nodes.LossReports;
import dev.mikki.stream.nodes.MediaNode;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Heartbeat;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Tags;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * Опрос медиаузлов и решение «узел мёртв» по двум независимым признакам (R195; R200 §5, Р-105).
 *
 * <p>Раз в {@link #PERIOD_MS} ядро спрашивает у каждого узла {@code ListRooms} по магистрали (все
 * узлы — параллельно, таймаут вызова 1 с). Ответ — узел жив и держит столько комнат и людей (это
 * знает {@link MediaNodes}: не ставить встречи на полный узел, считать ступень нагрузки).
 *
 * <p>Промахи опроса сами по себе — ещё не смерть: хост узла замирает на 2–4 с (steal), магистраль
 * через фильтр A рвётся, а люди при этом на связи — переезд им только навредил бы. Жалоба одного
 * человека — тоже не смерть: у него мог лечь домашний Wi-Fi, а подсказку {@code media.stall} может
 * прислать кто угодно (§5.5: «не переезжаем по одному жалобщику»). Поэтому решают жалобы не меньше
 * чем {@link #COMPLAINERS} разных участников, и узел признаётся мёртвым, когда выполнено одно из
 * правил:
 *
 * <ul>
 *   <li><b>A</b> — ≥ {@link #MISSES_WITH_PEOPLE} промахов подряд и {@link
 *       #DEAD_WITH_PEOPLE_AFTER_MS} молчания <b>и</b> в эти же промахи (не раньше чем за {@link
 *       #STREAK_SLACK_MS} до первого) пожаловались ядру ({@code media.stall}/{@code media.lost},
 *       {@link LossReports}) хотя бы двое и не меньше половины людей узла. Проверяется и по опросу,
 *       и сразу по каждой жалобе: ≈ 7–10 с от остановки SFU.
 *   <li><b>B</b> — ≥ {@link #MISSES_WITHOUT_PEOPLE} промахов подряд и {@link #DEAD_EMPTY_AFTER_MS}
 *       молчания, а судить некому: людей на узле нет (ломать нечего) или человек на узле один и
 *       тоже пожаловался — двоих жалобщиков тут не набрать, а переезд никого, кроме него самого, не
 *       задевает.
 *   <li><b>C</b> — опрос отвечает, но на узле ≥ {@link #PEOPLE_FOR_C} человек, и хотя бы двое и не
 *       меньше половины из них в {@code RECOVERING} (SDK переподключается) дольше {@link
 *       LossReports#STUCK_MS}: путь к узлу мёртв для людей, а не для магистрали (UDP/443 к узлу
 *       режут у провайдера). Подсказка {@code media.stall} без переподключения здесь не считается;
 *       медленный порог — против массового «мигания» VPN.
 * </ul>
 *
 * <p>ПОРОГИ — ПО ЧИСЛУ ПРОМАХОВ И ПО ВРЕМЕНИ ВМЕСТЕ (05.12.2026). Раньше решало только число
 * промахов. Ядро хост замораживал, и после простоя опрос с {@code fixedRate} догонял пропущенные
 * такты подряд, а вызовы, начатые до простоя, отказывали разом: четыре промаха за доли секунды —
 * 727 объявлений «мёртв» здоровых узлов за три недели. Теперь каждое правило ждёт ещё и молчания
 * {@code now - since} не короче своего порога, опрос идёт с {@code fixedDelay}, а полоса промахов,
 * начатая до последнего возобновления ядра ({@link Heartbeat#stampedResumeAt}), начинается заново:
 * она говорит о простое ядра, а не об узле. Правило C промахов не считает и не изменилось.
 *
 * <p>Промахи без жалоб ({@code ≥ MISSES_WITH_PEOPLE} и {@link #UNREACHABLE_AFTER_MS} молчания) —
 * узел {@code unreachable}: новые встречи на него не ставятся, идущие не трогаются, метрика {@code
 * cord.node.reachable} 0 и алерт {@code NodeUnreachable}. Ответил — снова в строю. Мёртвый узел:
 * {@code cord.node.up} 0, его встречи {@link MediaService#evacuate переезжают} сразу и на каждом
 * проходе, пока он мёртв; ожил — снова принимает встречи, переехавшие комнаты назад не
 * возвращаются.
 *
 * <p>Ёмкость (R200 §3.4, Р-135): тем же проходом читается node-exporter узла ({@link
 * MediaGateway#metrics}, {@link NodeExporter}) — ЦП со steal и отдача канала по разности двух
 * снимков, занятая память и корневой диск хоста; раз в {@link #SFU_PERIOD_MS} — память процесса SFU
 * из его метрик ({@link MediaGateway#sfuMetrics}). Всё сглаживается (EWMA) и вместе с комнатами и
 * людьми уходит в {@link MediaNodes#load}: там узел становится горячим и получает ступень 1–4.
 * Молчание node-exporter или SFU-метрик — не отказ узла.
 *
 * <p>Метрики: {@code cord.node.up{node}}, {@code cord.node.reachable{node}}, {@code
 * cord.node.rooms{node}}, {@code cord.node.participants{node}}, {@code cord.node.level{node}} (в
 * {@link MediaNodes}); алерты {@code NodeDown}, {@code NodeUnreachable}, {@code NodeSaturated} —
 * {@code infra/monitoring/rules/cord.yml}.
 */
@Component
@ConditionalOnProperty(
    name = "stream.scheduling-enabled",
    havingValue = "true",
    matchIfMissing = true)
public class NodeHealth {
  private static final Logger log = LoggerFactory.getLogger(NodeHealth.class);
  static final long PERIOD_MS = 2000;

  /** Правило A: столько промахов подряд вместе с жалобами половины людей — узел мёртв. */
  static final int MISSES_WITH_PEOPLE = 2;

  /** Правило B: столько промахов подряд без людей на узле — узел мёртв. */
  static final int MISSES_WITHOUT_PEOPLE = 4;

  /**
   * «Недоступен» — не раньше чем через столько молчания от первого промаха (05.12.2026). Это только
   * «новые встречи — мимо»: решать надо быстро, и при настоящем шаге опроса молчащего узла (≈ 3 с:
   * таймаут 1 с и пауза 2 с) узел недоступен уже на втором промахе. Защищает от двух промахов,
   * догнавших друг друга за доли секунды, а не от коротких пауз — те стоят только новых встреч.
   */
  public static final long UNREACHABLE_AFTER_MS = 2_500;

  /**
   * Правило A — не раньше чем через столько молчания от первого промаха: кворум жалоб на полосу,
   * которой секунда, — это простой ядра или хоста, а не мёртвый узел (05.12.2026).
   */
  public static final long DEAD_WITH_PEOPLE_AFTER_MS = 6_000;

  /**
   * Правило B (и его вариант с одним человеком) — не раньше чем через столько молчания: судить
   * некому, и время — единственная защита от промахов, догнавших друг друга (05.12.2026).
   */
  public static final long DEAD_EMPTY_AFTER_MS = 20_000;

  /** Узел молчит, люди есть, жалоб нет: снимки комнат перечитываются не чаще этого (правило B). */
  static final long RECHECK_MS = 10_000;

  /**
   * Правило A считает жалобы этой полосы промахов: пришедшие не раньше чем за столько до первого
   * промаха. Старые отметки (человек давно переподключается, возврат потерялся) с паузой магистрали
   * на 3–4 с — это «недоступен», а не мёртвый узел (§5.2).
   *
   * <p>«Первый промах» здесь — начало эпизода молчания ({@code State.episodeSince}), а не полосы,
   * которую перезапускает возобновление ядра (05.12.2026): жалобу клиент шлёт раз на эпизод ({@code
   * media.stall} ≈ 5 с, {@code media.lost} ≈ 9 с), и окно от перезапущенной полосы отбросило бы
   * жалобы, пришедшие до простоя ядра, — правило A не сработало бы уже никогда.
   */
  static final long STREAK_SLACK_MS = 5000;

  /**
   * Сглаживание долей между опросами — как у {@code LoadMeter}: одиночный всплеск ЦП до 100 % даёт
   * треть, до порога доходит только нагрузка дольше 4–6 с.
   */
  static final double EWMA = 0.35;

  /** Память SFU меняется медленно, а его {@code /metrics} — ≈ 90 КБ: читать раз в 10 с. */
  public static final long SFU_PERIOD_MS = 10_000;

  /**
   * Правила A и C: столько разных участников должны пожаловаться — один жалобщик ничего не решает.
   */
  static final int COMPLAINERS = 2;

  /**
   * Правило C: столько людей должно быть на узле (в звонке вдвоём один выпавший — уже половина).
   */
  static final int PEOPLE_FOR_C = 3;

  /** Жалоб достаточно для решения: хотя бы двое разных и не меньше половины людей узла. */
  static boolean quorum(int complainers, int people) {
    return complainers >= COMPLAINERS && complainers * 2 >= people;
  }

  private final MediaNodes nodes;
  private final MediaGateway gateway;
  private final MediaService media;
  private final LossReports losses;
  private final MeterRegistry registry;
  private final Clock clock;
  private final Heartbeat heartbeat;
  private final Map<String, State> states = new ConcurrentHashMap<>();

  /** Опрос узлов и оценка по жалобам — вне потока запроса и вне планировщика. */
  private final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();

  /** Эпизода молчания нет. */
  private static final long NONE = Long.MIN_VALUE;

  static final class State {
    final AtomicInteger up = new AtomicInteger(1);
    final AtomicInteger reachable = new AtomicInteger(1);
    final AtomicInteger rooms = new AtomicInteger();
    final AtomicInteger participants = new AtomicInteger();
    volatile int failures;

    /** Первый промах полосы: от него — число промахов и пороги по времени. */
    volatile long since;

    /**
     * Первый промах эпизода молчания: от него — окно жалоб правила A. Снимается только ответом
     * узла; возобновление ядра его не трогает (05.12.2026). {@code NONE} — узел отвечает.
     */
    volatile long episodeSince = NONE;

    volatile long peopleAt;
    NodeExporter.Sample sample;
    double cpu = Double.NaN;
    double steal = Double.NaN;
    double mbps = Double.NaN;
    double memory = Double.NaN;
    double disk = Double.NaN;
    double sfuMb = Double.NaN;
    long sfuAt = Long.MIN_VALUE / 2;
    long sfuAskedAt = Long.MIN_VALUE / 2;

    MediaNodes.Sample of(MediaGateway.NodeStats stats) {
      return new MediaNodes.Sample(
          stats.rooms(), stats.participants(), cpu, steal, mbps, memory, disk, sfuMb);
    }
  }

  public NodeHealth(
      MediaNodes nodes,
      MediaGateway gateway,
      MediaService media,
      LossReports losses,
      MeterRegistry registry,
      Clock clock,
      Heartbeat heartbeat) {
    this.nodes = nodes;
    this.gateway = gateway;
    this.media = media;
    this.losses = losses;
    this.registry = registry;
    this.clock = clock;
    this.heartbeat = heartbeat;
    // Жалоба пришла — оценить узел сейчас, не дожидаясь опроса: это и даёт ≈ 7–10 с вместо 15.
    losses.subscribe(id -> executor.execute(() -> onReport(id)));
  }

  @PreDestroy
  void shutdown() {
    executor.shutdownNow();
  }

  /**
   * Опрос всех узлов. {@code fixedDelay}, а не {@code fixedRate} (05.12.2026): после простоя ядра
   * {@code fixedRate} прогонял пропущенные такты подряд, и промахи набегали без паузы между ними.
   * Пока узел молчит, такт длится таймаут вызова (1 с) — промахи идут раз в ≈ 3 с.
   */
  @Scheduled(fixedDelay = PERIOD_MS)
  public void tick() {
    var all = nodes.all();
    var polls = new ArrayList<CompletableFuture<Void>>(all.size());
    for (var node : all)
      polls.add(
          CompletableFuture.runAsync(
              () -> {
                MediaGateway.NodeStats stats;
                try {
                  stats = gateway.rooms(node);
                } catch (RuntimeException e) {
                  stats = null;
                }
                var now = clock.millis();
                if (stats != null) {
                  measure(node, gateway.metrics(node), now);
                  if (sfuDue(node, now)) sfu(node, gateway.sfuMetrics(node), now);
                }
                observe(node, stats, now);
              },
              executor));
    for (var poll : polls)
      try {
        poll.join();
      } catch (RuntimeException e) {
        log.warn("Polling a media node failed", e);
      }
    sweep();
  }

  /**
   * Переселить всё, что ещё стоит на мёртвых узлах, — на каждом проходе, пока узел мёртв: комнаты,
   * созданные с опозданием, не дошедшие в прошлый раз из-за ошибки, и те, кому не хватало живого
   * узла, пока он не вернулся. {@code evacuate} идемпотентен и дёшев (проход по открытым комнатам).
   */
  public void sweep() {
    for (var node : nodes.all()) if (nodes.isDown(node.id())) evacuate(node.id());
  }

  private void evacuate(String id) {
    try {
      media.evacuate(id);
    } catch (RuntimeException e) {
      log.warn("Evacuating rooms from {} failed; next tick retries", id, e);
    }
  }

  /**
   * Один ответ узла: комнаты и люди, {@code null} — не ответил.
   *
   * <p>ОДИН ЗАМОК НА УЗЕЛ. Опрос идёт в потоке планировщика, оценка по жалобе — в своём ({@link
   * #onReport}), и оба меняют одно и то же: «жив», «мёртв», {@code nodes.down}. Без замка ответ
   * узла вклинивался между «мёртв» и {@code nodes.down(id, true)}: ответ возвращал узел, а смерть
   * дописывала «вне выбора» уже после — {@code cord.node.up} 1, алерта {@code NodeDown} нет, а
   * новых встреч на узел нет до перезапуска ядра, и {@link #sweep} читает комнаты каждые 2 с. Под
   * замком переходы идут по одному, а ответ ещё и сверяет {@link MediaNodes#isDown}: что бы ни
   * разошлось, ответивший узел снова в выборе.
   */
  public void observe(MediaNode node, MediaGateway.NodeStats stats, long now) {
    var state = states.computeIfAbsent(node.id(), this::track);
    synchronized (state) {
      if (stats != null) answered(node, state, stats, now);
      else missed(node, state, now);
    }
  }

  private void answered(MediaNode node, State state, MediaGateway.NodeStats stats, long now) {
    state.rooms.set(stats.rooms());
    state.participants.set(stats.participants());
    nodes.load(node.id(), state.of(stats));
    if (state.up.get() == 0) {
      log.info("Media node {} is back after {} s", node.id(), (now - state.since) / 1000);
      nodes.down(node.id(), false);
    } else if (nodes.isDown(node.id())) {
      log.warn("Media node {} answers but was still out of the choice — back in", node.id());
      nodes.down(node.id(), false);
    } else if (state.reachable.get() == 0)
      log.info("Media node {} answers again after {} s", node.id(), (now - state.since) / 1000);
    state.failures = 0;
    state.episodeSince = NONE;
    state.up.set(1);
    if (state.reachable.compareAndSet(0, 1)) nodes.unreachable(node.id(), false);
    // Правило C: магистраль отвечает, а люди узла давно без медиа. Снимки комнат (все комнаты базы)
    // читаются только когда на узле хотя бы двое в беде дольше порога — без этого правилу нечего
    // решать. Чей-то Wi-Fi мигает постоянно, и раньше одна такая отметка заставляла опрос читать
    // базу каждые 2 с, пока не забудется.
    if (losses.stuck(node.id(), null, LossReports.STUCK_MS, now) < COMPLAINERS) return;
    var people = media.onNode(node.id());
    if (people.size() < PEOPLE_FOR_C) return;
    var stuck = losses.stuck(node.id(), people.recovering(), LossReports.STUCK_MS, now);
    if (quorum(stuck, people.size()))
      die(
          node,
          state,
          now,
          "%d of %d people have been reconnecting for %d s while the node answers"
              .formatted(stuck, people.size(), LossReports.STUCK_MS / 1000));
  }

  private void missed(MediaNode node, State state, long now) {
    // Вызов, начатый до простоя ядра, отказывает сразу после него — этот промах тоже не в счёт.
    if (outlived(node, state, now)) return;
    if (state.failures == 0) state.since = now;
    if (state.episodeSince == NONE) state.episodeSince = now;
    state.failures++;
    if (state.failures >= MISSES_WITH_PEOPLE
        && now - state.since >= UNREACHABLE_AFTER_MS
        && state.reachable.compareAndSet(1, 0)) {
      log.warn(
          "Media node {} did not answer {} times in a row for {} s — no new rooms go there until"
              + " it does",
          node.id(),
          state.failures,
          (now - state.since) / 1000);
      nodes.unreachable(node.id(), true);
    }
    assess(node, state, now);
  }

  /**
   * Под замком узла: полоса промахов началась до последнего возобновления ядра ({@link Heartbeat})
   * — она говорит о простое ядра, а не об узле, и начинается заново; следующий промах — первый в
   * новой полосе (05.12.2026). Пульс спрашивается на каждом промахе, а не только при идущей полосе:
   * первый вопрос после запуска ядра и есть его начало, и задать его должен первый промах, а не
   * второй. Мёртвый узел остаётся мёртвым, пока не ответит; «недоступен» тоже снимает только ответ.
   *
   * <p>Заново начинаются только число промахов и отсчёт порогов по времени. Начало эпизода ({@code
   * episodeSince}) остаётся: жалобы людей, пришедшие до простоя ядра, говорят об узле, а не о ядре,
   * и повторно клиент их не пришлёт ({@link #STREAK_SLACK_MS}).
   *
   * @return полоса начата заново
   */
  private boolean outlived(MediaNode node, State state, long now) {
    // Только отмеченное возобновление: недоступность базы полосу не начинает (06.12.2026).
    long resumed = heartbeat.stampedResumeAt(now);
    if (state.failures == 0 || state.up.get() == 0 || resumed <= state.since) return false;
    log.info(
        "Media node {}: {} misses since {} s before the core resumed say nothing about the node"
            + " — the streak starts over",
        node.id(),
        state.failures,
        (resumed - state.since) / 1000);
    state.failures = 0;
    return true;
  }

  /** Новая жалоба на узел: правило A может сработать до следующего опроса. */
  void onReport(String id) {
    for (var node : nodes.all()) if (node.id().equals(id)) reassess(node, clock.millis());
  }

  /** Оценить узел по текущим промахам и жалобам (тесты зовут напрямую со своим временем). */
  public void reassess(MediaNode node, long now) {
    var state = states.get(node.id());
    if (state == null) return;
    synchronized (state) {
      if (state.up.get() == 0 || state.failures == 0) return;
      if (outlived(node, state, now)) return;
      assess(node, state, now);
    }
  }

  /** Под замком узла ({@link #observe}, {@link #reassess}). */
  private void assess(MediaNode node, State state, long now) {
    if (state.up.get() == 0) return;
    int failures = state.failures;
    long silent = now - state.since;
    // Раньше DEAD_WITH_PEOPLE_AFTER_MS ни одно правило сработать не может — и базу читать незачем.
    if (failures < MISSES_WITH_PEOPLE || silent < DEAD_WITH_PEOPLE_AFTER_MS) return;
    // Снимки комнат — только когда они могут что-то решить: есть жалобы этой полосы промахов
    // (правило A), промахов стало ровно столько, сколько нужно правилу B, молчание впервые дошло
    // до порога правила B (последнее чтение было раньше него), или узел давно молчит и люди могли
    // разойтись (раз в RECHECK_MS). Длинный обрыв магистрали без жалоб не читает базу каждые 2 с.
    // Окно жалоб — от начала эпизода молчания, а не от перезапущенной полосы (STREAK_SLACK_MS).
    long from = state.episodeSince - STREAK_SLACK_MS;
    long emptyAt = state.since + DEAD_EMPTY_AFTER_MS;
    boolean reports = losses.since(node.id(), null, from, now) > 0;
    boolean timeMet = now >= emptyAt && state.peopleAt < emptyAt;
    boolean recheck = failures > MISSES_WITHOUT_PEOPLE && now - state.peopleAt >= RECHECK_MS;
    if (!reports && failures != MISSES_WITHOUT_PEOPLE && !timeMet && !recheck) return;
    var people = media.onNode(node.id());
    state.peopleAt = now;
    boolean ruleB = failures >= MISSES_WITHOUT_PEOPLE && silent >= DEAD_EMPTY_AFTER_MS;
    if (people.isEmpty()) {
      if (ruleB)
        die(
            node,
            state,
            now,
            "%d misses in a row for %d s, nobody connected".formatted(failures, silent / 1000));
      return;
    }
    var lost = losses.since(node.id(), people.all(), from, now);
    if (quorum(lost, people.size()))
      die(
          node,
          state,
          now,
          "%d misses in a row and %d of %d people lost media"
              .formatted(failures, lost, people.size()));
    else if (people.size() == 1 && lost == 1 && ruleB)
      die(
          node,
          state,
          now,
          "%d misses in a row and the only person on the node lost media".formatted(failures));
  }

  /**
   * Под замком узла: решение, {@code nodes.down} и эвакуация — одним куском, ответ узла ждёт их
   * конца и уже потом возвращает узел.
   */
  private void die(MediaNode node, State state, long now, String why) {
    if (!state.up.compareAndSet(1, 0)) return;
    log.warn(
        "Media node {} is dead ({} s since the first miss): {} — moving its rooms",
        node.id(),
        state.failures == 0 ? 0 : (now - state.since) / 1000,
        why);
    nodes.down(node.id(), true);
    evacuate(node.id());
    losses.clear(node.id());
  }

  /**
   * Снимок node-exporter узла ({@code null} — не ответил): доли считаются по разности с прошлым
   * снимком и сглаживаются; без двух снимков долей нет ({@code NaN}).
   */
  public void measure(MediaNode node, String metrics, long now) {
    var state = states.computeIfAbsent(node.id(), this::track);
    var sample = metrics == null ? null : NodeExporter.parse(metrics, now);
    if (sample == null) {
      // Молчание дольше трёх опросов — старые доли ничего не значат, считаем без них.
      if (state.sample != null && now - state.sample.at() > 3 * PERIOD_MS) {
        state.sample = null;
        state.cpu = state.steal = state.mbps = state.memory = state.disk = Double.NaN;
      }
      return;
    }
    if (!Double.isNaN(sample.memory())) state.memory = smooth(state.memory, sample.memory());
    if (!Double.isNaN(sample.disk())) state.disk = sample.disk();
    var shares = sample.since(state.sample);
    state.sample = sample;
    if (shares == null) return;
    state.cpu = smooth(state.cpu, shares.cpu());
    state.steal = smooth(state.steal, shares.steal());
    if (!Double.isNaN(shares.mbps())) state.mbps = smooth(state.mbps, shares.mbps());
  }

  /** Пора ли читать метрики SFU узла: у узла есть их адрес и прошло {@link #SFU_PERIOD_MS}. */
  public boolean sfuDue(MediaNode node, long now) {
    if (node.sfuMetricsUrl() == null) return false;
    var state = states.computeIfAbsent(node.id(), this::track);
    if (now - state.sfuAskedAt < SFU_PERIOD_MS) return false;
    state.sfuAskedAt = now;
    return true;
  }

  /**
   * Метрики SFU узла ({@code null} — не ответил): память процесса, сглаженная; молчание дольше трёх
   * чтений — оценка по людям ({@link MediaNodes}).
   */
  public void sfu(MediaNode node, String metrics, long now) {
    var state = states.computeIfAbsent(node.id(), this::track);
    var mb = NodeExporter.residentMb(metrics);
    if (Double.isNaN(mb)) {
      if (now - state.sfuAt > 3 * SFU_PERIOD_MS) state.sfuMb = Double.NaN;
      return;
    }
    state.sfuMb = smooth(state.sfuMb, mb);
    state.sfuAt = now;
  }

  private static double smooth(double previous, double value) {
    return Double.isNaN(previous) ? value : previous + EWMA * (value - previous);
  }

  private State track(String id) {
    var state = new State();
    Gauge.builder("cord.node.up", state.up, AtomicInteger::get)
        .description("Медиаузел жив (1) или признан мёртвым (0): его встречи переехали")
        .tags(Tags.of("node", id))
        .register(registry);
    Gauge.builder("cord.node.reachable", state.reachable, AtomicInteger::get)
        .description("Медиаузел отвечает на ListRooms по магистрали (1) или молчит (0)")
        .tags(Tags.of("node", id))
        .register(registry);
    Gauge.builder("cord.node.rooms", state.rooms, AtomicInteger::get)
        .description("Сколько комнат держит SFU узла")
        .tags(Tags.of("node", id))
        .register(registry);
    Gauge.builder("cord.node.participants", state.participants, AtomicInteger::get)
        .description("Сколько людей на связи в комнатах SFU узла")
        .tags(Tags.of("node", id))
        .register(registry);
    return state;
  }
}
