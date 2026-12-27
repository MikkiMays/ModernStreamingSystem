package dev.mikki.stream.board;

import java.util.ArrayDeque;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Полоса пересылаемого в очереди сокета (Р-187): что участники шлют друг другу, а ядро не хранит.
 *
 * <p>Чужое пересылаемое не должно задерживать пересылаемое других. У каждого отправителя своя
 * очередь — его сообщения уходят по порядку, — а полоса обслуживает их по кругу.
 *
 * <p>КРУГ СЧИТАЕТ ЗНАКИ, а не сообщения: иначе темп коротким задавали бы чужие длинные. Ход
 * прибавляет отправителю {@link #QUANTUM} знаков кредита, и он шлёт, пока кредит покрывает его
 * следующее сообщение; не покрывает — ход переходит дальше, а кредит остаётся. Сообщение длиннее
 * кредита уходит через столько ходов, сколько ему нужно; кто в полосе один, не ждёт ничего. Ушло
 * всё, что было, — отправителя в круге нет, и кредит его забыт.
 *
 * <p>Пределов два. Сверх предела отправителя теряется пришедшее. ПОЛНА ВСЯ ПОЛОСА — ТЕРЯЕТ ТОТ, ОТ
 * КОГО ЖДЁТ БОЛЬШЕ ВСЕХ: его новейшее уступает место пришедшему. Вытесняют только излишки — сколько
 * у других ждёт больше, чем ждало бы у отправителя пришедшего; не хватает чужих излишков — теряется
 * пришедшее, и не вытеснен никто. Отсюда обещание: сообщение не теряется, ни пришедшее, ни ждавшее,
 * пока у его отправителя ждёт не больше доли — всей полосы на число отправителей, от которых в ней
 * что-то ждёт, — и не больше его собственного предела. Ушедший из встречи — тоже отправитель, пока
 * его сообщения ждут: последний его ключ бывает нужен к последнему его сообщению.
 *
 * <p>Отметка «я здесь» — сообщение, у которого важно только последнее: новая заменяет ту, что ещё
 * ждёт, и встаёт в хвост очереди своего отправителя — отправленного раньше она не обгоняет.
 *
 * <p>Простая структура данных: ни потоков, ни часов, ни сети. Её хозяин — {@link Outbox}, и зовёт
 * он её всегда под своим замком. Считаются знаки, а не байты, как и во всей очереди.
 */
final class RelayLane {
  /**
   * Сколько знаков кредита даёт один ход. Невелик, чтобы короткое не ждало, пока соседи отправят
   * длинное целиком.
   */
  static final int QUANTUM = 4096;

  private final long perSender, total;

  /**
   * Отправитель — что от него ждёт. Порядок записей и есть круг: ходит первая, а кончив ход, встаёт
   * в конец. Пустых записей не бывает: память сокета не растёт с числом тех, кто во встрече
   * побывал.
   */
  private final LinkedHashMap<String, Waiting> round = new LinkedHashMap<>();

  private long bytes;

  /**
   * @param latest важно только последнее: такое у отправителя ждёт не больше чем одно
   */
  private record Message(String text, boolean latest) {
    int length() {
      return text.length();
    }
  }

  /** Что ждёт от одного отправителя: по порядку, и сколько в нём знаков. */
  private static final class Waiting {
    final ArrayDeque<Message> messages = new ArrayDeque<>();
    long bytes;

    /** Сколько знаков он ещё может отправить. */
    long credit;

    /** Его ход идёт: кредит за этот ход уже прибавлен. */
    boolean moving;
  }

  /**
   * @param perSender сколько знаков ждёт у одного отправителя
   * @param total сколько их ждёт во всей полосе; меньше нуля — не поместится и пустое
   */
  RelayLane(long perSender, long total) {
    this.perSender = perSender;
    this.total = total;
  }

  /**
   * Положить сообщение отправителя. Длиннее предела отправителя не проходит и первое: длину такого
   * сообщения ограничивает его вид, и исключения, как у надёжного, здесь нет.
   *
   * @param latest важно только последнее ({@code beat}): ждущее такое же снимается до того, как к
   *     пределам примеряют новое, и потерей не считается. Новое не взяли — не ждёт ни одного. Место
   *     в круге и кредит остаются за отправителем, даже если больше у него ничего не ждало: иначе
   *     частые отметки отодвигали бы сами себя
   */
  Outbox.Relayed offer(String sender, String text, boolean latest) {
    var own = round.get(sender);
    if (own != null && latest) dropLatest(own);
    var relayed = place(sender, own, new Message(text, latest));
    if (own != null && own.messages.isEmpty()) round.remove(sender);
    return relayed;
  }

  private void dropLatest(Waiting own) {
    for (var waiting = own.messages.iterator(); waiting.hasNext(); ) {
      var message = waiting.next();
      if (!message.latest()) continue;
      waiting.remove();
      own.bytes -= message.length();
      bytes -= message.length();
      return;
    }
  }

  private Outbox.Relayed place(String sender, Waiting own, Message message) {
    long held = (own == null ? 0 : own.bytes) + message.length();
    if (held > perSender) return Outbox.Relayed.DROPPED;
    long missing = bytes + message.length() - total;
    if (missing > 0 && missing > excess(held)) return Outbox.Relayed.DROPPED;
    int displaced = displace(missing);
    if (own == null) round.put(sender, own = new Waiting());
    own.messages.addLast(message);
    own.bytes = held;
    bytes += message.length();
    return displaced == 0
        ? Outbox.Relayed.QUEUED
        : new Outbox.Relayed(Outbox.Relayed.Outcome.QUEUED, displaced);
  }

  /**
   * Сколько у остальных ждёт сверх {@code held} — того, что станет у пришедшего; у него самого
   * сейчас не больше. Этого хватает на недостающее — место найдётся за счёт тех, у кого больше; не
   * хватает — вытеснять нельзя никого: потери были бы напрасны.
   */
  private long excess(long held) {
    long excess = 0;
    for (var one : round.values()) excess += Math.max(0, one.bytes - held);
    return excess;
  }

  /**
   * Освободить недостающее: новейшее того, от кого ждёт больше всех, — пока не хватит. Это не
   * пришедший: раз излишков хватает, у кого-то ждёт больше, чем станет у него. Ответ — сколько
   * сообщений потеряно. У кого не осталось ничего, того нет и в круге.
   */
  private int displace(long missing) {
    int displaced = 0;
    for (; missing > 0; displaced++) {
      Map.Entry<String, Waiting> most = null;
      for (var one : round.entrySet())
        if (most == null || one.getValue().bytes > most.getValue().bytes) most = one;
      var waiting = most.getValue();
      int length = waiting.messages.removeLast().length();
      waiting.bytes -= length;
      bytes -= length;
      missing -= length;
      if (waiting.messages.isEmpty()) round.remove(most.getKey());
    }
    return displaced;
  }

  /** Следующее сообщение; {@code null} — полоса пуста. Ход помнится от вызова к вызову. */
  String poll() {
    while (!round.isEmpty()) {
      var first = round.firstEntry();
      var waiting = first.getValue();
      if (!waiting.moving) {
        waiting.moving = true;
        waiting.credit += QUANTUM;
      }
      int length = waiting.messages.getFirst().length();
      if (length <= waiting.credit) {
        var text = waiting.messages.removeFirst().text();
        waiting.credit -= length;
        waiting.bytes -= length;
        bytes -= length;
        if (waiting.messages.isEmpty()) round.remove(first.getKey());
        return text;
      }
      waiting.moving = false;
      round.putLast(first.getKey(), waiting);
    }
    return null;
  }

  /** Сколько знаков ждёт. */
  long bytes() {
    return bytes;
  }

  /** Сколько знаков ждёт от этого отправителя — тестам. */
  long bytes(String sender) {
    var waiting = round.get(sender);
    return waiting == null ? 0 : waiting.bytes;
  }

  /** От скольких отправителей ждёт хоть что-то. */
  int senders() {
    return round.size();
  }

  void clear() {
    round.clear();
    bytes = 0;
  }
}
