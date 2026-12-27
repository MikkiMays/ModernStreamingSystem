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
 *   <li><b>Пересылаемое</b> (сообщения участников друг другу, которых ядро не хранит) — своя полоса
 *       ({@link RelayLane}), после надёжного, но не без конца: пока в полосе что-то ждёт, надёжное
 *       время от времени пропускает её вперёд ({@link #RELIABLE_RUN}, {@link #LANE_TURN}) — иначе
 *       поток, который не иссякает, держал бы её всегда. Чужое не должно задерживать ни события
 *       встречи, ни пересылаемое других. Переполненная полоса теряет — пришедшее или ждавшее
 *       ({@link Relayed}), — а сокет из-за этого не закрывается. С надёжным она ничего не делит: ни
 *       {@code limit}, ни {@link #pending} её не видят. Есть она только у очереди, которой названы
 *       её пределы.
 *   <li><b>Эфемерное</b> (курсоры, лазер, штрих «в процессе», кадр превью показа) — последним,
 *       схлопнутое по ключу ({@link Mergeable}): медленный сокет получает последнее место курсора,
 *       а не всю его дорогу.
 * </ul>
 *
 * <p>ДЛИННОЕ СООБЩЕНИЕ УХОДИТ ЧАСТЯМИ (Р-188), не длиннее {@link #PART} знаков; короткое — одна
 * часть. Срок отправки ({@link #stuck}) — на часть, а не на сообщение. Между частями одного
 * сообщения не идёт ничего: собеседник получил бы порчу, поэтому всё остальное ждёт его конца.
 *
 * <p>СЧИТАЮТСЯ ЗНАКИ, А НЕ БАЙТЫ — и во всех пределах, и в {@link #pending}. В памяти ядра знак
 * занимает до двух байт (хватает одной русской буквы на сообщение), так что очередь может весить
 * вдвое больше своего числа.
 *
 * <p>Класть в очередь и закрывать её можно из любого потока и под любым замком: ни {@link
 * #reliable}, ни {@link #relay}, ни {@link #ephemeral}, ни {@link #finish} сами сети не ждут, в
 * каком бы состоянии ни был сокет. При переполнении это держится на {@link Sink#close}.
 *
 * @param <E> вид эфемерных сообщений этого сокета
 */
public final class Outbox<E extends Outbox.Mergeable<E>> {
  /** Куда отправлять. */
  public interface Sink {
    /**
     * Отправить часть сообщения; возвращается, когда она ушла в сеть. Части одного сообщения идут
     * подряд, и между ними нет ничего чужого.
     *
     * @param last сообщение этой частью кончается; короткое — одна часть, и она последняя
     */
    void send(String part, boolean last) throws Exception;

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

  /**
   * Чем кончилась попытка положить пересылаемое.
   *
   * @param outcome что стало с самим сообщением
   * @param displaced сколько ждавших чужих сообщений потеряно, чтобы ему нашлось место
   */
  public record Relayed(Outcome outcome, int displaced) {
    public enum Outcome {
      /** Принято и уйдёт в свой черёд, если сокет не закроется раньше и его не вытеснят. */
      QUEUED,
      /** Не поместилось и потеряно; сокет открыт. */
      DROPPED,
      /** Сокет закрыт или дочитывает последнее: нового он не берёт. */
      CLOSED
    }

    public static final Relayed QUEUED = new Relayed(Outcome.QUEUED, 0);
    public static final Relayed DROPPED = new Relayed(Outcome.DROPPED, 0);
    public static final Relayed CLOSED = new Relayed(Outcome.CLOSED, 0);
  }

  /**
   * Столько знаков надёжного подряд — и черёд полосы. Уступка событиям кое-чего стоит: если они
   * занимают сеть целиком, пятая часть её — у полосы. Ход, который заняло одно самое длинное
   * сообщение, длиннее {@link #LANE_TURN}, и доля полосы с ним больше.
   */
  static final int RELIABLE_RUN = 65_536;

  /**
   * Не меньше стольких знаков уносит полоса за ход: одно длинное сообщение или сразу несколько
   * коротких. Он достаточно длинный, чтобы ключи целой встречи прошли за несколько ходов.
   */
  static final int LANE_TURN = 16_384;

  /**
   * Самая длинная часть сообщения, в знаках. Слишком длинная одна не уложилась бы в срок на самой
   * медленной связи, слишком короткая — лишние кадры.
   */
  static final int PART = 16_384;

  /** Эфемерных ключей у одного сокета не бывает больше: это авторы и их штрихи. */
  static final int MAX_EPHEMERAL = 256;

  private final Sink sink;
  private final Executor executor;
  private final long limit;

  private final ArrayDeque<String> reliable = new ArrayDeque<>();
  private long bytes;

  private final RelayLane lane;

  /** Сколько знаков надёжного ушло с последнего пересылаемого. */
  private long run;

  /** Сколько знаков осталось полосе в начатом ходе; не больше нуля — хода нет. */
  private long turn;

  private final LinkedHashMap<String, E> ephemeral = new LinkedHashMap<>();
  private boolean draining;

  /** Дослать принятое и закрыть ({@link #finish}): нового очередь уже не берёт. */
  private boolean finishing;

  private boolean closed;
  private boolean overflowed;
  private volatile long sendingSince;

  /** Очередь без полосы пересылаемого: положить в неё пересылаемое нельзя — {@code DROPPED}. */
  public Outbox(Sink sink, Executor executor, long limit) {
    // Меньше нуля: не поместится и пустое.
    this(sink, executor, limit, -1, -1);
  }

  /**
   * Очередь с полосой пересылаемого.
   *
   * @param limit сколько знаков надёжного копится, прежде чем сокет закроется
   * @param relaySender сколько знаков пересылаемого ждёт у одного отправителя
   * @param relayTotal сколько их ждёт во всей полосе
   */
  public Outbox(Sink sink, Executor executor, long limit, long relaySender, long relayTotal) {
    this.sink = sink;
    this.executor = executor;
    this.limit = limit;
    this.lane = new RelayLane(relaySender, relayTotal);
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

  /**
   * Пересылаемое сообщение отправителя: уйдёт после надёжного — или в черёд полосы, если надёжное
   * не кончается, — и раньше эфемерного.
   *
   * @param latest важно только последнее: сообщение заменяет такое же, которое ещё ждёт, и потерей
   *     это не считается
   */
  public Relayed relay(String sender, String text, boolean latest) {
    Relayed relayed;
    synchronized (this) {
      if (closed || finishing) return Relayed.CLOSED;
      relayed = lane.offer(sender, text, latest);
    }
    if (relayed.outcome() == Relayed.Outcome.QUEUED) kick();
    return relayed;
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

  /** Сколько пересылаемого ждёт отправки, в знаках. */
  synchronized long relayPending() {
    return lane.bytes();
  }

  /** От скольких отправителей ждёт пересылаемое. */
  synchronized int relaySenders() {
    return lane.senders();
  }

  /**
   * Отправка висит дольше {@code timeoutMs}: сокет пора закрыть. Срок — на часть, а не на всё
   * сообщение. Сколько часть ждёт, зависит и от буферов между ядром и собеседником, а их здесь не
   * задают: при больших не уложиться может и тот, кто читает очень длинное медленно, но читает.
   */
  public boolean stuck(long now, long timeoutMs) {
    long since = sendingSince;
    return since > 0 && now - since > timeoutMs;
  }

  /**
   * Дослать уже принятое надёжное и закрыть; новое с этой минуты не принимается, пересылаемое и
   * эфемерное стираются. Так уходит отказ: сначала его причина, потом закрытие.
   */
  public void finish() {
    synchronized (this) {
      if (closed || finishing) return;
      finishing = true;
      lane.clear();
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
    lane.clear();
    ephemeral.clear();
    bytes = 0;
  }

  /** Нечего слать и никто не шлёт: тесту — знать, что принятое ушло в сеть. */
  public synchronized boolean idle() {
    return !draining && reliable.isEmpty() && lane.senders() == 0 && ephemeral.isEmpty();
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

  /**
   * Что отправить следом; {@code null} — нечего. Вызывать под замком очереди.
   *
   * <p>Надёжного нет — полоса просто идёт дальше, и это не ход: пришедшее надёжное уйдёт сразу за
   * тем, что в сети.
   */
  private String next() {
    boolean ahead = laneGoesAhead();
    var text = ahead ? null : reliable.pollFirst();
    if (text != null) {
      bytes -= text.length();
      run += text.length();
      return text;
    }
    text = lane.poll();
    if (text != null) {
      run = 0;
      if (ahead) turn -= text.length();
      return text;
    }
    var eldest = ephemeral.entrySet().iterator();
    if (!eldest.hasNext()) return null;
    text = eldest.next().getValue().render();
    eldest.remove();
    return text;
  }

  /** Пропустить ли полосу вперёд ждущего надёжного: идёт её ход — или пора его начать. */
  private boolean laneGoesAhead() {
    if (lane.senders() == 0 || reliable.isEmpty()) turn = 0;
    else if (run >= RELIABLE_RUN) turn = LANE_TURN;
    return turn > 0;
  }

  private void drain() {
    while (true) {
      String next;
      boolean farewell;
      synchronized (this) {
        next = closed ? null : next();
        if (next == null) draining = false;
        farewell = finishing && !closed;
      }
      if (next == null) {
        // Дослано всё, что было принято до `finish`: полоса и эфемерное стёрты ещё им.
        if (farewell) close();
        return;
      }
      try {
        send(next);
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

  /**
   * Отправить сообщение: длинное — частями, и срок отправки у каждой свой. Начатое либо уходит
   * целиком, либо сокет закрывается: закрыли посреди него — остаток не уходит никуда.
   */
  private void send(String text) throws Exception {
    boolean last;
    int from = 0;
    do {
      int to = partEnd(text, from);
      last = to == text.length();
      sendingSince = System.currentTimeMillis();
      sink.send(text.substring(from, to), last);
      from = to;
    } while (!last && !closed());
  }

  /**
   * Где кончается часть, начатая с {@code from}. Знак из двух половин остаётся целым: каждая часть
   * — сама по себе верный текст, и отправитель перекладывает её в байты, ничего не помня о прошлой.
   */
  private static int partEnd(String text, int from) {
    int end = from + PART;
    if (end >= text.length()) return text.length();
    return Character.isHighSurrogate(text.charAt(end - 1)) ? end - 1 : end;
  }
}
