package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atMost;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.media.NodeHealth;
import dev.mikki.stream.nodes.LossReports;
import dev.mikki.stream.nodes.MediaNode;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Heartbeat;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

/**
 * Отказ узла по двум признакам (R200 §5, Р-105): промахи опроса раз в 2 с и жалобы людей. Время в
 * тестах — явное; опрос «не ответил» = {@code null} через 1 с после начала опроса.
 *
 * <p>Пороги — по числу промахов и по времени молчания вместе (05.12.2026): тесты двигают часы так,
 * чтобы выполнялись оба. Возобновление ядра после простоя задаёт тест ({@link #resumed}).
 */
@ExtendWith(OutputCaptureExtension.class)
class NodeHealthTest {
  final MediaNodes nodes = mock(MediaNodes.class);
  final MediaService media = mock(MediaService.class);

  /**
   * Жалобы без слушателя. В работе {@code NodeHealth} подписывается на них и оценивает узел сразу,
   * в своём потоке ({@code onReport}); здесь оценку зовёт сам тест, со своим временем ({@code
   * reassess}). С подпиской каждая жалоба теста пускала фоновый поток, который звал подменный
   * реестр узлов ({@code nodes.all()}) вперемешку с тестом, — и попадал между {@code when(...)} и
   * {@code thenReturn(...)}: Mockito помнит последний вызов подмены один на все потоки, и заготовка
   * ответа {@code isDown} ложилась на {@code all()} ({@code WrongTypeOfReturnValue}: «Boolean
   * cannot be returned by all()»). В одиночном прогоне поток успевал раньше, в полном — нет: тест
   * падал в двух прогонах из трёх.
   */
  final LossReports losses =
      new LossReports() {
        @Override
        public void subscribe(Consumer<String> listener) {}
      };

  final SimpleMeterRegistry registry = new SimpleMeterRegistry();
  final AtomicLong now = new AtomicLong();
  final Clock clock = mock(Clock.class);

  /** Когда ядро в последний раз снова пошло; {@code MIN_VALUE} — простоя не было. */
  final AtomicLong resumed = new AtomicLong(Long.MIN_VALUE);

  final Heartbeat heartbeat =
      new Heartbeat(now::get, () -> now.get() * 1_000_000L, 0) {
        @Override
        public long stampedResumeAt(long at) {
          return Math.min(resumed.get(), at);
        }
      };

  final NodeHealth health;
  final MediaNode hel =
      new MediaNode(
          "hel",
          false,
          Map.of(),
          "wss://rtc-hel",
          "https://hel",
          null,
          "http://127.0.0.1:21000",
          true);

  NodeHealthTest() {
    when(clock.millis()).thenAnswer(_ -> now.get());
    health =
        new NodeHealth(nodes, mock(MediaGateway.class), media, losses, registry, clock, heartbeat);
  }

  final MediaGateway.NodeStats ok = new MediaGateway.NodeStats(1, 4);
  final MediaService.People four = people(Set.of("a", "b", "c", "d"), Set.of());

  static MediaService.People people(Set<String> connected, Set<String> recovering) {
    return new MediaService.People(connected, recovering);
  }

  /** Промах опроса в момент {@code at}: начался за секунду до — таймаут вызова. */
  void miss(long at) {
    now.set(at);
    health.observe(hel, (MediaGateway.NodeStats) null, at);
  }

  void answer(long at) {
    now.set(at);
    health.observe(hel, ok, at);
  }

  double gauge(String name) {
    return registry.get(name).tag("node", "hel").gauge().value();
  }

  @Test
  void ruleA_missesAndHalfThePeopleLosingMediaMoveTheRoomsAfterSixSecondsOfSilence() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    // SFU остановился в t≈0,5. Опросы в 2, 4 и 6 с не отвечают (промахи в 3, 5 и 7 с).
    miss(3000);
    verify(nodes, never()).unreachable("hel", true);
    // Два промаха, но молчанию 2 с — ещё не «недоступен».
    miss(5000);
    verify(nodes, never()).unreachable("hel", true);
    miss(7000);
    // Молчание 4 с, жалоб нет — пока только «недоступен»: новых встреч нет, идущие не трогаются.
    verify(nodes).unreachable("hel", true);
    verify(media, never()).evacuate("hel");
    assertThat(gauge("cord.node.up")).isEqualTo(1);
    assertThat(gauge("cord.node.reachable")).isEqualTo(0);
    // Один из четырёх заметил молчание (media.stall ≈ 5 с) — четверть, не половина.
    losses.lost("hel", "a", 7200);
    health.reassess(hel, 7200);
    verify(media, never()).evacuate("hel");
    // Второй — половина, но полосе промахов 4,6 с: моложе DEAD_WITH_PEOPLE_AFTER_MS — не мёртв.
    losses.lost("hel", "b", 7600);
    health.reassess(hel, 7600);
    verify(media, never()).evacuate("hel");
    // Следующий промах — 6 с молчания и кворум жалоб: узел мёртв.
    miss(9000);
    verify(nodes).down("hel", true);
    verify(media, times(1)).evacuate("hel");
    assertThat(gauge("cord.node.up")).isEqualTo(0);
    // Отметки узла забыты вместе с его комнатами; `sweep` доселяет опоздавших на каждом проходе.
    assertThat(losses.reported("hel")).isEqualTo(0);
    when(nodes.all()).thenReturn(List.of(hel));
    when(nodes.isDown("hel")).thenReturn(true);
    health.sweep();
    verify(media, times(2)).evacuate("hel");
    // Дальнейшие промахи и жалобы смерть не повторяют.
    miss(11000);
    losses.lost("hel", "c", 11100);
    health.reassess(hel, 11100);
    verify(nodes, times(1)).down("hel", true);
    // Ожил — снова в выборе; комнаты назад не ездят (sweep живой узел не трогает).
    answer(30000);
    verify(nodes).down("hel", false);
    verify(nodes).unreachable("hel", false);
    when(nodes.isDown("hel")).thenReturn(false);
    health.sweep();
    verify(media, times(2)).evacuate("hel");
    assertThat(gauge("cord.node.up")).isEqualTo(1);
    assertThat(gauge("cord.node.reachable")).isEqualTo(1);
  }

  @Test
  void missesWithoutComplaintsAreTheBackboneNotTheNode_noRoomMoves() {
    // Магистраль через фильтр A легла на полминуты, SFU узла и его люди в порядке.
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    for (long at = 3000; at <= 31000; at += 2000) miss(at);
    verify(nodes).unreachable("hel", true);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
    assertThat(gauge("cord.node.up")).isEqualTo(1);
    assertThat(gauge("cord.node.reachable")).isEqualTo(0);
    // Магистраль вернулась — узел снова принимает встречи.
    answer(33000);
    verify(nodes).unreachable("hel", false);
    verify(nodes, never()).down("hel", false);
    assertThat(gauge("cord.node.reachable")).isEqualTo(1);
  }

  @Test
  void aHostStallOfTwoToFourSecondsIsNotAnOutageEvenWithOneComplaint() {
    // Хост B замер на 3 с: один промах (следующий опрос уже ответил), один человек успел
    // пожаловаться.
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    miss(3000);
    losses.lost("hel", "a", 3500);
    health.reassess(hel, 3500);
    answer(5000);
    verify(nodes, never()).unreachable("hel", true);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  @Test
  void ruleB_twentySecondsOfSilenceWithNobodyConnectedRetireTheNode() {
    when(media.onNode("hel")).thenReturn(MediaService.People.NONE);
    answer(0);
    miss(3000);
    miss(5000);
    miss(7000);
    verify(nodes).unreachable("hel", true);
    // Четыре промаха — уже не повод: пустой узел мёртв после 20 с молчания.
    for (long at = 9000; at <= 21000; at += 2000) miss(at);
    verify(media, never()).evacuate("hel");
    miss(23000);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void ruleC_peopleStuckWithoutMediaForTwentySecondsWhileTheNodeAnswersMoveAway() {
    // UDP и 443 к узлу режут у провайдера: магистраль отвечает, люди без медиа и не возвращаются —
    // SDK троих из четырёх переподключается (RECOVERING).
    when(media.onNode("hel")).thenReturn(people(Set.of("d"), Set.of("a", "b", "c")));
    answer(0);
    losses.lost("hel", "a", 1000);
    losses.lost("hel", "b", 1500);
    losses.lost("hel", "c", 2000);
    for (long at = 2000; at <= 20000; at += 2000) answer(at);
    verify(media, never()).evacuate("hel");
    answer(21500);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
    verify(nodes, never()).unreachable("hel", true);
  }

  @Test
  void ruleCReadsTheRoomsOnlyWhenTwoMarksAreOldEnoughToDecide() {
    when(media.onNode("hel")).thenReturn(people(Set.of("c", "d"), Set.of("a", "b")));
    answer(0);
    // Один в беде долго, второй — недавно: правилу C решать нечего, снимки комнат не читаются.
    losses.lost("hel", "a", 1000);
    losses.lost("hel", "b", 12000);
    for (long at = 2000; at <= 30000; at += 2000) answer(at);
    verify(media, never()).onNode("hel");
    // Оба в беде дольше 20 с — читается и решается.
    answer(32000);
    verify(media).onNode("hel");
    verify(nodes).down("hel", true);
  }

  @Test
  void complaintsAloneAreSomeonesWifiNotTheNode() {
    when(media.onNode("hel")).thenReturn(people(Set.of("d"), Set.of("a", "b", "c")));
    answer(0);
    losses.lost("hel", "a", 1000);
    losses.lost("hel", "b", 1200);
    losses.lost("hel", "c", 1400);
    health.reassess(hel, 1400);
    for (long at = 2000; at <= 18000; at += 2000) answer(at);
    verify(media, never()).evacuate("hel");
    // Вернулись раньше 20 с — никакого правила C.
    losses.restored("a");
    losses.restored("b");
    when(media.onNode("hel")).thenReturn(people(Set.of("a", "b", "d"), Set.of("c")));
    answer(22000);
    answer(40000);
    verify(media, never()).evacuate("hel");
    verify(nodes, never()).down("hel", true);
  }

  @Test
  void peopleWhoLeftTheRoomDoNotCountAsComplaints() {
    // Жаловались трое, но двое уже вышли: из оставшихся троих в беде один — не половина.
    when(media.onNode("hel")).thenReturn(people(Set.of("c", "d", "e"), Set.of()));
    answer(0);
    losses.lost("hel", "a", 500);
    losses.lost("hel", "b", 600);
    losses.lost("hel", "c", 700);
    for (long at = 3000; at <= 9000; at += 2000) miss(at);
    verify(media, never()).evacuate("hel");
    losses.lost("hel", "d", 9100);
    health.reassess(hel, 9100);
    verify(media).evacuate("hel");
  }

  // ——— Один жалобщик узел не двигает (§5.5) ———

  @Test
  void oneOfOne_theOnlyPersonLeftWithBrokenHomeInternetMovesNothing() {
    // Звонок вдвоём, собеседник ушёл; у оставшегося лёг домашний интернет — SDK переподключается.
    when(media.onNode("hel")).thenReturn(people(Set.of(), Set.of("a")));
    answer(0);
    losses.stall("hel", "a", 500);
    losses.lost("hel", "a", 4000);
    // Узел отвечает: правилу C нужны трое на узле.
    for (long at = 2000; at <= 60000; at += 2000) answer(at);
    verify(media, never()).evacuate("hel");
    // Магистраль заодно мигнула на три опроса — только «недоступен»: двоих жалобщиков нет.
    miss(63000);
    miss(65000);
    miss(67000);
    health.reassess(hel, 67100);
    verify(nodes).unreachable("hel", true);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  @Test
  void aLonePersonOnASilentNodeMovesOnlyWithFourMissesAndTheirOwnComplaint() {
    // Человек один на узле и на связи; магистраль молчит дольше, чем терпит правило B, — люди на
    // месте, их не трогают.
    when(media.onNode("hel")).thenReturn(people(Set.of("a"), Set.of()));
    answer(0);
    for (long at = 3000; at <= 31000; at += 2000) miss(at);
    verify(nodes, never()).down("hel", true);
    // Он и сам потерял медиа: судить по двоим нельзя, задеть, кроме него, некого — как пустой узел.
    losses.stall("hel", "a", 31500);
    health.reassess(hel, 31500);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void aLonePersonsComplaintNeedsTheTwentySecondsOfRuleB() {
    when(media.onNode("hel")).thenReturn(people(Set.of("a"), Set.of()));
    answer(0);
    miss(3000);
    miss(5000);
    losses.lost("hel", "a", 5500);
    health.reassess(hel, 5500);
    // Четыре промаха и жалоба единственного — мало: как пустой узел, нужно 20 с молчания.
    for (long at = 7000; at <= 21000; at += 2000) miss(at);
    verify(media, never()).evacuate("hel");
    miss(23000);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void oneOfTwo_inACallForTwoOnePersonsTroubleMovesNothingWhileBothMoveTheRoom() {
    when(media.onNode("hel")).thenReturn(people(Set.of("b"), Set.of("a")));
    answer(0);
    miss(3000);
    miss(5000);
    losses.stall("hel", "a", 5200);
    health.reassess(hel, 5200);
    miss(7000);
    miss(9000);
    losses.lost("hel", "a", 9400);
    health.reassess(hel, 9400);
    miss(11000);
    miss(13000);
    verify(nodes, never()).down("hel", true);
    // Узел снова отвечает, а «a» так и не вернулся: вдвоём правила C нет.
    for (long at = 15000; at <= 30000; at += 2000) answer(at);
    verify(media, never()).evacuate("hel");
    // «a» вернулся; потом узел умер по-настоящему: промахи и жалобы обоих — переезд.
    losses.restored("a");
    when(media.onNode("hel")).thenReturn(people(Set.of("a", "b"), Set.of()));
    for (long at = 63000; at <= 69000; at += 2000) miss(at);
    losses.stall("hel", "a", 69500);
    health.reassess(hel, 69500);
    verify(nodes, never()).down("hel", true);
    losses.stall("hel", "b", 70000);
    health.reassess(hel, 70000);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void twoOfThree_ruleAMovesTheRoomsWhenTwoOfThreeComplainDuringTheMisses() {
    when(media.onNode("hel")).thenReturn(people(Set.of("a", "b", "c"), Set.of()));
    answer(0);
    for (long at = 3000; at <= 9000; at += 2000) miss(at);
    losses.stall("hel", "a", 9200);
    health.reassess(hel, 9200);
    verify(media, never()).evacuate("hel");
    losses.stall("hel", "b", 10100);
    health.reassess(hel, 10100);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void twoOfThree_ruleCMovesTheRoomsWhenTwoOfThreeAreStuckReconnecting() {
    when(media.onNode("hel")).thenReturn(people(Set.of("c"), Set.of("a", "b")));
    answer(0);
    losses.stall("hel", "a", 1000);
    losses.lost("hel", "a", 5000);
    losses.lost("hel", "b", 1500);
    for (long at = 2000; at <= 20000; at += 2000) answer(at);
    verify(media, never()).evacuate("hel");
    // «a» в беде с подсказки в 1 с (переподключение — тот же эпизод), «b» — с 1,5 с.
    answer(21500);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void ruleCCountsOnlyPeopleReconnectingNotMarksOfPeopleBackOnline() {
    // Трое вернулись на связь, а их media.restored потерялся (клиент шлёт его без повторов):
    // отметки висят, но люди CONNECTED — это не «в беде».
    when(media.onNode("hel")).thenReturn(people(Set.of("a", "b", "c"), Set.of()));
    answer(0);
    losses.lost("hel", "a", 1000);
    losses.lost("hel", "b", 1000);
    losses.lost("hel", "c", 1000);
    for (long at = 2000; at <= 60000; at += 2000) answer(at);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  @Test
  void aForgedStallIsForgottenAndNeverAddsUpToTwoComplainers() {
    // Участник шлёт media.stall и никогда — media.restored.
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    losses.stall("hel", "a", 1000);
    for (long at = 2000; at <= 30000; at += 2000) answer(at);
    // Магистраль замолчала надолго, а «a» шлёт подсказку снова и снова — это всё равно один
    // жалобщик.
    for (long at = 33000; at <= 61000; at += 2000) {
      miss(at);
      losses.stall("hel", "a", at + 100);
      health.reassess(hel, at + 100);
    }
    // Настоящая жалоба второго — когда последняя подсказка «a» уже отжила (10 с): снова один.
    for (long at = 63000; at <= 73000; at += 2000) miss(at);
    losses.stall("hel", "b", 72000);
    health.reassess(hel, 72000);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  // ——— Правило A — только жалобы этой полосы промахов ———

  @Test
  void ruleA_oldMarksPlusABriefBackbonePauseAreOnlyUnreachable() {
    // «a» и «b» в беде давно (переподключаются или вернулись, а возврат потерялся); потом
    // магистраль замирает на 6–7 с — четыре промаха. Это «недоступен», а не мёртвый узел (§5.2).
    when(media.onNode("hel")).thenReturn(people(Set.of("c", "d"), Set.of("a", "b")));
    answer(0);
    // Отметки за 10–11 с до первого промаха: старше окна полосы, но моложе порога правила C к
    // ответу в 23 с.
    losses.lost("hel", "a", 4000);
    losses.lost("hel", "b", 4500);
    for (long at = 2000; at <= 12000; at += 2000) answer(at);
    for (long at = 15000; at <= 21000; at += 2000) miss(at);
    health.reassess(hel, 21100);
    verify(nodes).unreachable("hel", true);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
    answer(23000);
    verify(nodes).unreachable("hel", false);
    verify(nodes, never()).down("hel", true);
  }

  @Test
  void ruleA_complaintsJustBeforeTheFirstMissCountButOlderOnesDoNot() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    for (long at = 2000; at <= 10000; at += 2000) answer(at);
    // За 8 с до первого промаха — не эта беда; за 4 с — эта (клиент заметил раньше опроса).
    // media.lost, а не подсказка: подсказка за 6 с молчания успела бы отжить.
    losses.lost("hel", "a", 4000);
    losses.lost("hel", "b", 8000);
    for (long at = 12000; at <= 18000; at += 2000) miss(at);
    health.reassess(hel, 18100);
    verify(nodes, never()).down("hel", true);
    losses.stall("hel", "c", 18500);
    health.reassess(hel, 18500);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void ruleA_anEpisodeThatBeganBeforeTheMissesCountsWhenThePersonComplainsDuringThem() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    // Подсказка «a» в 1 с, промахи с 9 с; переподключение SDK «a» в 9,5 с — тот же эпизод, но
    // жалоба уже в эти промахи.
    losses.stall("hel", "a", 1000);
    for (long at = 2000; at <= 8000; at += 2000) answer(at);
    miss(9000);
    losses.lost("hel", "a", 9500);
    health.reassess(hel, 9500);
    for (long at = 11000; at <= 15000; at += 2000) miss(at);
    verify(nodes, never()).down("hel", true);
    losses.lost("hel", "b", 15200);
    health.reassess(hel, 15200);
    verify(nodes).down("hel", true);
  }

  // ——— Опрос и оценка по жалобе — в разных потоках ———

  @Test
  void anAnswerRacingADeathNeverLeavesTheNodeOutOfTheChoiceWhileItIsUp() throws Exception {
    // Оценка по жалобе уже решила «мёртв», но ещё не дописала nodes.down(true) — и в этот миг
    // соседний поток опроса получил ответ узла. Без замка ответ возвращал узел первым, смерть
    // дописывала «вне выбора» после: cord.node.up 1, а встреч на узел нет до перезапуска ядра.
    var down = new AtomicBoolean();
    var racer = new AtomicReference<Thread>();
    doAnswer(
            call -> {
              boolean isDown = call.getArgument(1);
              if (isDown) {
                var poll = Thread.ofVirtual().start(() -> health.observe(hel, ok, 10000));
                racer.set(poll);
                // С замком ответ ждёт конца смерти; без него он успел бы целиком.
                poll.join(Duration.ofMillis(500));
              }
              down.set(isDown);
              return null;
            })
        .when(nodes)
        .down(eq("hel"), anyBoolean());
    when(nodes.isDown("hel")).thenAnswer(_ -> down.get());
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    for (long at = 3000; at <= 9000; at += 2000) miss(at);
    losses.stall("hel", "a", 9200);
    losses.stall("hel", "b", 9600);
    health.reassess(hel, 9600);
    racer.get().join();
    verify(media).evacuate("hel");
    // Смерть дописана целиком, ответ пришёл после неё — узел снова в выборе, и метрика согласна.
    assertThat(gauge("cord.node.up")).isEqualTo(1);
    assertThat(down.get()).isFalse();
  }

  @Test
  void aNodeThatAnswersIsBackInTheChoiceWhateverTheChoiceThought() {
    // Что бы ни разошлось между состоянием опроса и выбором узлов — ответивший узел в выборе.
    when(nodes.isDown("hel")).thenReturn(true);
    answer(1000);
    verify(nodes).down("hel", false);
    assertThat(gauge("cord.node.up")).isEqualTo(1);
  }

  static MediaNodes.Sample sample(
      int rooms, int people, double cpu, double steal, double mbps, double memory, double disk) {
    return new MediaNodes.Sample(rooms, people, cpu, steal, mbps, memory, disk, Double.NaN);
  }

  static final double NaN = Double.NaN;

  @Test
  void peopleAndNodeExporterSharesReachTheRegistryWithTheRooms() {
    health.observe(hel, new MediaGateway.NodeStats(1, 5), 1000);
    verify(nodes).load("hel", MediaNodes.Sample.rooms(1, 5));
    assertThat(registry.get("cord.node.participants").tag("node", "hel").gauge().value())
        .isEqualTo(5);
    // Первый снимок node-exporter долей ЦП не даёт, но память и диск — уже да; второй через 5 с —
    // 50 % ЦП, 10 % steal, 8 Мбит/с.
    health.measure(hel, exporter(100, 50, 0, 0, 1000, 600, 100, 30), 1000);
    health.observe(hel, new MediaGateway.NodeStats(1, 5), 1000);
    verify(nodes).load("hel", sample(1, 5, NaN, NaN, NaN, 0.4, 0.7));
    health.measure(hel, exporter(200, 100, 10, 5_000_000, 1000, 600, 100, 30), 6000);
    health.observe(hel, new MediaGateway.NodeStats(1, 6), 6000);
    verify(nodes).load("hel", sample(1, 6, 0.5, 0.1, 8.0, 0.4, 0.7));
    // node-exporter замолчал — доли остаются сглаженными, пока молчание короткое…
    health.measure(hel, null, 11000);
    health.observe(hel, new MediaGateway.NodeStats(1, 6), 11000);
    verify(nodes, times(2)).load("hel", sample(1, 6, 0.5, 0.1, 8.0, 0.4, 0.7));
    // …и забываются, когда молчит дольше трёх опросов: нагрузка считается по людям.
    health.measure(hel, null, 26000);
    health.observe(hel, new MediaGateway.NodeStats(1, 6), 26000);
    verify(nodes).load("hel", MediaNodes.Sample.rooms(1, 6));
    // Чужой текст (не node-exporter) — как молчание.
    health.measure(hel, "<html>busy</html>", 27000);
    verify(nodes, never()).down("hel", true);
  }

  /**
   * Одиночный всплеск ЦП до 100 % — не «горячий узел»: доли сглаживаются (EWMA 0,35 раз в 2 с), и
   * до порога 70 % доходит только нагрузка, которая держится несколько опросов (Р-135).
   */
  @Test
  void aSingleCpuSpikeIsSmoothedButASustainedLoadIsNot() {
    long total = 0, idle = 0;
    long at = 0;
    for (int i = 0; i < 5; i++) {
      total += 100;
      idle += 90;
      at += 2000;
      health.measure(hel, exporter(total, idle, 0, 0, 1000, 600, 100, 30), at);
    }
    total += 100;
    at += 2000;
    health.measure(hel, exporter(total, idle, 0, 0, 1000, 600, 100, 30), at);
    health.observe(hel, new MediaGateway.NodeStats(1, 2), at);
    var spike = org.mockito.ArgumentCaptor.forClass(MediaNodes.Sample.class);
    verify(nodes).load(org.mockito.ArgumentMatchers.eq("hel"), spike.capture());
    assertThat(spike.getValue().cpu()).isBetween(0.35, 0.45);
    for (int i = 0; i < 4; i++) {
      total += 100;
      at += 2000;
      health.measure(hel, exporter(total, idle, 0, 0, 1000, 600, 100, 30), at);
    }
    health.observe(hel, new MediaGateway.NodeStats(1, 2), at);
    verify(nodes, times(2)).load(org.mockito.ArgumentMatchers.eq("hel"), spike.capture());
    assertThat(spike.getValue().cpu()).isGreaterThan(0.70);
  }

  /**
   * Память процесса SFU — из его метрик раз в 10 с; молчание дольше трёх чтений — оценка по людям.
   */
  @Test
  void theSfuMemoryComesFromItsOwnMetricsEveryTenSeconds() {
    var withMetrics =
        new MediaNode(
            "hel",
            false,
            Map.of(),
            "wss://rtc-hel",
            "https://hel",
            null,
            "http://127.0.0.1:21000",
            true,
            "FI",
            1000,
            2,
            "http://127.0.0.1:21002/metrics",
            "http://127.0.0.1:21001/metrics",
            1024);
    assertThat(health.sfuDue(hel, 0)).isFalse();
    assertThat(health.sfuDue(withMetrics, 0)).isTrue();
    assertThat(health.sfuDue(withMetrics, NodeHealth.SFU_PERIOD_MS - 1)).isFalse();
    assertThat(health.sfuDue(withMetrics, NodeHealth.SFU_PERIOD_MS)).isTrue();
    health.sfu(withMetrics, "go_goroutines 10\nprocess_resident_memory_bytes 5.24288e+08\n", 0);
    health.observe(withMetrics, new MediaGateway.NodeStats(1, 2), 0);
    verify(nodes).load("hel", new MediaNodes.Sample(1, 2, NaN, NaN, NaN, NaN, NaN, 500.0));
    health.sfu(withMetrics, null, 3 * NodeHealth.SFU_PERIOD_MS + 1);
    health.observe(withMetrics, new MediaGateway.NodeStats(1, 2), 0);
    verify(nodes).load("hel", MediaNodes.Sample.rooms(1, 2));
  }

  /**
   * Текст node-exporter: ЦП одного ядра, отдача, память хоста в МиБ (всего и доступно) и корневой
   * диск в ГиБ (размер и свободно).
   */
  static String exporter(
      double total,
      double idle,
      double steal,
      long tx,
      long memTotal,
      long memAvailable,
      long diskSize,
      long diskFree) {
    var busy = total - idle - steal;
    return """
        # HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.
        node_cpu_seconds_total{cpu="0",mode="idle"} %s
        node_cpu_seconds_total{cpu="0",mode="steal"} %s
        node_cpu_seconds_total{cpu="0",mode="user"} %s
        node_network_transmit_bytes_total{device="lo"} 99999999
        node_network_transmit_bytes_total{device="docker0"} 5555555
        node_network_transmit_bytes_total{device="eth0"} %d
        node_memory_MemAvailable_bytes %d
        node_memory_MemTotal_bytes %d
        node_filesystem_avail_bytes{device="/dev/vda1",fstype="ext4",mountpoint="/"} %d
        node_filesystem_size_bytes{device="/dev/vda1",fstype="ext4",mountpoint="/"} %d
        node_filesystem_avail_bytes{device="/dev/vda15",fstype="vfat",mountpoint="/boot/efi"} 1
        node_filesystem_size_bytes{device="/dev/vda15",fstype="vfat",mountpoint="/boot/efi"} 100
        """
        .formatted(
            idle,
            steal,
            busy,
            tx,
            memAvailable << 20,
            memTotal << 20,
            diskFree << 30,
            diskSize << 30);
  }

  @Test
  void aSingleMissIsNotAnOutage() {
    answer(1000);
    miss(3000);
    answer(5000);
    miss(7000);
    miss(9000);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  // ——— Пороги по времени: догнавшие друг друга промахи узел не убивают (05.12.2026) ———

  @Test
  void fourMissesWithinATenthOfASecondDoNotRetireAnEmptyNode() {
    // Ядро стояло, и опросы, начатые до простоя, отказали разом: четыре промаха за 100 мс.
    when(media.onNode("hel")).thenReturn(MediaService.People.NONE);
    answer(0);
    for (long at = 3000; at <= 3090; at += 30) miss(at);
    verify(nodes, never()).unreachable("hel", true);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
    // Снимки комнат до DEAD_WITH_PEOPLE_AFTER_MS не читаются: решать им пока нечего.
    verify(media, never()).onNode("hel");
  }

  @Test
  void anEmptyNodeSilentForTwentySecondsWithFourMissesIsDead() {
    when(media.onNode("hel")).thenReturn(MediaService.People.NONE);
    answer(0);
    for (long at = 3000; at <= 3090; at += 30) miss(at);
    miss(3000 + NodeHealth.DEAD_EMPTY_AFTER_MS - 1);
    verify(nodes, never()).down("hel", true);
    miss(3000 + NodeHealth.DEAD_EMPTY_AFTER_MS);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void aQuorumOfComplaintsKillsOnlyAfterSixSecondsOfSilence() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    miss(3000);
    miss(3040);
    // Через секунду после первого промаха пожаловались двое из четырёх — полосе всего секунда.
    losses.lost("hel", "a", 4000);
    losses.lost("hel", "b", 4000);
    health.reassess(hel, 4000);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
    // Те же два промаха и те же жалобы через DEAD_WITH_PEOPLE_AFTER_MS — узел мёртв.
    health.reassess(hel, 3000 + NodeHealth.DEAD_WITH_PEOPLE_AFTER_MS - 1);
    verify(nodes, never()).down("hel", true);
    health.reassess(hel, 3000 + NodeHealth.DEAD_WITH_PEOPLE_AFTER_MS);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void theOnlyPersonsComplaintRetiresTheNodeOnlyAfterTwentySeconds() {
    when(media.onNode("hel")).thenReturn(people(Set.of(), Set.of("a")));
    answer(0);
    for (long at = 3000; at <= 3090; at += 30) miss(at);
    losses.lost("hel", "a", 3500);
    health.reassess(hel, 3500);
    miss(3000 + NodeHealth.DEAD_WITH_PEOPLE_AFTER_MS);
    miss(3000 + NodeHealth.DEAD_EMPTY_AFTER_MS - 1);
    verify(nodes, never()).down("hel", true);
    miss(3000 + NodeHealth.DEAD_EMPTY_AFTER_MS);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void unreachableNeedsTwoMissesAndAStretchOfSilenceBetweenThem() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    miss(3000);
    miss(3050);
    verify(nodes, never()).unreachable("hel", true);
    assertThat(gauge("cord.node.reachable")).isEqualTo(1);
    miss(3000 + NodeHealth.UNREACHABLE_AFTER_MS - 1);
    verify(nodes, never()).unreachable("hel", true);
    miss(3000 + NodeHealth.UNREACHABLE_AFTER_MS);
    verify(nodes).unreachable("hel", true);
    assertThat(gauge("cord.node.reachable")).isEqualTo(0);
  }

  @Test
  void aMissStreakThatBeganBeforeTheCoreResumedStartsOver(CapturedOutput output) {
    when(media.onNode("hel")).thenReturn(MediaService.People.NONE);
    answer(0);
    for (long at = 3000; at <= 21000; at += 2000) miss(at);
    verify(nodes, never()).down("hel", true);
    // Ядро стояло и пошло в 23 с; вызов, начатый до простоя, отказал сразу — полоса заново, и этот
    // промах её не начинает. Без этого промах в 23 с — двенадцатый и 20 с молчания от первого (3
    // с):
    // узел был бы «мёртв».
    resumed.set(23000);
    miss(23000);
    verify(nodes, never()).down("hel", true);
    assertThat(output).containsOnlyOnce("starts over");
    // Новая полоса — с промаха в 25 с: 20 с ей исполнится только в 45 с.
    for (long at = 25000; at <= 43000; at += 2000) miss(at);
    verify(nodes, never()).down("hel", true);
    assertThat(output).containsOnlyOnce("starts over");
    miss(45000);
    verify(nodes).down("hel", true);
  }

  @Test
  void aComplaintRightAfterTheCoreResumedDoesNotJudgeByTheOldStreak() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    for (long at = 3000; at <= 9000; at += 2000) miss(at);
    verify(nodes).unreachable("hel", true);
    // Ядро стояло и пошло в 10 с; двое тут же пожаловались — но промахи до простоя не в счёт.
    resumed.set(10000);
    losses.lost("hel", "a", 10100);
    losses.lost("hel", "b", 10200);
    health.reassess(hel, 10200);
    verify(nodes, never()).down("hel", true);
    // Узел и вправду молчит: новая полоса с 12 с, через 6 с жалобы этих двоих решают.
    for (long at = 12000; at <= 16000; at += 2000) miss(at);
    verify(nodes, never()).down("hel", true);
    miss(18000);
    verify(nodes).down("hel", true);
  }

  @Test
  void aLongSilenceReadsTheRoomsOnlyAFewTimes() {
    // Магистраль молчит 30 с, люди на связи и не жалуются: снимки комнат — не на каждом опросе.
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    for (long at = 3000; at <= 31000; at += 2000) miss(at);
    verify(media, atMost(3)).onNode("hel");
    verify(nodes, never()).down("hel", true);
  }

  // ——— Окно жалоб — от начала эпизода молчания; шаг опроса молчащего узла ≈ 3 с (05.12.2026) ———

  @Test
  void complaintsSentBeforeACoreStallStillKillTheNodeAfterTheStreakRestarts() {
    // Узел умер в 0 с. Опрос молчащего узла — раз в ≈ 3 с (таймаут 1 с и пауза 2 с): промахи в 3 и
    // 6 с. Клиенты жалуются раз на эпизод: подсказка в 5 с, переподключение SDK в 8 с. Потом ядро
    // стоит с 8,5 до 20 с; вызов, начатый в 8 с, отказывает при возобновлении — полоса заново.
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    miss(3000);
    losses.stall("hel", "a", 5000);
    losses.stall("hel", "b", 5000);
    health.reassess(hel, 5000);
    miss(6000);
    losses.lost("hel", "a", 8000);
    losses.lost("hel", "b", 8000);
    health.reassess(hel, 8000);
    verify(nodes, never()).down("hel", true);
    resumed.set(20000);
    miss(20000);
    // Новая полоса — с 23 с; на 26 с ей 3 с — мало, на 29 с — 6 с и три промаха: жалобы этого
    // эпизода (до простоя) решают.
    miss(23000);
    miss(26000);
    verify(nodes, never()).down("hel", true);
    miss(29000);
    verify(nodes).down("hel", true);
    verify(media).evacuate("hel");
  }

  @Test
  void complaintsOlderThanTheEpisodeDoNotCountAfterTheStreakRestarts() {
    // Те же простой ядра и перезапуск полосы, но «a» и «b» жаловались задолго до этого эпизода.
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    losses.lost("hel", "a", 1000);
    losses.lost("hel", "b", 1500);
    for (long at = 2000; at <= 10000; at += 2000) answer(at);
    miss(13000);
    miss(16000);
    resumed.set(30000);
    miss(30000);
    for (long at = 33000; at <= 60000; at += 3000) miss(at);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  @Test
  void anAnswerEndsTheEpisode_complaintsOfTheFirstSilenceDoNotCountForTheNext() {
    when(media.onNode("hel")).thenReturn(four);
    answer(0);
    miss(3000);
    losses.lost("hel", "a", 5000);
    losses.lost("hel", "b", 5000);
    health.reassess(hel, 5000);
    miss(6000);
    // Узел ответил — эпизод кончился, хотя отметки «a» и «b» ещё живы.
    answer(8000);
    // Второе молчание с 14 с: окно жалоб с 9 с, отметки 5 с — старше.
    for (long at = 14000; at <= 26000; at += 3000) miss(at);
    verify(nodes, never()).down("hel", true);
    verify(media, never()).evacuate("hel");
  }

  @Test
  void unreachableAtTheSecondMissOfTheRealPollingCadence() {
    when(media.onNode("hel")).thenReturn(four);
    // Один промах — не «недоступен».
    answer(0);
    miss(3000);
    answer(5000);
    verify(nodes, never()).unreachable("hel", true);
    // Второй промах через ≈ 3 с после первого — уже «недоступен»: новые встречи — мимо.
    miss(8000);
    verify(nodes, never()).unreachable("hel", true);
    miss(11000);
    verify(nodes).unreachable("hel", true);
    verify(nodes, never()).down("hel", true);
  }

  // ——— Здоровье узла не смотрит на недоступность базы (06.12.2026) ———

  /** Узел с настоящим пульсом на часах теста: пульс пишется на каждом опросе. */
  final Heartbeat beat = new Heartbeat(now::get, () -> now.get() * 1_000_000L, 0);

  final NodeHealth judged =
      new NodeHealth(nodes, mock(MediaGateway.class), media, losses, registry, clock, beat);

  void missBeating(long at) {
    now.set(at);
    beat.tick();
    judged.observe(hel, (MediaGateway.NodeStats) null, at);
  }

  /**
   * Пока объявлена недоступность базы, срок восстановления держится от «сейчас» — но полосу
   * промахов узла это заново не начинает: иначе каждый промах начинал бы её снова, и мёртвый узел
   * при мигающей базе не объявлялся бы мёртвым никогда. Полосу начинает заново только отмеченное
   * возобновление ядра.
   */
  @Test
  void aDatabaseOutageDoesNotRestartTheMissStreak(CapturedOutput output) {
    when(media.onNode("hel")).thenReturn(MediaService.People.NONE);
    now.set(0);
    beat.tick();
    judged.observe(hel, ok, 0);
    beat.outage();
    for (long at = 3000; at <= 21000; at += 2000) missBeating(at);
    verify(nodes, never()).down("hel", true);
    missBeating(23000);
    verify(nodes).down("hel", true);
    assertThat(output).doesNotContain("starts over");
  }

  /**
   * Отмеченное возобновление (простой процесса или конец отказа базы) — полоса заново, как было.
   */
  @Test
  void aStampedResumeStillRestartsTheMissStreak(CapturedOutput output) {
    when(media.onNode("hel")).thenReturn(MediaService.People.NONE);
    now.set(0);
    beat.tick();
    judged.observe(hel, ok, 0);
    for (long at = 3000; at <= 21000; at += 2000) missBeating(at);
    now.set(23000);
    beat.tick();
    beat.resume(23000);
    missBeating(23000);
    verify(nodes, never()).down("hel", true);
    assertThat(output).containsOnlyOnce("starts over");
    for (long at = 25000; at <= 43000; at += 2000) missBeating(at);
    verify(nodes, never()).down("hel", true);
    missBeating(45000);
    verify(nodes).down("hel", true);
  }
}
