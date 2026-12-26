package dev.mikki.stream.board;

import java.util.ArrayDeque;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.concurrent.Executor;

/**
 * Очередь одного сокета — доски (R159) и встречи (Р-177): обратное давление без потерь надёжного.
 *
 * <p>У каждого сокета своя очередь и свой отправитель: медленный участник (телефон на плохой сети)
 * не задерживает рассылку остальным, а тот, кто рассылает, раскладывает пачку по очередям за
 * микросекунды, не дожидаясь сети. Отправитель один на сокет — сообщения уходят строго в порядке
 * очереди.
 *
 * <ul>
 *   <li><b>Надёжное</b> (правки и сцена доски, события и снимок встречи) — по порядку и целиком.
 *       Если его копится больше {@code limit} знаков, сокет не успевает: он закрывается, и браузер,
 *       вернувшись, берёт пропущенное или всё целиком. Это лучше, чем держать в памяти ядра чужое
 *       отставание.
 *   <li><b>Эфемерное</b> (курсоры, лазер, штрих «в процессе», кадр превью показа) — после
 *       надёжного, схлопнутое по ключу ({@link Mergeable}): медленный сокет получает последнее
 *       место курсора, а не всю его дорогу.
 * </ul>
 *
 * <p>СЧИТАЮТСЯ ЗНАКИ, А НЕ БАЙТЫ — и в пределе, и в {@link #pending}. В памяти ядра знак занимает
 * до двух байт (хватает одной русской буквы на сообщение), так что очередь может весить вдвое
 * больше своего числа.
 *
 * <p>Класть в очередь и закрывать её можно из любого потока и под любым замком: ни {@link
 * #reliable}, ни {@link #ephemeral}, ни {@link #finish} сами сети не ждут, в каком бы состоянии ни
 * был сокет. При переполнении это держится на {@link Sink#close}.
 *
 * @param <E> вид эфемерных сообщений этого сокета
 */
public final class Outbox<E extends Outbox.Mergeable<E>> {
  /** Куда отправлять. {@code send} блокирует, пока сообщение не ушло в сеть. */
  public interface Sink {
    void send(String text) throws Exception;

    /**
     * Закрыть соединение; очередь зовёт это один раз. При переполнении — в потоке того, кто кладёт,
     * и под его замком, поэтому ждать сети здесь нельзя. Сокет встречи отдаёт закрытие другому
     * потоку. Доска закрывает на месте, как и раньше: ждёт она недолго — с её кодами Tomcat
     * обрывает соединение, если кадр закрытия не уходит почти сразу.
     */
    void close();
  }

  /** Сообщение, которое можно не доставить: ждущее склеивается со следующим того же ключа. */
  public interface Mergeable<E> {
    /** По чему схлопывать. */
    String key();

    /** Текст сообщения для сокета. */
    String render();

    /**
     * Это сообщение ждёт отправки, пришло {@code next} с тем же ключом: что отправить вместо обоих.
     */
    E merge(E next);
  }

  /** Эфемерных ключей у одного сокета не бывает больше: это авторы и их штрихи. */
  static final int MAX_EPHEMERAL = 256;

  private final Sink sink;
  private final Executor executor;
  private final long limit;
  private final ArrayDeque<String> reliable = new ArrayDeque<>();
  private long bytes;
  private final LinkedHashMap<String, E> ephemeral = new LinkedHashMap<>();
  private boolean draining;

  /** Дослать принятое и закрыть ({@link #finish}): нового очередь уже не берёт. */
  private boolean finishing;

  private boolean closed;
  private boolean overflowed;
  private volatile long sendingSince;

  public Outbox(Sink sink, Executor executor, long limit) {
    this.sink = sink;
    this.executor = executor;
    this.limit = limit;
  }

  /** Надёжное сообщение. {@code false} — очередь переполнена, и сокет закрыт (или уже закрыт). */
  public boolean reliable(String text) {
    boolean overflow;
    synchronized (this) {
      if (closed || finishing) return false;
      // Первое сообщение в пустой очереди проходит любым: это может быть вся сцена.
      overflow = !reliable.isEmpty() && bytes + text.length() > limit;
      if (overflow) {
        overflowed = true;
        wipe();
      } else {
        reliable.addLast(text);
        bytes += text.length();
      }
    }
    if (overflow) {
      sink.close();
      return false;
    }
    kick();
    return true;
  }

  /** Эфемерное сообщение: склеивается с ждущим того же ключа. */
  public void ephemeral(E message) {
    synchronized (this) {
      if (closed || finishing) return;
      var waiting = ephemeral.remove(message.key());
      ephemeral.put(message.key(), waiting == null ? message : waiting.merge(message));
      if (ephemeral.size() > MAX_EPHEMERAL) {
        Iterator<String> eldest = ephemeral.keySet().iterator();
        eldest.next();
        eldest.remove();
      }
    }
    kick();
  }

  /** Сколько надёжного ждёт отправки, в знаках. */
  public synchronized long pending() {
    return bytes;
  }

  /** Отправка висит дольше {@code timeoutMs}: сеть встала, сокет пора закрыть. */
  public boolean stuck(long now, long timeoutMs) {
    long since = sendingSince;
    return since > 0 && now - since > timeoutMs;
  }

  /**
   * Дослать уже принятое надёжное и закрыть; новое с этой минуты не принимается, эфемерное
   * стирается. Так уходит отказ: сначала его причина, потом закрытие.
   */
  public void finish() {
    synchronized (this) {
      if (closed || finishing) return;
      finishing = true;
      ephemeral.clear();
    }
    kick();
  }

  /** Закрыть сразу: ждавшее стёрто, досылать некуда. */
  public void close() {
    synchronized (this) {
      if (closed) return;
      wipe();
    }
    sink.close();
  }

  /**
   * Очередь закрыта и пуста: память отдаётся сразу, стоящей отправки не дожидаясь. Вызывать под
   * замком очереди.
   */
  private void wipe() {
    closed = true;
    reliable.clear();
    ephemeral.clear();
    bytes = 0;
  }

  /** Нечего слать и никто не шлёт: тесту — знать, что принятое ушло в сеть. */
  public synchronized boolean idle() {
    return !draining && reliable.isEmpty() && ephemeral.isEmpty();
  }

  public synchronized boolean closed() {
    return closed;
  }

  /** Закрыта потому, что надёжное не поместилось. */
  public synchronized boolean overflowed() {
    return overflowed;
  }

  private void kick() {
    synchronized (this) {
      if (draining || closed) return;
      draining = true;
    }
    executor.execute(this::drain);
  }

  private void drain() {
    while (true) {
      String next;
      synchronized (this) {
        if (closed) {
          draining = false;
          return;
        }
        next = reliable.pollFirst();
        if (next != null) bytes -= next.length();
        else if (finishing) draining = false;
        else {
          var eldest = ephemeral.entrySet().iterator();
          if (!eldest.hasNext()) {
            draining = false;
            return;
          }
          next = eldest.next().getValue().render();
          eldest.remove();
        }
      }
      if (next == null) {
        // Дослано всё, что было принято до `finish`.
        close();
        return;
      }
      sendingSince = System.currentTimeMillis();
      try {
        sink.send(next);
      } catch (Exception e) {
        // Срок отправки обнуляется после закрытия: закрывая, сокет ещё знает, стояла ли она.
        close();
        sendingSince = 0;
        synchronized (this) {
          draining = false;
        }
        return;
      }
      sendingSince = 0;
    }
  }
}
