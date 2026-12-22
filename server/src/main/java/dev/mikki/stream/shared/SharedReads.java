package dev.mikki.stream.shared;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;

/**
 * Одно чтение на всех, кто спросил одновременно, — и ни одного ответа старше вопроса.
 *
 * <p>ЗАЧЕМ. На каждое событие встречи снимок спрашивают все её участники разом: сорок пять запросов
 * за несколько миллисекунд, и каждый читал из базы и разбирал одну и ту же комнату. Это были две
 * пятых процессора ядра и почти вся работа базы (22.12.2026, {@code docs/load}).
 *
 * <p>ПОЧЕМУ НЕ КЭШ. Кэшу нужен тот, кто его сбросит: комнату пишут из десятка мест, а при втором
 * экземпляре ядра — и из чужого процесса. Здесь сбрасывать нечего: ответ отдаётся только тем, кто
 * спросил <b>до начала</b> чтения. Пришедший, когда чтение уже идёт, его не получит — оно могло
 * начаться до правки, о которой он знает, — а дождётся следующего, общего для всех таких же.
 * Поэтому спросивший видит всё, что зафиксировано до его вопроса, ровно как если бы читал сам, а
 * чтений одного ключа в любой миг — не больше одного, сколько бы ни было желающих.
 *
 * <p>Прочитанное общее: менять его нельзя. Чужую незафиксированную правку общее чтение не видит,
 * поэтому внутри транзакции им не пользуются.
 */
public final class SharedReads<K, V> {
  /** Очередь ключа: чтение, которое идёт, и следующее, к которому ещё можно присоединиться. */
  private static final class Line<V> {
    CompletableFuture<V> running;
    CompletableFuture<V> next;
  }

  private final ConcurrentHashMap<K, Line<V>> lines = new ConcurrentHashMap<>();

  public V get(K key, Supplier<V> read) {
    var mine = new CompletableFuture<V>();
    // Пишет их только `compute` — под замком своего ключа; читаются уже после него.
    var place = new Object[2];
    lines.compute(
        key,
        (_, line) -> {
          if (line == null) {
            line = new Line<>();
            line.running = mine;
          } else if (line.next == null) {
            line.next = mine;
            place[0] = line.running;
          } else place[1] = line.next;
          return line;
        });
    if (place[1] != null) return result(place[1]);
    if (place[0] != null) {
      ((CompletableFuture<?>) place[0]).handle((_, _) -> null).join();
      // С этого места присоединяться поздно: чтение начинается.
      lines.compute(
          key,
          (_, line) -> {
            line.running = mine;
            line.next = null;
            return line;
          });
    }
    try {
      mine.complete(read.get());
    } catch (Throwable error) {
      mine.completeExceptionally(error);
    } finally {
      lines.computeIfPresent(
          key, (_, line) -> line.running == mine && line.next == null ? null : line);
    }
    return result(mine);
  }

  /** Ключей, по которым кто-то читает или ждёт; в покое — ноль. */
  public int busy() {
    return lines.size();
  }

  @SuppressWarnings("unchecked")
  private static <V> V result(Object read) {
    try {
      return ((CompletableFuture<V>) read).join();
    } catch (CompletionException error) {
      // Отказ общий: тем же отказом, каким ответило бы своё чтение.
      if (error.getCause() instanceof RuntimeException cause) throw cause;
      if (error.getCause() instanceof Error cause) throw cause;
      throw error;
    }
  }
}
