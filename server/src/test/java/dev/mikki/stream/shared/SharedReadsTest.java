package dev.mikki.stream.shared;

import static org.assertj.core.api.Assertions.*;

import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

@Timeout(30)
class SharedReadsTest {
  final SharedReads<String, Long> reads = new SharedReads<>();

  /**
   * Пришедший во время чтения его результата не получает: оно могло начаться раньше правки, о
   * которой он знает. Он ждёт следующего — одного на всех, кто пришёл за это время.
   */
  @Test
  void lateComersShareTheNextReadAndNeverTheRunningOne() throws Exception {
    var stored = new AtomicLong(1);
    var count = new AtomicInteger();
    var started = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      var first =
          pool.submit(
              () ->
                  reads.get(
                      "room",
                      () -> {
                        count.incrementAndGet();
                        long seen = stored.get();
                        started.countDown();
                        await(release);
                        return seen;
                      }));
      started.await();
      stored.set(2);
      var late = new ArrayList<Future<Long>>();
      for (int i = 0; i < 50; i++)
        late.add(
            pool.submit(
                () ->
                    reads.get(
                        "room",
                        () -> {
                          count.incrementAndGet();
                          return stored.get();
                        })));
      Thread.sleep(200);
      // Другая комната никого не ждёт.
      assertThat(reads.get("other", () -> 7L)).isEqualTo(7);
      release.countDown();
      assertThat(first.get()).isEqualTo(1);
      for (var one : late) assertThat(one.get()).isEqualTo(2);
    }
    assertThat(count).hasValue(2);
    assertThat(reads.busy()).isZero();
  }

  /** Отказ получают все, кто его ждал, — тем же исключением, — и он не остаётся в памяти. */
  @Test
  void failureReachesEveryoneAndIsForgotten() throws Exception {
    var started = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      var first =
          pool.submit(
              () ->
                  reads.get(
                      "room",
                      () -> {
                        started.countDown();
                        await(release);
                        throw new Problem(503, "FIRST", "нет базы");
                      }));
      started.await();
      var late = new ArrayList<Future<Long>>();
      for (int i = 0; i < 5; i++)
        late.add(
            pool.submit(
                () ->
                    reads.get(
                        "room",
                        () -> {
                          throw new Problem(404, "SECOND", "нет комнаты");
                        })));
      Thread.sleep(100);
      release.countDown();
      assertThatThrownBy(first::get)
          .cause()
          .isInstanceOfSatisfying(Problem.class, e -> assertThat(e.code()).isEqualTo("FIRST"));
      for (var one : late)
        assertThatThrownBy(one::get)
            .cause()
            .isInstanceOfSatisfying(Problem.class, e -> assertThat(e.code()).isEqualTo("SECOND"));
    }
    assertThat(reads.get("room", () -> 5L)).isEqualTo(5);
    assertThat(reads.busy()).isZero();
  }

  /** Под нагрузкой: ответ никогда не старше вопроса, а двух чтений одного ключа разом не бывает. */
  @Test
  void neverStaleAndNeverTwoAtOnce() throws Exception {
    var stored = new AtomicLong();
    var running = new AtomicInteger();
    var overlapped = new AtomicInteger();
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      var all = new ArrayList<Future<Boolean>>();
      for (int i = 0; i < 64; i++)
        all.add(
            pool.submit(
                () -> {
                  for (int step = 0; step < 400; step++) {
                    long mine = stored.incrementAndGet();
                    long seen =
                        reads.get(
                            "room",
                            () -> {
                              if (running.incrementAndGet() > 1) overlapped.incrementAndGet();
                              long value = stored.get();
                              Thread.yield();
                              running.decrementAndGet();
                              return value;
                            });
                    if (seen < mine) return false;
                  }
                  return true;
                }));
      for (var one : all) assertThat(one.get(20, TimeUnit.SECONDS)).isTrue();
    }
    assertThat(overlapped).hasValue(0);
    assertThat(reads.busy()).isZero();
  }

  private static void await(CountDownLatch latch) {
    try {
      if (!latch.await(10, TimeUnit.SECONDS)) throw new AssertionError("Не дождались");
    } catch (InterruptedException e) {
      throw new AssertionError(e);
    }
  }
}
