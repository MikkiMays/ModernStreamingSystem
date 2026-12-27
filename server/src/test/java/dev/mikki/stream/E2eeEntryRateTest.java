package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.Abuse;
import dev.mikki.stream.config.StreamProperties.E2ee;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import io.micrometer.core.instrument.MeterRegistry;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.convention.TestBean;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Предел входов с одного адреса в одну шифрованную встречу (Р-189): сначала запас на час — два
 * полных состава, — потом темп в минуту. Отказ — только когда исчерпаны оба.
 *
 * <p>Часы счётчиков и встречи — одни и подставные. Встреча здесь на троих, а темп меньше запаса:
 * видно, какое из двух окон держит. Вошедший сразу выходит, чтобы место было свободно всегда.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:entryrate;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.abuse.per-ip.admissions=off",
      "stream.abuse.per-ip.e2ee-entries=4 per minute",
      "stream.max-participants=3"
    })
@ActiveProfiles("local")
class E2eeEntryRateTest {
  /** Запас на час: два полных состава встречи на троих. */
  static final int SPARE = 6;

  static final int PACE = 4;

  /** Столько входов подряд считаются неограниченными. */
  static final int MANY = 3 * (SPARE + PACE);

  static final AtomicLong NOW = new AtomicLong(System.currentTimeMillis());
  static final Set<String> ABLE = Set.of(ClientCaps.E2EE1);
  static final RoomService.Look TELEGRAM = new RoomService.Look("telegram", null);

  @Autowired RoomService rooms;
  @Autowired JdbcClient jdbc;
  @Autowired MeterRegistry registry;
  @Autowired WebApplicationContext web;
  @TestBean RateLimits limits;
  @MockitoSpyBean StreamProperties config;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;

  static RateLimits limits() {
    return spy(RateLimits.inMemory(NOW::get));
  }

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> NOW.get());
    doReturn(E2ee.OPTIN).when(config).e2ee();
  }

  // Люди и встречи ------------------------------------------------------------------------------

  static String fresh() {
    return AbuseLimitsTest.fresh();
  }

  static Entrant from(String address) {
    return Entrant.UNKNOWN.from(address).able(ABLE);
  }

  static Entrant person() {
    return new Entrant(Secrets.hash("человек " + UUID.randomUUID()), null).able(ABLE);
  }

  static Rejoin named() {
    return new Rejoin(UUID.randomUUID(), "Борис");
  }

  Admission meeting(boolean encrypted, boolean approval) {
    var host =
        rooms.create(
            new Create(
                UUID.randomUUID(), "Планёрка", "Анна", approval, null, null, null, null, encrypted),
            from(fresh()));
    assertThat(rooms.read(host.roomId()).encrypted()).isEqualTo(encrypted);
    return host;
  }

  Admission meeting() {
    return meeting(true, false);
  }

  /** Встреча беседы Telegram: режим решает флаг. */
  Admission placeMeeting() {
    doReturn(E2ee.DEFAULT).when(config).e2ee();
    var host =
        rooms.createByIdentity(
            new Create(UUID.randomUUID(), "Встреча беседы", "Анна", false), TELEGRAM, person());
    assertThat(rooms.read(host.roomId()).encrypted()).isTrue();
    return host;
  }

  Join invited(Admission host) {
    return new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Борис");
  }

  Admission enter(Admission host, Entrant who) {
    return rooms.join(host.roomId(), invited(host), who);
  }

  Admission leave(Admission who) {
    rooms.command(
        who.roomId(), who.credential(), new Command(UUID.randomUUID(), "leave", null, null, 0));
    return who;
  }

  void visit(Admission host, Entrant who) {
    leave(enter(host, who));
  }

  void approval(Admission host, boolean required) {
    rooms.roomSettings(host.roomId(), host.credential(), new RoomSettings("Планёрка", required));
  }

  RoomState.Status statusOf(Admission who) {
    return rooms.read(who.roomId()).members.get(who.participantId()).status;
  }

  static void later(Duration time) {
    NOW.addAndGet(time.toMillis() + 1);
  }

  /** Сколько входов подряд, в один миг, приняли до первого отказа; без отказа — {@link #MANY}. */
  static int passed(Runnable visit) {
    for (int i = 0; i < MANY; i++) {
      var thrown = catchThrowable(visit::run);
      if (thrown == null) continue;
      assertThat(thrown)
          .isInstanceOfSatisfying(
              Problem.class,
              refusal -> {
                assertThat(refusal.code()).isEqualTo("ENTRY_RATE");
                assertThat(refusal.status()).isEqualTo(429);
              });
      return i;
    }
    return MANY;
  }

  int passed(Admission host, Entrant who) {
    return passed(() -> visit(host, who));
  }

  /** Сколько входов засчитано: в запас и в темп. */
  List<Long> counted(Admission host, String from) {
    var key = host.roomId() + ":" + from;
    return List.of(
        limits.count("e2ee-entry-spare:" + key, new Rate(SPARE, Duration.ofHours(1))),
        limits.count("e2ee-entry:" + key, Rate.perMinute(PACE)));
  }

  void pace(Rate rate) {
    var abuse = config.abuse();
    var ip = abuse.perIp();
    var changed =
        new Abuse.PerIp(
            ip.roomsCreated(),
            ip.openRooms(),
            ip.admissions(),
            ip.codeJoins(),
            ip.codeMisses(),
            ip.sockets(),
            ip.socketOpens(),
            ip.passwordMisses(),
            ip.signaling(),
            ip.uploads(),
            ip.waitingPerRoom(),
            ip.chatMessages(),
            rate);
    doReturn(
            new Abuse(
                abuse.humanCheck(),
                abuse.proofCost(),
                changed,
                abuse.perProfile(),
                abuse.perMember(),
                abuse.server(),
                abuse.blocks()))
        .when(config)
        .abuse();
  }

  // Два окна ------------------------------------------------------------------------------------

  /** Офис за одним адресом входит и возвращается целиком, как бы быстро это ни случилось. */
  @Test
  void theSpareEntriesDoNotLookAtThePace() {
    assertThat(passed(meeting(), from(fresh()))).isEqualTo(SPARE);
  }

  /** Запас кончился — действует темп; прошёл час с первого входа — запас снова есть. */
  @Test
  void thePaceHoldsOnceTheSpareIsGone() {
    var host = meeting();
    var who = from(fresh());
    for (int i = 0; i < SPARE - 1; i++) {
      if (i == PACE - 1) later(Duration.ofMinutes(1));
      visit(host, who);
    }
    // За минуту их было SPARE - PACE: последний вход запаса — и дальше, пока не наберётся темп.
    assertThat(passed(host, who)).isEqualTo(PACE - (SPARE - PACE));
    for (int minute = 0; minute < 3; minute++) {
      later(Duration.ofMinutes(1));
      assertThat(passed(host, who)).as("за минуту — ровно темп").isEqualTo(PACE);
    }
    later(Duration.ofMinutes(50));
    assertThat(passed(host, who)).as("час ещё не прошёл").isEqualTo(PACE);
    later(Duration.ofMinutes(10));
    assertThat(passed(host, who)).as("час прошёл").isEqualTo(SPARE);
  }

  /**
   * Отклонённый вход никуда не идёт: ждать после десятка попыток — столько же, сколько и после
   * одной.
   */
  @Test
  void aRefusedEntryIsNotCounted() {
    var host = meeting();
    var address = fresh();
    assertThat(passed(host, from(address))).isEqualTo(SPARE);
    assertThat(counted(host, address)).containsExactly((long) SPARE, (long) SPARE);
    for (int i = 0; i < 10; i++) assertThat(passed(host, from(address))).isZero();
    assertThat(counted(host, address)).containsExactly((long) SPARE, (long) SPARE);
    later(Duration.ofMinutes(1));
    assertThat(passed(host, from(address))).isEqualTo(PACE);
  }

  /** Темп можно назвать и за час: окна у запаса и у темпа всё равно разные. */
  @Test
  void aPacePerHourDoesNotShareTheSpare() {
    pace(new Rate(PACE, Duration.ofHours(1)));
    assertThat(passed(meeting(), from(fresh()))).isEqualTo(SPARE);
  }

  /** Выключенное правило не только не отказывает, но и не считает — и счётчиков не читает. */
  @Test
  void offMeansNoRuleAtAll() {
    pace(Rate.OFF);
    var host = meeting();
    var address = fresh();
    clearInvocations(limits);
    assertThat(passed(host, from(address))).isEqualTo(MANY);
    verify(limits, never()).count(startsWith("e2ee-entry"), any());
    assertThat(counted(host, address)).containsExactly(0L, 0L);
  }

  // След отказа ---------------------------------------------------------------------------------

  /** Всё, что вход мог бы изменить: запись встречи, события, расписки. */
  Map<String, Object> trace(String roomId) {
    var trace = new LinkedHashMap<String, Object>();
    trace.put(
        "запись",
        jdbc.sql("SELECT state FROM rooms WHERE id=?").param(roomId).query(String.class).single());
    for (var table : List.of("room_events", "command_receipts"))
      trace.put(table, jdbc.sql("SELECT COUNT(*) FROM " + table).query(Long.class).single());
    return trace;
  }

  /**
   * Отказ не оставляет следа ни здесь, ни в другой встрече, из которой человек согласился выйти.
   * Пометки «по адресу» у него нет: за адресом может быть честный класс, и закрывать его незачем.
   */
  @Test
  void aRefusalLeavesNoTrace() {
    var host = meeting();
    var address = fresh();
    assertThat(passed(host, from(address))).isEqualTo(SPARE);
    var who = person().from(address);
    var other = rooms.create(new Create(UUID.randomUUID(), "Другая", "Борис", false), who);
    var moving = new Entrant(who.profileHash(), other.roomId(), address, ABLE);
    var here = trace(host.roomId());
    var there = trace(other.roomId());
    assertThatThrownBy(() -> enter(host, moving))
        .isInstanceOfSatisfying(
            Problem.class,
            refusal -> {
              assertThat(refusal.code()).isEqualTo("ENTRY_RATE");
              assertThat(refusal.status()).isEqualTo(429);
              assertThat(refusal.addressScoped()).isFalse();
              assertThat(refusal.getMessage())
                  .isEqualTo(
                      "Из вашей сети слишком часто входят в эту встречу. Попробуйте через минуту");
            });
    assertThat(trace(host.roomId())).isEqualTo(here);
    assertThat(trace(other.roomId())).isEqualTo(there);
  }

  /** Мест нет — так и сказано, и такой вход не засчитан: предел меряет только вошедших. */
  @Test
  void aFullMeetingAnswersFirstAndCountsNothing() {
    var host = meeting();
    var address = fresh();
    enter(host, from(fresh()));
    var last = enter(host, from(fresh()));
    for (int i = 0; i < MANY; i++)
      assertThatThrownBy(() -> enter(host, from(address)))
          .isInstanceOfSatisfying(
              Problem.class, refusal -> assertThat(refusal.code()).isEqualTo("ROOM_FULL"));
    assertThat(counted(host, address)).containsExactly(0L, 0L);
    leave(last);
    assertThat(passed(host, from(address))).isEqualTo(SPARE);
    enter(host, from(fresh()));
    assertThatThrownBy(() -> enter(host, from(address)))
        .isInstanceOfSatisfying(
            Problem.class, refusal -> assertThat(refusal.code()).isEqualTo("ROOM_FULL"));
  }

  /** Повтор уже принятого входа — тот же вход: ответ прежний, и предел о нём не спрашивают. */
  @Test
  void aRepeatIsNotAnotherEntry() {
    var host = meeting();
    var address = fresh();
    var request = invited(host);
    var entered = rooms.join(host.roomId(), request, from(address));
    leave(entered);
    assertThat(passed(host, from(address))).isEqualTo(SPARE - 1);
    assertThat(rooms.join(host.roomId(), request, from(address)).participantId())
        .isEqualTo(entered.participantId());
    assertThat(counted(host, address)).containsExactly((long) SPARE, (long) SPARE);
  }

  // Кого правило не касается --------------------------------------------------------------------

  @Test
  void neighboursAreNotTouched() {
    var host = meeting();
    var another = meeting();
    var who = from(fresh());
    var other = from(fresh());
    // Сначала запас, минутой позже — темп: у каждого окна свой счёт на встречу и адрес.
    for (int limit : List.of(SPARE, PACE)) {
      assertThat(passed(host, who)).isEqualTo(limit);
      assertThat(passed(another, who)).as("тот же адрес, другая встреча").isEqualTo(limit);
      assertThat(passed(host, other)).as("та же встреча, другой адрес").isEqualTo(limit);
      later(Duration.ofMinutes(1));
    }
  }

  @Test
  void anOpenMeetingHasNoSuchLimit() {
    var host = meeting(false, false);
    var address = fresh();
    assertThat(passed(host, from(address))).isEqualTo(MANY);
    assertThat(counted(host, address)).containsExactly(0L, 0L);
  }

  /** Ждущий у двери ещё не вошёл: у двери предел свой, а впускает человек — и это тоже не вход. */
  @Test
  void waitingAtTheDoorIsNotAnEntry() {
    var host = meeting(true, true);
    var address = fresh();
    assertThat(passed(host, from(address))).isEqualTo(MANY);
    var guest = enter(host, from(address));
    assertThat(statusOf(guest)).isEqualTo(RoomState.Status.WAITING);
    rooms.command(
        host.roomId(),
        host.credential(),
        new Command(UUID.randomUUID(), "participant.approve", null, guest.participantId(), 0));
    assertThat(statusOf(guest)).isEqualTo(RoomState.Status.JOINING);
    leave(guest);
    assertThat(counted(host, address)).containsExactly(0L, 0L);

    approval(host, false);
    assertThat(passed(host, from(address))).isEqualTo(SPARE);
    approval(host, true);
    assertThat(statusOf(enter(host, from(address))))
        .as("вход исчерпан, а у двери ждать можно")
        .isEqualTo(RoomState.Status.WAITING);
  }

  /** Бот музыки приходит и уходит сколько угодно и людям запаса не тратит. */
  @Test
  void aBotIsNotCounted() {
    var host = meeting();
    var address = fresh();
    assertThat(passed(() -> leave(rooms.addMusicService(host.roomId(), UUID.randomUUID()))))
        .isEqualTo(MANY);
    assertThat(passed(host, from(address))).isEqualTo(SPARE);
    assertThat(rooms.addMusicService(host.roomId(), UUID.randomUUID()).participantId())
        .isNotBlank();
  }

  // Откуда --------------------------------------------------------------------------------------

  /** Адрес один на всех, кто за ним: профиль его не дробит. */
  @Test
  void peopleBehindOneAddressShareTheLimit() {
    var host = meeting();
    var address = fresh();
    assertThat(passed(() -> visit(host, person().from(address)))).isEqualTo(SPARE);
  }

  /** Адреса нет — считают по профилю; профиль, похожий на адрес, адресом не становится. */
  @Test
  void withoutAnAddressTheProfileIsCounted() {
    var host = meeting();
    var who = person();
    assertThat(passed(host, who)).isEqualTo(SPARE);
    assertThat(passed(host, person())).as("другой профиль").isEqualTo(SPARE);
    assertThat(passed(host, from(who.profileHash()))).as("такой же адрес").isEqualTo(SPARE);
    assertThat(passed(host, Entrant.UNKNOWN.able(ABLE))).as("нет ни того, ни того").isEqualTo(MANY);
  }

  /** Старый клиент возвращается без профиля — встреча помнит, чья это строка. */
  @Test
  void aReturnWithoutAProfileIsCountedByTheRememberedOne() {
    var host = meeting();
    var last = new AtomicReference<>(leave(enter(host, person().from(fresh()))));
    assertThat(passed(() -> last.set(leave(returned(last.get(), Entrant.UNKNOWN.able(ABLE))))))
        .isEqualTo(SPARE);
  }

  Admission returned(Admission previous, Entrant who) {
    return rooms.rejoin(previous.roomId(), previous.credential(), named(), who);
  }

  // Кого правило касается, хотя легко подумать иначе --------------------------------------------

  /**
   * Возврат, который сменяет живой сеанс, — такой же вход: человек не выходил, а ключи встречи
   * меняются. Отказ прежнего сеанса не трогает.
   */
  @Test
  void aReturnOverALiveSessionIsAnEntry() {
    var host = meeting();
    var address = fresh();
    var last = new AtomicReference<>(enter(host, from(fresh())));
    assertThat(passed(() -> last.set(returned(last.get(), from(address))))).isEqualTo(SPARE);
    var live = trace(host.roomId());
    assertThat(passed(() -> returned(last.get(), from(address)))).isZero();
    assertThat(trace(host.roomId())).isEqualTo(live);
    assertThat(statusOf(last.get())).isEqualTo(RoomState.Status.JOINING);
  }

  /** Создатель у своей встречи — такой же вернувшийся. */
  @Test
  void theCreatorReturnsLikeAnyoneElse() {
    var address = fresh();
    var last = new AtomicReference<>(meeting());
    assertThat(passed(() -> last.set(returned(last.get(), from(address))))).isEqualTo(SPARE);
    assertThat(rooms.read(last.get().roomId()).members.get(last.get().participantId()).owner)
        .isTrue();
  }

  /** Допуск включён, но впущенного однажды больше не спрашивают: он входит сам. */
  @Test
  void anApprovedGuestReturnsByHimself() {
    var host = meeting(true, true);
    var guest = enter(host, from(fresh()));
    rooms.command(
        host.roomId(),
        host.credential(),
        new Command(UUID.randomUUID(), "participant.approve", null, guest.participantId(), 0));
    var address = fresh();
    var last = new AtomicReference<>(leave(guest));
    assertThat(passed(() -> last.set(leave(returned(last.get(), from(address)))))).isEqualTo(SPARE);
  }

  /** Правило — о встрече, а не о флаге: шифрованная остаётся шифрованной и после `off`. */
  @Test
  void theRuleFollowsTheMeetingNotTheFlag() {
    var host = meeting();
    doReturn(E2ee.OFF).when(config).e2ee();
    assertThat(passed(host, from(fresh()))).isEqualTo(SPARE);
  }

  /** В опустевшей встрече и во встрече, которую вход открывает заново, — то же правило. */
  @Test
  void anEmptyMeetingAndAReopenedOneAreNotExempt() {
    var empty = meeting();
    leave(empty);
    assertThat(rooms.read(empty.roomId()).seatedHumans()).isZero();
    assertThat(passed(empty, from(fresh()))).isEqualTo(SPARE);

    doReturn(E2ee.DEFAULT).when(config).e2ee();
    var who = person();
    var host =
        rooms.createByIdentity(
            new Create(UUID.randomUUID(), "Встреча беседы", "Анна", false), TELEGRAM, who);
    var place = host.roomId();
    var address = fresh();
    close(host);
    assertThat(
            passed(
                () ->
                    close(
                        rooms.enterByIdentity(place, named(), true, TELEGRAM, who.from(address)))))
        .isEqualTo(SPARE);
    assertThat(rooms.read(place).closedAt).as("отказ встречу не открыл").isNotNull();
  }

  void close(Admission owner) {
    rooms.command(
        owner.roomId(), owner.credential(), new Command(UUID.randomUUID(), "close", null, null, 0));
    assertThat(rooms.read(owner.roomId()).closedAt).isNotNull();
  }

  /** Умолчание — то, что прочтёт сервер из {@code application.yml} и окружения. */
  @Test
  void theDefaultPaceIsTwelveAMinute() {
    var server =
        new ApplicationContextRunner()
            .withInitializer(new ConfigDataApplicationContextInitializer())
            .withPropertyValues("spring.profiles.active=local")
            .withUserConfiguration(ClientCapsTest.Properties.class);
    server.run(
        context ->
            assertThat(context.getBean(StreamProperties.class).abuse().perIp().e2eeEntries())
                .isEqualTo(Rate.perMinute(12)));
    server
        .withPropertyValues("ABUSE_IP_E2EE_ENTRIES=off")
        .run(
            context ->
                assertThat(context.getBean(StreamProperties.class).abuse().perIp().e2eeEntries())
                    .isEqualTo(Rate.OFF));
  }

  // Двери ---------------------------------------------------------------------------------------

  /** Все двери, которые дают место сразу; у возвратов ветка своя. */
  enum Door {
    LINK,
    CODE,
    REJOIN,
    SAVED,
    IDENTITY,
    IDENTITY_BACK,
    GUEST,
    GUEST_BACK
  }

  /** Войти этой дверью с названного адреса. Прежний вход возвращающихся — с другого. */
  Function<String, Admission> at(Door door) {
    return switch (door) {
      case LINK -> {
        var host = meeting();
        yield address -> enter(host, from(address));
      }
      case CODE -> {
        var host = meeting();
        yield address ->
            rooms.joinCode(
                new JoinCode(UUID.randomUUID(), host.snapshot().code(), "Борис"), from(address));
      }
      case REJOIN, SAVED -> {
        var last = new AtomicReference<>(leave(enter(meeting(), from(fresh()))));
        yield address -> {
          var before = last.get();
          last.set(
              door == Door.REJOIN
                  ? returned(before, from(address))
                  : rooms.joinSaved(
                      before.roomId(), before.participantId(), named(), from(address)));
          return last.get();
        };
      }
      case IDENTITY, IDENTITY_BACK -> {
        var host = placeMeeting();
        var who = person();
        Function<Entrant, Admission> enter =
            as -> rooms.enterByIdentity(host.roomId(), named(), true, TELEGRAM, as);
        if (door == Door.IDENTITY_BACK) leave(enter.apply(who.from(fresh())));
        yield address -> enter.apply((door == Door.IDENTITY ? person() : who).from(address));
      }
      case GUEST, GUEST_BACK -> {
        var host = placeMeeting();
        var who = person();
        var entered = door == Door.GUEST ? null : NOW.get();
        if (door == Door.GUEST_BACK)
          leave(rooms.enterGuest(host.roomId(), named(), "Анна", null, who.from(fresh())));
        yield address ->
            rooms.enterGuest(
                host.roomId(),
                named(),
                "Анна",
                entered,
                (door == Door.GUEST ? person() : who).from(address));
      }
    };
  }

  @ParameterizedTest
  @EnumSource(Door.class)
  void everyDoorObeysTheRule(Door door) {
    var enter = at(door);
    var address = fresh();
    assertThat(passed(() -> leave(enter.apply(address)))).isEqualTo(SPARE);
    later(Duration.ofMinutes(1));
    assertThat(passed(() -> leave(enter.apply(address)))).isEqualTo(PACE);
    assertThat(statusOf(enter.apply(fresh()))).isEqualTo(RoomState.Status.JOINING);
  }

  /** Отказ виден там же, где остальные отказы дверей: в счёте входов — по двери и коду. */
  @Test
  void theRefusalIsCountedAtTheDoor() throws Exception {
    var host = meeting();
    assertThat(passed(host, from("127.0.0.1"))).isEqualTo(SPARE);
    var refusals = registry.counter("cord.joins", "door", "link", "result", "entry_rate");
    double before = refusals.count();
    MockMvcBuilders.webAppContextSetup(web)
        .build()
        .perform(
            post("/api/v1/rooms/{id}/join", host.roomId())
                .header(ClientCaps.HEADER, ClientCaps.E2EE1)
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(invited(host))))
        .andExpect(status().isTooManyRequests())
        .andExpect(jsonPath("$.code").value("ENTRY_RATE"));
    assertThat(refusals.count()).isEqualTo(before + 1);
  }
}
