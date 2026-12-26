package dev.mikki.stream.board;

import static java.time.Duration.ofSeconds;
import static org.assertj.core.api.Assertions.*;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * Очередь одного сокета: что она обещает доске и встрече. Сеть подставная — отправка стоит на
 * защёлке, пока тест её не отпустит.
 */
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
        public void send(String text) throws Exception {
          entered.countDown();
          gate.await();
          sent.add(text);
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
              public void send(String text) throws Exception {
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
}
