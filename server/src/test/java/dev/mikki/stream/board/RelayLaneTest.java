package dev.mikki.stream.board;

import static dev.mikki.stream.board.Outbox.Relayed.*;
import static dev.mikki.stream.board.RelayLane.QUANTUM;
import static org.assertj.core.api.Assertions.*;
import static org.junit.jupiter.api.Timeout.ThreadMode.SEPARATE_THREAD;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Random;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * Полоса пересылаемого сама по себе: кто за кем уходит и что не помещается. Ни потоков, ни сети
 * здесь нет — их проверяет {@link OutboxTest}.
 *
 * <p>Срок — в отдельном потоке: круг, который не кончается, прерыванием не остановить.
 */
@Timeout(value = 10, threadMode = SEPARATE_THREAD)
class RelayLaneTest {
  static final int PLENTY = 1_000_000;

  /** Сообщение этой длины: первый знак — отправитель, дальше — номер. */
  static String text(String name, int length) {
    return name + "·".repeat(length - name.length());
  }

  /** Положить каждому по имени: первый знак имени — отправитель. */
  static void put(RelayLane lane, int length, String... names) {
    for (var name : names)
      assertThat(lane.offer(name.substring(0, 1), text(name, length), false))
          .as(name)
          .isEqualTo(QUEUED);
  }

  /** Имена следующих {@code count} сообщений. */
  static List<String> take(RelayLane lane, int count) {
    var names = new ArrayList<String>();
    for (int i = 0; i < count; i++) {
      var next = lane.poll();
      names.add(next == null ? null : next.replace("·", ""));
    }
    return names;
  }

  /** Имена всего, что ждёт, в порядке ухода; полоса после этого пуста. */
  static List<String> drain(RelayLane lane) {
    var names = new ArrayList<String>();
    for (String next; (next = lane.poll()) != null; ) names.add(next.replace("·", ""));
    assertThat(lane.bytes()).as("в пустой полосе не числится ничего").isZero();
    assertThat(lane.senders()).isZero();
    return names;
  }

  @Test
  void anEmptyLaneHasNothingToSend() {
    var lane = new RelayLane(PLENTY, PLENTY);
    assertThat(lane.poll()).isNull();
    assertThat(lane.bytes()).isZero();
    assertThat(lane.senders()).isZero();
  }

  @Test
  void aSenderKeepsItsOrder() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 3000, "A1", "A2", "A3", "A4", "A5");
    assertThat(drain(lane)).containsExactly("A1", "A2", "A3", "A4", "A5");
  }

  /** Ход — не сообщение, а знаки: сколько поместилось в кредит, столько и ушло. */
  @Test
  void sendersTakeTurns() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, QUANTUM, "A1", "A2", "A3", "B1", "B2", "C1");
    assertThat(drain(lane)).containsExactly("A1", "B1", "C1", "A2", "B2", "A3");
  }

  /** Короткие уходят за один ход, пока их покрывает кредит, — и ни знаком больше. */
  @Test
  void aTurnIsAsLongAsItsCredit() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, QUANTUM / 2, "A1", "A2", "A3");
    put(lane, 10, "B1");
    assertThat(drain(lane)).as("ровно кредит").containsExactly("A1", "A2", "B1", "A3");
    put(lane, QUANTUM / 2, "A1");
    put(lane, QUANTUM / 2 + 1, "A2");
    put(lane, 10, "B1");
    assertThat(drain(lane)).as("на знак длиннее").containsExactly("A1", "B1", "A2");
  }

  @Test
  void aNewcomerWaitsForOneRound() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, QUANTUM, "A1", "A2", "A3", "B1", "B2");
    assertThat(take(lane, 1)).containsExactly("A1");
    put(lane, 10, "C1");
    assertThat(drain(lane)).containsExactly("B1", "C1", "A2", "B2", "A3");
  }

  /** Длинное уходит, когда на него накоплен кредит, — и ни ходом раньше или позже. */
  @Test
  void aLongMessageCollectsItsCredit() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 3 * QUANTUM + 1, "A1");
    put(lane, QUANTUM, "B1", "B2", "B3", "B4", "B5");
    assertThat(drain(lane)).containsExactly("B1", "B2", "B3", "A1", "B4", "B5");
    put(lane, 3 * QUANTUM, "A1");
    put(lane, QUANTUM, "B1", "B2", "B3", "B4");
    assertThat(drain(lane)).as("на знак короче").containsExactly("B1", "B2", "A1", "B3", "B4");
  }

  /** Неизрасходованное остаётся до следующего хода: иначе длинному доставалось бы меньше других. */
  @Test
  void theCreditStaysBetweenTurns() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, QUANTUM + QUANTUM / 2, "A1", "A2");
    put(lane, QUANTUM, "B1", "B2", "B3", "B4");
    assertThat(drain(lane)).containsExactly("B1", "A1", "B2", "A2", "B3", "B4");
  }

  /** Ушло всё — кредит забыт: молчанием его не накопить. */
  @Test
  void theCreditIsForgottenWithTheQueue() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 10, "A1");
    assertThat(take(lane, 1)).containsExactly("A1");
    put(lane, 2 * QUANTUM - 10, "A2");
    put(lane, QUANTUM, "B1", "B2");
    assertThat(drain(lane)).containsExactly("B1", "A2", "B2");
  }

  /** Один в полосе не ждёт ничего, какой бы длины сообщение ни было. */
  @Test
  void aLoneSenderNeverWaits() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 100 * QUANTUM + 7, "A1", "A2");
    put(lane, 10, "A3");
    assertThat(drain(lane)).containsExactly("A1", "A2", "A3");
  }

  /** Короткое ждёт по ходу от каждого, а не по целому сообщению, сколько бы длинных ни стояло. */
  @Test
  void shortMessagesDoNotWaitForLongOnes() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 5 * QUANTUM, "A1", "B1", "C1", "D1", "E1", "F1");
    put(lane, 100, "K1");
    assertThat(take(lane, 1)).containsExactly("K1");
    put(lane, 100, "K2");
    assertThat(take(lane, 1)).containsExactly("K2");
    assertThat(drain(lane)).containsExactly("A1", "B1", "C1", "D1", "E1", "F1");
  }

  /** Считается то, что ждёт, — у отправителя и во всей полосе. */
  @Test
  void whatWaitsIsCounted() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 10, "A1", "B1");
    put(lane, 7, "A2");
    assertThat(lane.bytes()).isEqualTo(27);
    assertThat(lane.senders()).isEqualTo(2);
    assertThat(take(lane, 1)).containsExactly("A1");
    assertThat(lane.bytes()).isEqualTo(17);
    assertThat(lane.senders()).isEqualTo(2);
    assertThat(take(lane, 1)).containsExactly("A2");
    assertThat(lane.bytes()).isEqualTo(10);
    assertThat(lane.senders()).as("у кого ничего не ждёт, того здесь нет").isEqualTo(1);
  }

  /** Лишнее теряет тот, кто шлёт лишнее; ушло одно — место освободилось для одного. */
  @Test
  void aSenderHasItsOwnLimit() {
    var lane = new RelayLane(10, PLENTY);
    put(lane, 5, "A1", "A2");
    assertThat(lane.offer("A", "a", false)).as("сверх предела").isEqualTo(DROPPED);
    put(lane, 10, "B1");
    assertThat(lane.bytes()).isEqualTo(20);
    assertThat(take(lane, 1)).containsExactly("A1");
    assertThat(lane.offer("A", text("A3", 6), false)).as("на знак больше места").isEqualTo(DROPPED);
    put(lane, 5, "A4");
    assertThat(drain(lane)).containsExactly("A2", "A4", "B1");
  }

  /** Длиннее предела отправителя не проходит и первое: длину сообщения ограничивает его вид. */
  @Test
  void aMessageLongerThanTheLimitLeavesNoTrace() {
    var lane = new RelayLane(10, PLENTY);
    assertThat(lane.offer("A", text("A1", 11), false)).isEqualTo(DROPPED);
    assertThat(lane.senders()).isZero();
    assertThat(lane.bytes()).isZero();
  }

  /** Принято, а чтобы нашлось место, потеряно столько чужих. */
  static Outbox.Relayed displacing(int count) {
    return new Outbox.Relayed(Outbox.Relayed.Outcome.QUEUED, count);
  }

  /**
   * Полоса полна поровну — теряет тот, кто пришёл сверх своей доли; место есть — не теряет никто.
   */
  @Test
  void aFullLaneIsSharedEqually() {
    var lane = new RelayLane(10, 25);
    put(lane, 10, "A1", "B1");
    assertThat(lane.offer("C", text("C1", 5), false)).as("ровно предел полосы").isEqualTo(QUEUED);
    assertThat(lane.offer("C", text("C2", 5), false))
        .as("станет не меньше других")
        .isEqualTo(DROPPED);
    assertThat(lane.bytes()).isEqualTo(25);
    assertThat(lane.senders()).isEqualTo(3);
    assertThat(drain(lane)).containsExactly("A1", "B1", "C1");
  }

  /** При переполнении теряет тот, от кого ждёт больше всех, — и своё новейшее. */
  @Test
  void theOneWithTheMostLosesItsNewest() {
    var lane = new RelayLane(100, 60);
    put(lane, 10, "A1", "A2", "B1", "B2", "B3");
    put(lane, 9, "C1");
    assertThat(lane.offer("D", "D", false)).isEqualTo(QUEUED);
    assertThat(lane.offer("D", text("D2", 5), false)).isEqualTo(displacing(1));
    assertThat(lane.bytes("A")).isEqualTo(20);
    assertThat(lane.bytes("B")).as("новейшее потеряно").isEqualTo(20);
    assertThat(lane.bytes()).isEqualTo(55);
    assertThat(drain(lane)).containsExactly("A1", "A2", "B1", "B2", "C1", "D", "D2");
  }

  /** Новичок получает место в полной полосе, а его сосед по кругу своё сохраняет. */
  @Test
  void aNewcomerFindsRoomInAFullLane() {
    var lane = new RelayLane(100, 100);
    put(lane, 20, "A1", "A2", "A3", "A4");
    put(lane, 20, "B1");
    assertThat(lane.offer("C", text("C1", 20), false)).isEqualTo(displacing(1));
    assertThat(lane.bytes()).isEqualTo(100);
    assertThat(drain(lane)).containsExactly("A1", "A2", "A3", "B1", "C1");
  }

  /** Одно пришедшее теснит столько, сколько нужно, — у кого больше всех на каждом шаге. */
  @Test
  void severalAreDisplacedByOne() {
    var lane = new RelayLane(100, 100);
    put(lane, 10, "A1", "A2", "A3", "A4", "A5", "A6");
    put(lane, 10, "B1", "B2", "B3", "B4");
    assertThat(lane.offer("C", text("C1", 25), false)).isEqualTo(displacing(3));
    assertThat(lane.bytes("A")).isEqualTo(30);
    assertThat(lane.bytes("B")).isEqualTo(40);
    assertThat(lane.bytes("C")).isEqualTo(25);
    assertThat(lane.offer("C", text("C2", 5), false)).as("место осталось").isEqualTo(QUEUED);
    assertThat(drain(lane)).containsExactly("A1", "A2", "A3", "B1", "B2", "B3", "B4", "C1", "C2");
  }

  /**
   * Сначала решение, потом потери: излишков чужих не хватает на недостающее — теряется пришедшее, и
   * не вытеснен никто. На знак больше излишка — и место нашлось.
   */
  @Test
  void nobodyIsDisplacedInVain() {
    var lane = new RelayLane(100, 100);
    put(lane, 31, "A1");
    put(lane, 39, "B1");
    put(lane, 30, "C1");
    // Больше тридцати ждёт у двоих: излишков — десять знаков, недостаёт тридцати.
    assertThat(lane.offer("D", text("D1", 30), false)).isEqualTo(DROPPED);
    assertThat(lane.bytes()).isEqualTo(100);
    assertThat(drain(lane)).containsExactly("A1", "B1", "C1");

    // У A сверх двадцати одного — девятнадцать: столько недостающих излишек покрывает, двадцать —
    // нет.
    for (var total : List.of(42, 41)) {
      lane = new RelayLane(100, total);
      put(lane, 1, "A", "A", "A");
      put(lane, 37, "A4");
      assertThat(lane.offer("C", text("C1", 21), false))
          .as("полоса на %d", total)
          .isEqualTo(total == 42 ? displacing(1) : DROPPED);
      assertThat(lane.bytes("A")).isEqualTo(total == 42 ? 3 : 40);
    }
  }

  /** Своё сверх предела отправителя чужого не теснит. */
  @Test
  void aSenderOverItsOwnLimitDisplacesNobody() {
    var lane = new RelayLane(50, 100);
    put(lane, 50, "A1");
    put(lane, 25, "B1", "B2");
    assertThat(lane.offer("B", "b", false)).isEqualTo(DROPPED);
    assertThat(lane.bytes()).isEqualTo(100);
    assertThat(lane.offer("C", text("C1", 51), false)).isEqualTo(DROPPED);
    assertThat(lane.bytes()).isEqualTo(100);
  }

  /** Вытеснено всё, что ждало, — отправителя в круге нет, даже если ход был его. */
  @Test
  void anEmptiedQueueLeavesTheRound() {
    var lane = new RelayLane(100, 100);
    put(lane, 10, "A1");
    put(lane, 60, "A2");
    put(lane, 10, "B1", "C1");
    assertThat(take(lane, 1)).as("ход — у A").containsExactly("A1");
    assertThat(lane.offer("D", text("D1", 30), false)).isEqualTo(displacing(1));
    assertThat(lane.senders()).isEqualTo(3);
    assertThat(lane.bytes("A")).isZero();
    // Вернувшись, он встаёт в конец круга, как всякий новый.
    put(lane, 10, "A3");
    assertThat(drain(lane)).containsExactly("B1", "C1", "D1", "A3");
  }

  /** Сообщение длиннее самой полосы не вытесняет никого — и никого не ждёт. */
  @Test
  void aMessageLongerThanTheLaneIsLost() {
    var lane = new RelayLane(100, 50);
    assertThat(lane.offer("A", text("A1", 51), false)).isEqualTo(DROPPED);
    put(lane, 50, "B1");
    assertThat(lane.offer("A", text("A1", 51), false)).isEqualTo(DROPPED);
    assertThat(drain(lane)).containsExactly("B1");
  }

  /** Положить отметку: важна только последняя. */
  static Outbox.Relayed mark(RelayLane lane, String name, int length) {
    return lane.offer(name.substring(0, 1), text(name, length), true);
  }

  /** Новая отметка заменяет ждущую: у отправителя их не больше одной, и чужих она не трогает. */
  @Test
  void aMarkReplacesTheOneThatWaits() {
    var lane = new RelayLane(PLENTY, PLENTY);
    assertThat(mark(lane, "Am1", 200)).isEqualTo(QUEUED);
    assertThat(mark(lane, "Bm1", 100)).isEqualTo(QUEUED);
    assertThat(mark(lane, "Am2", 150)).as("заменённая — не потеря").isEqualTo(QUEUED);
    assertThat(lane.bytes("A")).as("знаки прежней возвращены").isEqualTo(150);
    assertThat(lane.bytes()).isEqualTo(250);
    assertThat(lane.senders()).isEqualTo(2);
    assertThat(drain(lane)).containsExactly("Am2", "Bm1");
    assertThat(mark(lane, "Am3", 10)).as("ушедшей заменять нечего").isEqualTo(QUEUED);
    assertThat(drain(lane)).containsExactly("Am3");
  }

  /**
   * Отметка не обгоняет того, что её отправитель послал раньше, а обычных сообщений не заменяет.
   */
  @Test
  void aMarkStaysBehindWhatWasSentBefore() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, 10, "A1");
    mark(lane, "Am1", 10);
    put(lane, 10, "A2");
    mark(lane, "Am2", 10);
    put(lane, 10, "A3");
    assertThat(lane.bytes()).isEqualTo(40);
    assertThat(drain(lane)).containsExactly("A1", "A2", "Am2", "A3");
  }

  /** Заменяется отметка, а не сообщение с тем же текстом. */
  @Test
  void aMarkIsToldFromAMessageWithTheSameText() {
    var lane = new RelayLane(PLENTY, PLENTY);
    mark(lane, "A1", 10);
    put(lane, 10, "A2", "A1");
    mark(lane, "A3", 10);
    assertThat(drain(lane)).containsExactly("A2", "A1", "A3");
  }

  /**
   * Кто обновляет отметку, места в круге не теряет, даже если больше у него ничего не ждёт: иначе
   * частые отметки отодвигали бы сами себя.
   */
  @Test
  void aRenewedMarkKeepsItsPlaceInTheRound() {
    var lane = new RelayLane(PLENTY, PLENTY);
    put(lane, QUANTUM, "B1", "B2");
    mark(lane, "Am1", 10);
    put(lane, QUANTUM, "C1", "C2");
    assertThat(take(lane, 1)).containsExactly("B1");
    mark(lane, "Am2", 10);
    assertThat(drain(lane)).containsExactly("Am2", "C1", "B2", "C2");
  }

  /** Пределы у отметки те же; прежняя снята раньше, чем новую примеряют к ним. */
  @Test
  void aMarkObeysTheLimits() {
    var lane = new RelayLane(100, 150);
    put(lane, 80, "A1");
    assertThat(mark(lane, "Am1", 21)).as("предел отправителя").isEqualTo(DROPPED);
    assertThat(mark(lane, "Am2", 20)).as("ровно предел").isEqualTo(QUEUED);
    assertThat(mark(lane, "Am3", 20)).as("на месте прежней").isEqualTo(QUEUED);
    put(lane, 50, "B1");
    assertThat(mark(lane, "Am4", 21)).isEqualTo(DROPPED);
    assertThat(lane.bytes("A")).as("прежней уже нет").isEqualTo(80);
    assertThat(drain(lane)).containsExactly("A1", "B1");
    // Кроме отметки, ничего не ждало, и новую не взяли — отправителя в полосе нет.
    mark(lane, "Am5", 20);
    assertThat(mark(lane, "Am6", 101)).isEqualTo(DROPPED);
    assertThat(lane.senders()).isZero();
    assertThat(lane.bytes()).isZero();
  }

  /** При переполнении отметка вытесняет и вытесняется, как всякое сообщение. */
  @Test
  void aMarkSharesTheFullLane() {
    var lane = new RelayLane(100, 100);
    put(lane, 50, "A1");
    mark(lane, "Am1", 20);
    put(lane, 30, "B1");
    assertThat(mark(lane, "Cm1", 10)).isEqualTo(displacing(1));
    assertThat(lane.bytes("A")).as("новейшее — отметка").isEqualTo(50);
    assertThat(drain(lane)).containsExactly("A1", "B1", "Cm1");
  }

  /**
   * Что обещано: ни пришедшее, ни вытесненное не теряется, пока у его отправителя ждёт не больше
   * доли — всей полосы на число ждущих отправителей, — и не больше его собственного предела.
   *
   * <p>Шаги случайные, но всегда одни и те же. Кто и сколько потерял, видно снаружи: по тому, у
   * кого убыло. Поэтому проверка не знает, как полоса выбирает, — только что из этого вышло.
   */
  @ParameterizedTest
  @ValueSource(longs = {1, 2, 3, 4, 5, 6})
  void nobodyWithinTheirShareLosesAnything(long seed) {
    var random = new Random(seed);
    int perSender = 60_000;
    int total = 200_000 + random.nextInt(200_000);
    int senders = 4 + random.nextInt(60);
    var lane = new RelayLane(perSender, total);
    var model = new LinkedHashMap<String, ArrayDeque<String>>();
    int dropped = 0, displaced = 0, several = 0;
    for (int step = 0; step < 20_000; step++) {
      // Отправляют чаще, чем уходит, но не всегда: полоса то полна, то пустеет.
      if (random.nextInt(100) < (step / 2_000 % 4 == 3 ? 80 : 40)) {
        var text = lane.poll();
        if (text == null) assertThat(model).isEmpty();
        else {
          var sender = text.substring(0, text.indexOf('/'));
          assertThat(model.get(sender).removeFirst()).as("порядок отправителя").isSameAs(text);
          if (model.get(sender).isEmpty()) model.remove(sender);
        }
      } else {
        int who = random.nextInt(senders);
        var sender = "S" + who;
        boolean latest = random.nextInt(8) == 0;
        // Длинными шлёт меньшинство: у всех одинаковых излишков не бывает.
        int length =
            latest
                ? 100 + random.nextInt(170)
                : who % 4 == 0 ? 5_000 + random.nextInt(17_000) : 100 + random.nextInt(3_200);
        var text = sender + "/" + step + (latest ? MARK : "/") + "x".repeat(length);
        int waiting = lane.senders() + (model.containsKey(sender) ? 0 : 1);
        // Прежняя отметка снята раньше всего остального, и потерей это не считается.
        var own = model.computeIfAbsent(sender, _ -> new ArrayDeque<>());
        if (latest) own.removeIf(one -> one.contains(MARK));
        long held = chars(own) + text.length();
        long all = model.values().stream().mapToLong(RelayLaneTest::chars).sum() + text.length();
        var relayed = lane.offer(sender, text, latest);
        if (relayed.outcome() == Outbox.Relayed.Outcome.QUEUED) own.addLast(text);
        int lost = 0;
        // Сколько ждало у каждого, кто терял, перед последней его потерей.
        var losers = new ArrayList<Long>();
        for (var one : List.copyOf(model.keySet())) {
          var texts = model.get(one);
          long was = 0;
          while (chars(texts) > lane.bytes(one)) {
            was = chars(texts);
            assertThat(was).as("вытеснен сверх доли").isGreaterThan(total / waiting);
            assertThat(was).as("у него больше, чем у пришедшего").isGreaterThan(held);
            texts.removeLast();
            lost++;
          }
          if (was > 0) losers.add(was);
          if (texts.isEmpty()) model.remove(one);
        }
        long most = model.values().stream().mapToLong(RelayLaneTest::chars).max().orElse(0);
        assertThat(losers).as("терял тот, у кого больше всех").allMatch(was -> was >= most);
        assertThat(relayed.displaced()).as("вытеснено").isEqualTo(lost);
        if (relayed.outcome() == Outbox.Relayed.Outcome.DROPPED) {
          assertThat(lost).as("потеряно напрасно").isZero();
          assertThat(held)
              .as("потеряно сверх доли")
              .isGreaterThan(Math.min(perSender, total / waiting));
          dropped++;
        } else {
          if (all <= total) assertThat(lost).as("место было").isZero();
        }
        displaced += lost;
        if (lost > 1) several++;
      }
      assertThat(lane.senders()).isEqualTo(model.size());
      assertThat(lane.bytes())
          .isEqualTo(model.values().stream().mapToLong(RelayLaneTest::chars).sum())
          .isLessThanOrEqualTo(total);
      for (var one : model.entrySet())
        assertThat(lane.bytes(one.getKey()))
            .isEqualTo(chars(one.getValue()))
            .isLessThanOrEqualTo(perSender);
    }
    assertThat(dropped).as("терялось и пришедшее").isPositive();
    assertThat(displaced).as("и ждавшее").isPositive();
    assertThat(several).as("и по нескольку сразу").isPositive();
  }

  /** Так в проверке на случайных шагах помечены отметки. */
  static final String MARK = "/отметка/";

  static long chars(Collection<String> texts) {
    return texts.stream().mapToLong(String::length).sum();
  }

  /** Пределы меньше нуля — полосы нет: не помещается и пустое. */
  @Test
  void aLaneOfNegativeSizeTakesNothing() {
    var lane = new RelayLane(-1, -1);
    assertThat(lane.offer("A", "", false)).isEqualTo(DROPPED);
    assertThat(lane.offer("A", "a", false)).isEqualTo(DROPPED);
    assertThat(lane.senders()).isZero();
  }

  @Test
  void aClearedLaneStartsAnew() {
    var lane = new RelayLane(10, 20);
    put(lane, 10, "A1", "B1");
    lane.clear();
    assertThat(lane.bytes()).isZero();
    assertThat(lane.senders()).isZero();
    assertThat(lane.poll()).isNull();
    put(lane, 10, "B2", "A2");
    assertThat(drain(lane)).containsExactly("B2", "A2");
  }
}
