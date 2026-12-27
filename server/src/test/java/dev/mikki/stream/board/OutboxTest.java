package dev.mikki.stream.board;

import static dev.mikki.stream.board.Outbox.LANE_TURN;
import static dev.mikki.stream.board.Outbox.PART;
import static dev.mikki.stream.board.Outbox.RELIABLE_RUN;
import static dev.mikki.stream.board.Outbox.Relayed.*;
import static java.time.Duration.ofSeconds;
import static org.assertj.core.api.Assertions.*;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * Очередь одного сокета: что она обещает доске и встрече. Сеть подставная — отправка стоит на
 * защёлке, пока тест её не отпустит.
 */
@Timeout(10)
class OutboxTest {
  final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();
  final CountDownLatch entered = new CountDownLatch(1);
  final CountDownLatch gate = new CountDownLatch(1);
  final List<String> sent = new CopyOnWriteArrayList<>();
  final AtomicInteger closes = new AtomicInteger();

  /** Важно только последнее — как место курсора или кадр превью. */
  record Latest(String key, String text) implements Outbox.Mergeable<Latest> {
    @Override
    public String render() {
      return text;
    }

    @Override
    public Latest merge(Latest next) {
      return next;
    }
  }

  /** Сеть, которая стоит, пока закрыта защёлка {@code gate}. */
  final Outbox.Sink network =
      new Outbox.Sink() {
        @Override
        public void send(String part, boolean last) throws Exception {
          entered.countDown();
          gate.await();
          sent.add(part);
        }

        @Override
        public void close() {
          closes.incrementAndGet();
        }
      };

  Outbox<Latest> outbox(long limit) {
    return new Outbox<>(network, executor, limit);
  }

  @AfterEach
  void release() {
    gate.countDown();
    executor.shutdownNow();
  }

  static void until(BooleanSupplier done) {
    long until = System.currentTimeMillis() + 5000;
    while (!done.getAsBoolean()) {
      if (System.currentTimeMillis() > until) throw new AssertionError("Не дождались");
      Thread.onSpinWait();
    }
  }

  void sending() throws InterruptedException {
    assertThat(entered.await(5, TimeUnit.SECONDS)).as("отправка началась").isTrue();
  }

  @Test
  void finishSendsQueuedThenCloses() throws Exception {
    var outbox = outbox(1000);
    assertThat(outbox.reliable("a")).isTrue();
    sending();
    assertThat(outbox.reliable("b")).isTrue();
    outbox.ephemeral(new Latest("k", "мимолётное"));
    outbox.finish();
    assertThat(outbox.reliable("c")).as("после finish очередь не принимает").isFalse();
    outbox.ephemeral(new Latest("k", "после"));
    assertThat(closes).as("сначала дослать, потом закрыть").hasValue(0);
    gate.countDown();
    until(() -> closes.get() > 0);
    until(outbox::idle);
    assertThat(sent).containsExactly("a", "b");
    assertThat(closes).hasValue(1);
    assertThat(outbox.closed()).isTrue();
  }

  @Test
  void finishOnEmptyClosesAtOnce() {
    var outbox = outbox(1000);
    outbox.finish();
    until(() -> closes.get() > 0);
    assertThat(outbox.closed()).isTrue();
    outbox.finish();
    outbox.close();
    assertThat(closes).hasValue(1);
    assertThat(sent).isEmpty();
  }

  @Test
  void closeAfterFinishIsImmediate() throws Exception {
    var outbox = outbox(1000);
    outbox.reliable("a");
    sending();
    outbox.reliable("b");
    outbox.finish();
    outbox.close();
    assertThat(closes).as("закрытие не ждёт стоящей отправки").hasValue(1);
    assertThat(outbox.overflowed()).as("закрыта, но не переполнена").isFalse();
    assertThat(outbox.pending()).isZero();
    assertThat(outbox.closed()).isTrue();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).as("ждавшее стёрто").containsExactly("a");
    assertThat(closes).hasValue(1);
  }

  @Test
  void idleTracksDrain() throws Exception {
    var outbox = outbox(1000);
    assertThat(outbox.idle()).isTrue();
    outbox.reliable("a");
    assertThat(outbox.idle()).as("в очереди").isFalse();
    sending();
    assertThat(outbox.pending()).isZero();
    assertThat(outbox.idle()).as("в отправке").isFalse();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("a");
  }

  /** Кто кладёт в очередь, сети не ждёт — ни при стоящей отправке, ни закрывая сокет. */
  @Test
  void enqueueingNeverWaitsForTheNetwork() throws Exception {
    var outbox = outbox(1000);
    outbox.reliable("a");
    sending();
    assertTimeoutPreemptively(
        ofSeconds(1),
        () -> {
          for (int i = 0; i < 100; i++) assertThat(outbox.reliable("b")).isTrue();
          for (int i = 0; i < 1000; i++) outbox.ephemeral(new Latest("k" + i, "x"));
          outbox.finish();
          assertThat(outbox.reliable("c")).isFalse();
          outbox.ephemeral(new Latest("k", "x"));
          outbox.close();
        });
    assertThat(sent).isEmpty();
  }

  @Test
  void reliableKeepsItsOrder() {
    var outbox = outbox(100_000);
    gate.countDown();
    var expected = java.util.stream.IntStream.range(0, 500).mapToObj(Integer::toString).toList();
    for (var one : expected) assertThat(outbox.reliable(one)).isTrue();
    until(outbox::idle);
    assertThat(sent).isEqualTo(expected);
  }

  /** Переполнение закрывает сокет сразу и сразу же освобождает память, не дожидаясь сети. */
  @Test
  void overflowClosesAndFreesTheQueue() throws Exception {
    var outbox = outbox(10);
    assertThat(outbox.reliable("a")).isTrue();
    sending();
    assertThat(outbox.reliable("x".repeat(50))).as("первое в пустой очереди").isTrue();
    assertThat(outbox.pending()).isEqualTo(50);
    assertThat(closes).hasValue(0);
    assertThat(outbox.overflowed()).isFalse();
    assertThat(outbox.reliable("y")).isFalse();
    assertThat(outbox.overflowed()).isTrue();
    assertThat(closes).hasValue(1);
    assertThat(outbox.closed()).isTrue();
    assertThat(outbox.pending()).isZero();
    assertThat(outbox.reliable("z")).isFalse();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("a");
    assertThat(closes).hasValue(1);
  }

  @Test
  void ephemeralIsMergedAndGoesAfterReliable() throws Exception {
    var outbox = outbox(1000);
    outbox.reliable("a");
    sending();
    for (int i = 0; i < 10; i++) outbox.ephemeral(new Latest("cursor", "место " + i));
    outbox.ephemeral(new Latest("other", "другой"));
    outbox.reliable("b");
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("a", "b", "место 9", "другой");
  }

  /**
   * Отправку оборвал сам контейнер: закрывая сокет, очередь ещё помнит, сколько она стояла, — иначе
   * «сеть встала» не отличить от «соединение оборвалось».
   */
  @Test
  void brokenSendIsStillStuckWhenItCloses() {
    var stuck = new java.util.concurrent.atomic.AtomicBoolean();
    var own = new java.util.concurrent.atomic.AtomicReference<Outbox<Latest>>();
    own.set(
        new Outbox<>(
            new Outbox.Sink() {
              @Override
              public void send(String part, boolean last) throws Exception {
                throw new java.net.SocketTimeoutException();
              }

              @Override
              public void close() {
                stuck.set(own.get().stuck(System.currentTimeMillis() + 1500, 1000));
                closes.incrementAndGet();
              }
            },
            executor,
            1000));
    own.get().reliable("a");
    until(() -> closes.get() > 0);
    assertThat(stuck).isTrue();
    until(own.get()::idle);
    assertThat(own.get().stuck(System.currentTimeMillis() + 60_000, 1000)).isFalse();
  }

  @Test
  void stuckIsAboutTheSendInProgress() throws Exception {
    var outbox = outbox(1000);
    assertThat(outbox.stuck(System.currentTimeMillis() + 60_000, 1000)).isFalse();
    outbox.reliable("a");
    sending();
    assertThat(outbox.stuck(System.currentTimeMillis(), 1000)).isFalse();
    assertThat(outbox.stuck(System.currentTimeMillis() + 1500, 1000)).isTrue();
    gate.countDown();
    until(outbox::idle);
    assertThat(outbox.stuck(System.currentTimeMillis() + 60_000, 1000)).isFalse();
  }

  /** Очередь с полосой пересылаемого, которой сеть уже держит первое сообщение. */
  Outbox<Latest> busy(long limit, long relaySender, long relayTotal) throws Exception {
    var outbox = new Outbox<Latest>(network, executor, limit, relaySender, relayTotal);
    assertThat(outbox.reliable("в сети")).isTrue();
    sending();
    return outbox;
  }

  @Test
  void relayKeepsTheSendersOrder() throws Exception {
    var outbox = busy(1000, 100, 1000);
    assertThat(outbox.relay("A", "A1", false)).isEqualTo(QUEUED);
    assertThat(outbox.relay("A", "A2", false)).isEqualTo(QUEUED);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "A1", "A2");
  }

  /** Порядок у полосы свой ({@link RelayLaneTest}): очередь берёт у неё по одному. */
  @Test
  void relayTakesTurnsBetweenSenders() throws Exception {
    var outbox = busy(1000, 1_000_000, 1_000_000);
    for (var name : List.of("A1", "A2", "A3", "B1", "B2"))
      assertThat(
              outbox.relay(
                  name.substring(0, 1), RelayLaneTest.text(name, RelayLane.QUANTUM), false))
          .isEqualTo(QUEUED);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent)
        .extracting(text -> text.replace("·", ""))
        .containsExactly("в сети", "A1", "B1", "A2", "B2", "A3");
  }

  @Test
  void reliableGoesBeforeRelay() throws Exception {
    var outbox = busy(1000, 100, 1000);
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    assertThat(outbox.reliable("надёжное")).isTrue();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "надёжное", "пересылаемое");
  }

  @Test
  void relayGoesBeforeEphemeral() throws Exception {
    var outbox = busy(1000, 100, 1000);
    outbox.ephemeral(new Latest("k", "мимолётное"));
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "пересылаемое", "мимолётное");
  }

  /** Лишнее теряет тот, кто шлёт лишнее: сокет открыт, а у другого отправителя своё место. */
  @Test
  void aSenderOverItsLimitIsDropped() throws Exception {
    var outbox = busy(1000, 10, 1000);
    assertThat(outbox.relay("A", "a".repeat(10), false)).as("ровно предел").isEqualTo(QUEUED);
    assertThat(outbox.relay("A", "лишнее", false)).isEqualTo(DROPPED);
    assertThat(outbox.relay("B", "другой", false)).isEqualTo(QUEUED);
    assertThat(outbox.relayPending()).as("лишнее не лежит").isEqualTo(16);
    assertThat(closes).hasValue(0);
    assertThat(outbox.closed()).isFalse();
    assertThat(outbox.overflowed()).isFalse();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "a".repeat(10), "другой");
    assertThat(outbox.relay("A", "снова", false)).as("место освободилось").isEqualTo(QUEUED);
  }

  /** Сеть по шагам: держит сообщение, пока тест его не отпустит. Длинное собирает из частей. */
  static final class Steps implements Outbox.Sink {
    private final StringBuilder message = new StringBuilder();
    private final LinkedBlockingQueue<String> entering = new LinkedBlockingQueue<>();
    private final Semaphore steps = new Semaphore(0);
    final AtomicInteger closes = new AtomicInteger();

    @Override
    public void send(String part, boolean last) throws Exception {
      message.append(part);
      if (!last) return;
      entering.put(message.toString().replace("·", ""));
      message.setLength(0);
      steps.acquire();
    }

    @Override
    public void close() {
      closes.incrementAndGet();
    }

    /** Имя сообщения, вошедшего в сеть. */
    String next() throws InterruptedException {
      var text = entering.poll(5, TimeUnit.SECONDS);
      assertThat(text).as("в сеть ничего не вошло").isNotNull();
      return text;
    }

    /** Отпустить {@code count} сообщений; ответ — имена тех, что вошли следом. */
    List<String> step(int count) throws InterruptedException {
      var names = new ArrayList<String>();
      for (int i = 0; i < count; i++) {
        steps.release();
        names.add(next());
      }
      return names;
    }
  }

  /** Очередь на сети по шагам; пределы таковы, что не мешают. */
  Outbox<Latest> stepping(Steps network) {
    return new Outbox<>(network, executor, 1_000_000, 1_000_000, 1_000_000);
  }

  /** Положить по имени: {@code R…} — надёжное, {@code E…} — эфемерное, прочее — пересылаемое. */
  static void put(Outbox<Latest> outbox, String name, int length) {
    var text = RelayLaneTest.text(name, length);
    if (name.startsWith("R")) assertThat(outbox.reliable(text)).isTrue();
    else if (name.startsWith("E")) outbox.ephemeral(new Latest(name, text));
    else assertThat(outbox.relay(name.substring(0, 1), text, false)).isEqualTo(QUEUED);
  }

  /** Ушло одно — освободилось место для одного, хотя у отправителя ждёт ещё. */
  @Test
  void aSentMessageFreesItsPlace() throws Exception {
    var network = new Steps();
    var outbox = new Outbox<Latest>(network, executor, 1000, 10, 20);
    put(outbox, "A1", 2);
    assertThat(network.next()).isEqualTo("A1");
    put(outbox, "A2", 5);
    put(outbox, "A3", 5);
    assertThat(outbox.relay("A", "лишнее", false)).isEqualTo(DROPPED);
    assertThat(network.step(1)).containsExactly("A2");
    assertThat(outbox.relayPending()).isEqualTo(5);
    put(outbox, "A4", 5);
    assertThat(outbox.relay("A", "лишнее", false)).isEqualTo(DROPPED);
    assertThat(network.step(2)).containsExactly("A3", "A4");
  }

  /** Сами числа (Р-187): остальные тесты держат правило, каким бы ни был ход, этот — значения. */
  @Test
  void theNumbersOfTheLane() {
    assertThat(RELIABLE_RUN).isEqualTo(65_536);
    assertThat(LANE_TURN).isEqualTo(16_384);
    assertThat(RelayLane.QUANTUM).isEqualTo(4096);
  }

  /** Надёжное идёт вперёд, но не без конца: ушло столько — и черёд полосы. */
  @ParameterizedTest
  @CsvSource({"65535, R2 K1 R3 E1", "65536, K1 R2 R3 E1", "300000, K1 R2 R3 E1"})
  void aRunOfReliableLetsTheLaneThrough(int run, String order) throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", run);
    assertThat(network.next()).isEqualTo("R1");
    for (var name : List.of("E1", "K1", "R2", "R3")) put(outbox, name, 2);
    assertThat(network.step(4)).containsExactly(order.split(" "));
  }

  /** Считается всё ушедшее надёжное, сколькими бы сообщениями оно ни ушло. */
  @Test
  void theRunIsCountedAcrossMessages() throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 30_000);
    assertThat(network.next()).isEqualTo("R1");
    put(outbox, "K1", 2);
    put(outbox, "R2", 30_000);
    put(outbox, "R3", 5_535);
    put(outbox, "R4", 2);
    put(outbox, "R5", 2);
    assertThat(network.step(5)).containsExactly("R2", "R3", "R4", "K1", "R5");
  }

  /** Ход полосы — не меньше стольких знаков: одно длинное сообщение или несколько коротких. */
  @ParameterizedTest
  @CsvSource({
    // На сколько первое длиннее хода.
    "-3,     K1 K2 K3 R2 R3 K4",
    "-2,     K1 K2 R2 R3 K3 K4",
    "-1,     K1 K2 R2 R3 K3 K4",
    "0,      K1 R2 R3 K2 K3 K4",
    "10000, K1 R2 R3 K2 K3 K4",
  })
  void aTurnOfTheLaneIsBounded(int beyond, String order) throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 65_536);
    assertThat(network.next()).isEqualTo("R1");
    put(outbox, "K1", LANE_TURN + beyond);
    for (var name : List.of("K2", "K3", "K4", "R2", "R3")) put(outbox, name, 2);
    assertThat(network.step(6)).containsExactly(order.split(" "));
  }

  /** За ходом полосы — снова надёжное, и следующий ход — после стольких же знаков. */
  @Test
  void theNextTurnWaitsForAnotherRun() throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 65_536);
    assertThat(network.next()).isEqualTo("R1");
    put(outbox, "K1", LANE_TURN);
    put(outbox, "K2", 100);
    put(outbox, "K3", 100);
    put(outbox, "R2", 65_535);
    for (var name : List.of("R3", "R4", "R5")) put(outbox, name, 2);
    assertThat(network.step(7)).containsExactly("K1", "R2", "R3", "K2", "K3", "R4", "R5");
  }

  /**
   * Ход, который одно длинное сообщение затянуло, следующего не укорачивает: тот снова целый, и
   * доля полосы от длинных не убывает.
   */
  @ParameterizedTest
  @ValueSource(ints = {1, 10_000})
  void aTurnAfterAnOverrunOneIsWhole(int beyond) throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", RELIABLE_RUN);
    assertThat(network.next()).isEqualTo("R1");
    put(outbox, "K1", LANE_TURN + beyond);
    put(outbox, "R2", RELIABLE_RUN);
    // Без одного знака ход: целому хватает и на следующее, укороченному — уже нет.
    put(outbox, "K2", LANE_TURN - 1);
    for (var name : List.of("K3", "K4", "R3")) put(outbox, name, 2);
    assertThat(network.step(6)).containsExactly("K1", "R2", "K2", "K3", "R3", "K4");
  }

  /** Полоса опустела — ход кончен: пришедшее после ждёт следующего. */
  @Test
  void anEmptyLaneEndsItsTurn() throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 65_536);
    assertThat(network.next()).isEqualTo("R1");
    put(outbox, "K1", 100);
    for (var name : List.of("R2", "R3", "R4")) put(outbox, name, 2);
    assertThat(network.step(1)).containsExactly("K1");
    // Последнее ещё в сети — ход ещё идёт.
    put(outbox, "K2", 100);
    assertThat(network.step(2)).containsExactly("K2", "R2");
    put(outbox, "K3", 100);
    assertThat(network.step(3)).containsExactly("R3", "R4", "K3");
  }

  /** Надёжного нет — полоса просто идёт дальше, и это не ход: пришедшему надёжному она уступает. */
  @Test
  void theLaneYieldsToReliableThatArrives() throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 65_536);
    assertThat(network.next()).isEqualTo("R1");
    for (var name : List.of("K1", "K2", "K3")) put(outbox, name, 100);
    assertThat(network.step(1)).containsExactly("K1");
    put(outbox, "R2", 65_534);
    put(outbox, "R3", 2);
    put(outbox, "R4", 2);
    // Счёт начат заново с каждого пересылаемого, которое ушло, — почему бы оно ни ушло.
    assertThat(network.step(5)).containsExactly("R2", "R3", "K2", "K3", "R4");
  }

  /** Пока полоса пуста, счёт идёт: пришедшему после долгого надёжного ждать нечего. */
  @Test
  void aLongRunIsRememberedWhileTheLaneIsEmpty() throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 65_536);
    assertThat(network.next()).isEqualTo("R1");
    for (var name : List.of("R2", "R3", "R4")) put(outbox, name, 2);
    assertThat(network.step(1)).containsExactly("R2");
    put(outbox, "K1", 2);
    assertThat(network.step(3)).containsExactly("K1", "R3", "R4");
  }

  /** Прощание досылает только надёжное, каким бы длинным оно ни было. */
  @Test
  void aFarewellHasNoTurnsForTheLane() throws Exception {
    var network = new Steps();
    var outbox = stepping(network);
    put(outbox, "R1", 65_536);
    assertThat(network.next()).isEqualTo("R1");
    put(outbox, "K1", 2);
    put(outbox, "R2", 65_536);
    put(outbox, "R3", 2);
    outbox.finish();
    assertThat(network.step(2)).containsExactly("R2", "R3");
    assertThat(network.closes).hasValue(0);
    network.steps.release();
    until(() -> network.closes.get() > 0);
    until(outbox::idle);
    assertThat(network.entering).isEmpty();
  }

  /** Полоса переполнена: сколько потеряно, известно тому, кто клал, а сокет открыт. */
  @Test
  void aFullLaneLosesWithoutClosing() throws Exception {
    var outbox = busy(1000, 10, 25);
    assertThat(outbox.relay("A", "a".repeat(10), false)).isEqualTo(QUEUED);
    assertThat(outbox.relay("B", "b".repeat(10), false)).isEqualTo(QUEUED);
    assertThat(outbox.relay("C", "c".repeat(5), false)).as("ровно предел полосы").isEqualTo(QUEUED);
    assertThat(outbox.relay("D", "d", false)).isEqualTo(RelayLaneTest.displacing(1));
    assertThat(outbox.relayPending()).isEqualTo(16);
    assertThat(outbox.relaySenders()).isEqualTo(3);
    assertThat(outbox.reliable("надёжное")).isTrue();
    assertThat(closes).hasValue(0);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "надёжное", "b".repeat(10), "c".repeat(5), "d");
  }

  /** Кладут сразу многие, а сеть в это время уносит: потерянное и дошедшее сходятся до единицы. */
  @Test
  void lossesAreCountedExactlyUnderConcurrentSenders() throws Exception {
    var outbox = busy(1000, 500, 1000);
    int threads = 8, each = 5000;
    var lost = new AtomicInteger();
    var start = new CyclicBarrier(threads);
    var senders = new ArrayList<Future<?>>();
    for (int thread = 0; thread < threads; thread++) {
      var sender = "S" + thread;
      int length = 10 + 30 * thread;
      senders.add(
          executor.submit(
              () -> {
                start.await();
                for (int i = 0; i < each; i++) {
                  if (i == each / 2) gate.countDown();
                  var relayed = outbox.relay(sender, "x".repeat(length), false);
                  lost.addAndGet(relayed.displaced());
                  if (relayed.equals(DROPPED)) lost.incrementAndGet();
                }
                return null;
              }));
    }
    for (var one : senders) one.get(20, TimeUnit.SECONDS);
    until(outbox::idle);
    assertThat(lost).as("терялось").hasPositiveValue();
    assertThat(sent.size() - 1 + lost.get()).isEqualTo(threads * each);
    assertThat(outbox.relayPending()).isZero();
  }

  /** Сеть встала на пересылаемом — сокету пора закрыться так же, как на всяком другом сообщении. */
  @Test
  void aLaneMessageOnADeadWireIsStuckToo() throws Exception {
    var outbox = new Outbox<Latest>(network, executor, 1000, 100, 1000);
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    sending();
    assertThat(outbox.stuck(System.currentTimeMillis(), 1000)).isFalse();
    assertThat(outbox.stuck(System.currentTimeMillis() + 1500, 1000)).isTrue();
    gate.countDown();
    until(outbox::idle);
    assertThat(outbox.stuck(System.currentTimeMillis() + 60_000, 1000)).isFalse();
  }

  /** Порог досылки и предел очереди — о надёжном: полоса в них не входит, а они — в неё. */
  @Test
  void theLaneIsNotTheBacklog() throws Exception {
    var outbox = busy(10, 100, 100);
    assertThat(outbox.relay("A", "a".repeat(100), false)).isEqualTo(QUEUED);
    assertThat(outbox.pending()).isZero();
    assertThat(outbox.reliable("x".repeat(5))).isTrue();
    assertThat(outbox.reliable("y".repeat(5))).as("предел надёжного прежний").isTrue();
    assertThat(outbox.pending()).isEqualTo(10);
    assertThat(outbox.relayPending()).isEqualTo(100);
    assertThat(closes).hasValue(0);
  }

  /** Первое сообщение не исключение, в отличие от надёжного: длина пересылаемого ограничена. */
  @Test
  void aMessageLongerThanTheSendersLimitIsDropped() throws Exception {
    var outbox = busy(1000, 10, 1000);
    assertThat(outbox.relay("A", "a".repeat(11), false)).isEqualTo(DROPPED);
    assertThat(outbox.relaySenders()).as("следа не осталось").isZero();
    assertThat(outbox.relayPending()).isZero();
    assertThat(closes).hasValue(0);
  }

  /** Память сокета не растёт с числом тех, кто во встрече побывал. */
  @Test
  void aDrainedSenderLeavesNoTrace() throws Exception {
    var outbox = busy(1000, 100, 1000);
    for (var text : List.of("A1", "A2", "B1", "C1"))
      assertThat(outbox.relay(text.substring(0, 1), text, false)).isEqualTo(QUEUED);
    assertThat(outbox.relayPending()).isEqualTo(8);
    assertThat(outbox.relaySenders()).isEqualTo(3);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).hasSize(5);
    assertThat(outbox.relayPending()).isZero();
    assertThat(outbox.relaySenders()).isZero();
  }

  @Test
  void manySendersEachGetATurn() throws Exception {
    var outbox = busy(1000, 10, 1000);
    var expected = java.util.stream.IntStream.range(0, 64).mapToObj(i -> "от " + i).toList();
    for (var text : expected) assertThat(outbox.relay(text, text, false)).isEqualTo(QUEUED);
    assertThat(outbox.relaySenders()).isEqualTo(64);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent.subList(1, sent.size())).isEqualTo(expected);
  }

  /** Полоса стёрта, а новое пересылаемое получает «закрыто» — без исключения. */
  static void laneIsGone(Outbox<Latest> outbox) {
    assertThat(outbox.relayPending()).isZero();
    assertThat(outbox.relaySenders()).isZero();
    assertThat(outbox.relay("A", "после", false)).isEqualTo(CLOSED);
    assertThat(outbox.relay("Z", "после", false)).isEqualTo(CLOSED);
    assertThat(outbox.relayPending()).isZero();
    assertThat(outbox.relaySenders()).isZero();
  }

  /** Прощание досылает принятое надёжное; пересылаемое того, кто уходит, никому не нужно. */
  @Test
  void finishDropsTheLane() throws Exception {
    var outbox = busy(1000, 100, 1000);
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    assertThat(outbox.reliable("надёжное")).isTrue();
    outbox.finish();
    laneIsGone(outbox);
    assertThat(closes).hasValue(0);
    gate.countDown();
    until(() -> closes.get() > 0);
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "надёжное");
    assertThat(closes).hasValue(1);
  }

  @Test
  void closeDropsTheLane() throws Exception {
    var outbox = busy(1000, 100, 1000);
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    outbox.close();
    laneIsGone(outbox);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети");
    assertThat(closes).hasValue(1);
  }

  @Test
  void overflowDropsTheLane() throws Exception {
    var outbox = busy(10, 100, 1000);
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    assertThat(outbox.reliable("x".repeat(10))).isTrue();
    assertThat(outbox.reliable("y")).isFalse();
    assertThat(outbox.overflowed()).isTrue();
    laneIsGone(outbox);
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети");
    assertThat(closes).hasValue(1);
  }

  @Test
  void idleCountsTheLane() throws Exception {
    var outbox = busy(1000, 100, 1000);
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(QUEUED);
    assertThat(outbox.pending()).as("надёжного нет").isZero();
    assertThat(outbox.idle()).isFalse();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("в сети", "пересылаемое");
  }

  @Test
  void relayNeverWaitsForTheNetwork() throws Exception {
    var outbox = busy(1000, 100, 1000);
    assertTimeoutPreemptively(
        ofSeconds(1),
        () -> {
          for (int i = 0; i < 100; i++) assertThat(outbox.relay("A", "a", false)).isEqualTo(QUEUED);
          for (int i = 0; i < 1000; i++)
            assertThat(outbox.relay("A", "a", false)).isEqualTo(DROPPED);
          outbox.finish();
          assertThat(outbox.relay("A", "a", false)).isEqualTo(CLOSED);
          outbox.close();
        });
    assertThat(sent).isEmpty();
  }

  /** Доска полосы не заводит: пересылать ей нечего, и всё прочее у неё как раньше. */
  @Test
  void aQueueWithoutALaneDrops() throws Exception {
    var outbox = outbox(1000);
    outbox.reliable("a");
    sending();
    assertThat(outbox.relay("A", "пересылаемое", false)).isEqualTo(DROPPED);
    assertThat(outbox.relay("A", "", false)).isEqualTo(DROPPED);
    assertThat(outbox.relaySenders()).isZero();
    outbox.ephemeral(new Latest("k", "мимолётное"));
    assertThat(outbox.reliable("b")).isTrue();
    gate.countDown();
    until(outbox::idle);
    assertThat(sent).containsExactly("a", "b", "мимолётное");
    assertThat(closes).hasValue(0);
  }

  // Длинное сообщение уходит частями (Р-188) ------------------------------------------------------

  /** Часть, какой её получил приёмник. */
  record Part(String text, boolean last) {}

  /** Сеть, которая держит каждую часть, пока тест её не отпустит. */
  static final class Wire implements Outbox.Sink {
    private final LinkedBlockingQueue<Part> entering = new LinkedBlockingQueue<>();
    private final Semaphore steps = new Semaphore(0);
    final AtomicInteger closes = new AtomicInteger();

    /** Оборвать отправку части, которую сейчас отпустят. */
    volatile boolean broken;

    @Override
    public void send(String part, boolean last) throws Exception {
      entering.put(new Part(part, last));
      steps.acquire();
      if (broken) throw new java.net.SocketTimeoutException();
    }

    @Override
    public void close() {
      closes.incrementAndGet();
    }

    /** Часть, вошедшая в сеть. */
    Part next() throws InterruptedException {
      var part = entering.poll(5, TimeUnit.SECONDS);
      assertThat(part).as("в сеть ничего не вошло").isNotNull();
      return part;
    }

    /** Отпустить часть и дождаться следующей. */
    Part step() throws InterruptedException {
      steps.release();
      return next();
    }

    /** Отпустить всё, что есть и будет; ответ — части, вошедшие с этой минуты. */
    List<Part> rest(Outbox<?> outbox) {
      steps.release(1_000_000);
      until(outbox::idle);
      var parts = new ArrayList<Part>();
      entering.drainTo(parts);
      return parts;
    }
  }

  static Outbox<Latest> on(Outbox.Sink wire, ExecutorService executor) {
    return new Outbox<>(wire, executor, 1_000_000, 1_000_000, 1_000_000);
  }

  /** Текст, по которому видно, где в нём какое место; по-русски — в байтах он вдвое длиннее. */
  static String text(int length) {
    var text = new StringBuilder();
    while (text.length() < length) text.append("место ").append(text.length()).append('ю');
    return text.substring(0, length);
  }

  static String whole(List<Part> parts) {
    return String.join("", parts.stream().map(Part::text).toList());
  }

  List<Part> parts(String text) {
    var wire = new Wire();
    var outbox = on(wire, executor);
    assertThat(outbox.reliable(text)).isTrue();
    return wire.rest(outbox);
  }

  /** Само число: остальные тесты держат правило, какой бы ни была часть. */
  @Test
  void theNumberOfThePart() {
    assertThat(PART).isEqualTo(16_384);
  }

  @ParameterizedTest
  @ValueSource(ints = {0, 1, PART - 1, PART})
  void aMessageOfOnePartGoesWhole(int length) {
    var text = text(length);
    assertThat(parts(text)).containsExactly(new Part(text, true));
  }

  @ParameterizedTest
  @CsvSource({
    "1, 1, 16384 1",
    "2, 0, 16384 16384",
    "2, 1, 16384 16384 1",
    "3, 5, 16384 16384 16384 5",
  })
  void aLongMessageGoesInParts(int whole, int more, String lengths) {
    var text = text(whole * PART + more);
    var parts = parts(text);
    assertThat(parts)
        .extracting(part -> Integer.toString(part.text().length()))
        .containsExactly(lengths.split(" "));
    assertThat(parts.stream().filter(Part::last)).as("последняя — одна").hasSize(1);
    assertThat(parts.getLast().last()).isTrue();
    assertThat(whole(parts)).isEqualTo(text);
  }

  /** Правило — о всяком сообщении, а не об одном надёжном. */
  @ParameterizedTest
  @ValueSource(strings = {"R", "K", "E"})
  void everyClassGoesInParts(String name) {
    var wire = new Wire();
    var outbox = on(wire, executor);
    put(outbox, name, PART + 1);
    assertThat(wire.rest(outbox)).extracting(Part::last).containsExactly(false, true);
  }

  /**
   * Знак из двух половин между частями не рвётся, и ради него часть короче не больше чем на одну.
   */
  @ParameterizedTest
  @CsvSource({
    // Сколько знаков до первой пары — и длина первой части.
    "16382, 16384",
    "16383, 16383",
    "16384, 16384",
    "0,     16384",
    "1,     16383",
  })
  void aPartNeverSplitsAPair(int before, int first) {
    var text = "ю".repeat(before) + "\uD83D\uDE00".repeat(PART);
    var parts = parts(text);
    assertThat(parts.getFirst().text()).hasSize(first);
    for (var part : parts) {
      assertThat(Character.isHighSurrogate(part.text().charAt(part.text().length() - 1)))
          .as("часть кончается половиной знака")
          .isFalse();
      assertThat(part.text().length()).isLessThanOrEqualTo(PART);
    }
    assertThat(whole(parts)).isEqualTo(text);
  }

  /** Подождать, пока часы не покажут больше, чем {@code since}; ответ — что они показывают. */
  static long later(long since) {
    until(() -> System.currentTimeMillis() > since + 1);
    return System.currentTimeMillis();
  }

  /**
   * Срок отправки — на часть: сколько бы ни шло всё сообщение, сокет встал, только если встала
   * часть. Часы у очереди настоящие, поэтому начало каждой части зажато между двумя отметками.
   */
  @Test
  void theDeadlineIsPerPart() throws Exception {
    var wire = new Wire();
    var outbox = on(wire, executor);
    long timeout = 1000, before = System.currentTimeMillis();
    outbox.reliable(text(4 * PART));
    for (int part = 0; part < 4; part++) {
      if (part == 0) wire.next();
      else {
        before = later(System.currentTimeMillis());
        wire.step();
      }
      long after = System.currentTimeMillis();
      assertThat(outbox.stuck(before + timeout, timeout)).as("срок части %d", part).isFalse();
      assertThat(outbox.stuck(after + timeout + 1, timeout)).as("часть %d встала", part).isTrue();
    }
    wire.rest(outbox);
    assertThat(outbox.stuck(System.currentTimeMillis() + 60_000, timeout)).isFalse();
  }

  /** Сокет закрыли посреди сообщения — ни одной части больше, и закрыт он один раз. */
  @Test
  void closedInTheMiddleSendsNoMoreParts() throws Exception {
    var wire = new Wire();
    var outbox = on(wire, executor);
    outbox.reliable(text(4 * PART));
    outbox.reliable("следующее");
    wire.next();
    assertThat(wire.step().last()).as("это середина").isFalse();
    outbox.close();
    assertThat(wire.closes).as("закрытие не ждёт конца сообщения").hasValue(1);
    assertThat(wire.rest(outbox)).isEmpty();
    assertThat(wire.closes).hasValue(1);
    assertThat(outbox.stuck(System.currentTimeMillis() + 60_000, 1000)).isFalse();
  }

  /** Переполнение посреди сообщения — то же самое, и причина у него прежняя. */
  @Test
  void overflowInTheMiddleSendsNoMoreParts() throws Exception {
    var wire = new Wire();
    var outbox = new Outbox<Latest>(wire, executor, 10);
    outbox.reliable(text(3 * PART));
    assertThat(wire.next().last()).as("это середина").isFalse();
    assertThat(outbox.reliable("x".repeat(10))).isTrue();
    assertThat(outbox.reliable("y")).isFalse();
    assertThat(outbox.overflowed()).isTrue();
    assertThat(wire.rest(outbox)).isEmpty();
    assertThat(wire.closes).hasValue(1);
  }

  /** Часть не ушла — сокет закрыт, и остальные за ней не идут. */
  @Test
  void aBrokenPartClosesTheSocket() throws Exception {
    var wire = new Wire();
    var outbox = on(wire, executor);
    outbox.reliable(text(4 * PART));
    outbox.reliable("следующее");
    wire.next();
    assertThat(wire.step().last()).as("это середина").isFalse();
    wire.broken = true;
    assertThat(wire.rest(outbox)).isEmpty();
    assertThat(wire.closes).hasValue(1);
    assertThat(outbox.closed()).isTrue();
  }

  /** Прощание досылает принятое: начатое сообщение — до конца, и только потом закрытие. */
  @Test
  void aFarewellFinishesTheMessage() throws Exception {
    var wire = new Wire();
    var outbox = on(wire, executor);
    var text = text(3 * PART);
    outbox.reliable(text);
    var parts = new ArrayList<Part>(List.of(wire.next()));
    assertThat(parts.getFirst().last()).as("это середина").isFalse();
    outbox.finish();
    assertThat(wire.closes).hasValue(0);
    parts.addAll(wire.rest(outbox));
    assertThat(whole(parts)).isEqualTo(text);
    until(() -> wire.closes.get() > 0);
    assertThat(wire.closes).hasValue(1);
  }

  /** Чужое ждёт конца сообщения: иначе браузер получил бы порчу. */
  @Test
  void nothingComesBetweenTheParts() throws Exception {
    var wire = new Wire();
    var outbox = on(wire, executor);
    var text = text(3 * PART);
    outbox.reliable(text);
    var parts = new ArrayList<Part>(List.of(wire.next()));
    for (var name : List.of("E1", "K1", "R2")) put(outbox, name, 2);
    parts.addAll(wire.rest(outbox));
    assertThat(whole(parts.subList(0, 3))).isEqualTo(text);
    assertThat(parts.subList(3, 6)).extracting(Part::text).containsExactly("R2", "K1", "E1");
    assertThat(parts).hasSize(6);
  }

  /** То же, когда кладут сразу многие: каждое сообщение приходит целым и ровно одно за другим. */
  @Test
  void messagesStayWholeUnderConcurrentSenders() throws Exception {
    var received = new ArrayList<String>();
    var inside = new AtomicInteger();
    var wire =
        new Outbox.Sink() {
          final StringBuilder message = new StringBuilder();

          @Override
          public void send(String part, boolean last) {
            assertThat(inside.incrementAndGet()).as("отправитель один").isEqualTo(1);
            message.append(part);
            Thread.yield();
            if (last) {
              received.add(message.toString());
              message.setLength(0);
            }
            inside.decrementAndGet();
          }

          @Override
          public void close() {
            closes.incrementAndGet();
          }
        };
    var outbox = new Outbox<Latest>(wire, executor, 1L << 40, 1L << 40, 1L << 40);
    int threads = 9, each = 60;
    var start = new CyclicBarrier(threads);
    var senders = new ArrayList<Future<List<String>>>();
    for (int thread = 0; thread < threads; thread++) {
      int own = thread;
      senders.add(
          executor.submit(
              () -> {
                var texts = new ArrayList<String>();
                start.await();
                for (int i = 0; i < each; i++) {
                  var name = own + "-" + i + " ";
                  var text = name.repeat((i % 3 * PART + 10) / name.length() + 1);
                  switch (own % 3) {
                    case 0 -> assertThat(outbox.reliable(text)).isTrue();
                    case 1 -> assertThat(outbox.relay("S" + own, text, false)).isEqualTo(QUEUED);
                    default -> outbox.ephemeral(new Latest(name, text));
                  }
                  texts.add(text);
                }
                return texts;
              }));
    }
    var expected = new ArrayList<String>();
    for (var one : senders) expected.addAll(one.get(20, TimeUnit.SECONDS));
    until(outbox::idle);
    assertThat(closes).hasValue(0);
    assertThat(received.stream().sorted().toList()).isEqualTo(expected.stream().sorted().toList());
  }
}
