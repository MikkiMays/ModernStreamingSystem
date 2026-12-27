package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

import dev.mikki.stream.access.Blocks;
import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.access.ProofOfWork;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.api.BlockGuard;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.E2ee;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.convention.TestBean;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Повтор после отказа {@code ENTRY_RATE} (Р-189) — настоящими дверями, с остальными пределами
 * адреса и автоблоком, как на сервере. Сколько бы человек ни нажимал «Войти» снова, адрес из-за
 * этого не закрывается, а входы его соседей в другие встречи целы. Своя тихая граница у отклонённых
 * попыток есть: за ней отвечают, не вставая в очередь к замку.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:entryretry;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.proof-cost=1000",
      "stream.abuse.per-ip.e2ee-entries=4 per minute",
      "stream.max-participants=3"
    })
@ActiveProfiles("local")
class E2eeEntryRetryTest {
  static final int SPARE = 6;
  static final int PACE = 4;

  /** Столько отклонённых попыток в минуту проходят до встречи; следующие — нет. */
  static final int TRIES = 60;

  /** Больше любого предела адреса на пути к двери — самый щедрый из них у избранного, 120. */
  static final int MANY = 130;

  static final AtomicLong NOW = new AtomicLong(System.currentTimeMillis());
  static final Set<String> ABLE = Set.of(ClientCaps.E2EE1);
  static final RoomService.Look TELEGRAM = new RoomService.Look("telegram", null);

  @Autowired RoomService rooms;
  @Autowired FavoriteService favorites;
  @Autowired Blocks blocks;
  @Autowired JdbcClient jdbc;
  @Autowired MeterRegistry registry;
  @Autowired WebApplicationContext web;
  @Autowired RequestGuard requestGuard;
  @Autowired BlockGuard blockGuard;
  @TestBean RateLimits limits;
  @MockitoSpyBean RoomRepository repository;
  @MockitoSpyBean StreamProperties config;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  MockMvc mvc;

  static RateLimits limits() {
    return spy(RateLimits.inMemory(NOW::get));
  }

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> NOW.get());
    doReturn(E2ee.OPTIN).when(config).e2ee();
    mvc = MockMvcBuilders.webAppContextSetup(web).addFilters(requestGuard, blockGuard).build();
  }

  // Люди, встречи, запросы ----------------------------------------------------------------------

  static String fresh() {
    return FreshAddress.next();
  }

  static String secret() {
    return (UUID.randomUUID() + "-" + UUID.randomUUID()).replace("-", "").substring(0, 43);
  }

  static void later(Duration time) {
    NOW.addAndGet(time.toMillis() + 1);
  }

  Admission meeting(boolean encrypted) {
    return rooms.create(
        new Create(UUID.randomUUID(), "Планёрка", "Анна", false, null, null, null, null, encrypted),
        Entrant.UNKNOWN.from(fresh()).able(ABLE));
  }

  static Join invited(Admission host, UUID command) {
    return new Join(command, host.inviteUrl().split("invite=")[1], "Борис");
  }

  /** Новый человек с этого адреса; во встречу беседы — гостем, по ссылке в неё не входят. */
  Admission enter(Admission host, String address) {
    if (Boolean.TRUE.equals(rooms.read(host.roomId()).placeLocked))
      return rooms.enterGuest(
          host.roomId(),
          new Rejoin(UUID.randomUUID(), "Борис"),
          "Анна",
          null,
          new Entrant(Secrets.hash(secret()), null).from(address).able(ABLE));
    return rooms.join(
        host.roomId(), invited(host, UUID.randomUUID()), Entrant.UNKNOWN.from(address).able(ABLE));
  }

  Admission leave(Admission who) {
    rooms.command(
        who.roomId(), who.credential(), new Command(UUID.randomUUID(), "leave", null, null, 0));
    return who;
  }

  /** Столько входов с адреса, чтобы в эту встречу отсюда больше не впускали; места свободны. */
  void spend(Admission host, String address) {
    for (int i = 0; i < SPARE; i++) leave(enter(host, address));
    assertThatThrownBy(() -> enter(host, address)).hasMessageContaining("слишком часто входят");
    limits.reset("e2ee-entry-refused:" + host.roomId() + ":" + address, Rate.perMinute(TRIES));
  }

  record Reply(int status, String code, Admission admission) {}

  Reply send(MockHttpServletRequestBuilder request, String address) {
    try {
      var answer =
          mvc.perform(
                  request
                      .header(ClientCaps.HEADER, ClientCaps.E2EE1)
                      .header("X-Internal-Secret", config.internalSecret())
                      .header("X-Real-IP", address)
                      .contentType(MediaType.APPLICATION_JSON))
              .andReturn()
              .getResponse();
      var body = answer.getContentAsString(StandardCharsets.UTF_8);
      return answer.getStatus() == 200
          ? new Reply(200, "OK", Json.read(body, Admission.class))
          : new Reply(answer.getStatus(), Json.tree(body).path("code").asText(), null);
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  static MockHttpServletRequestBuilder json(
      MockHttpServletRequestBuilder request, Map<String, Object> body) {
    return request.content(Json.write(body));
  }

  /** Решённая задача «не бот», как её берёт страница перед каждым входом по коду. */
  String proof(String address) throws Exception {
    var answer =
        mvc.perform(
                get("/api/v1/proof?for=code")
                    .header("X-Internal-Secret", config.internalSecret())
                    .header("X-Real-IP", address))
            .andReturn()
            .getResponse();
    if (answer.getStatus() != 200) return null;
    var task = Json.tree(answer.getContentAsString(StandardCharsets.UTF_8));
    long number = 0;
    while (!ProofOfWork.hash(task.path("salt").asText(), number)
        .equals(task.path("challenge").asText())) number++;
    var solved =
        Map.of(
            "algorithm",
            "SHA-256",
            "challenge",
            task.path("challenge").asText(),
            "number",
            number,
            "salt",
            task.path("salt").asText(),
            "signature",
            task.path("signature").asText());
    return Base64.getEncoder().encodeToString(Json.write(solved).getBytes(StandardCharsets.UTF_8));
  }

  // Двери ---------------------------------------------------------------------------------------

  enum Door {
    LINK,
    CODE,
    REJOIN,
    SAVED,
    TELEGRAM,
    GUEST;

    String metric() {
      return name().toLowerCase(Locale.ROOT);
    }
  }

  @FunctionalInterface
  interface Press {
    Reply press(String address, UUID command);

    default Reply press(String address) {
      return press(address, UUID.randomUUID());
    }
  }

  record Place(Admission host, Press door) {}

  /** Шифрованная встреча и «Войти» её дверью; прежние входы возвращающихся — с других адресов. */
  Place at(Door door) {
    if (door == Door.GUEST) doReturn(E2ee.DEFAULT).when(config).e2ee();
    var host =
        door == Door.GUEST
            ? rooms.createByIdentity(
                new Create(UUID.randomUUID(), "Встреча беседы", "Анна", false),
                TELEGRAM,
                new Entrant(Secrets.hash(secret()), null).able(ABLE))
            : meeting(true);
    assertThat(rooms.read(host.roomId()).encrypted()).isTrue();
    return new Place(host, press(door, host));
  }

  Press press(Door door, Admission host) {
    return switch (door) {
      case LINK ->
          (address, command) ->
              send(
                  post("/api/v1/rooms/{id}/join", host.roomId())
                      .content(Json.write(invited(host, command))),
                  address);
      case CODE ->
          (address, command) -> {
            try {
              var proof = proof(address);
              if (proof == null) return new Reply(429, "PROOF_LIMIT", null);
              return send(
                  post("/api/v1/rooms/join-by-code")
                      .header(ProofOfWork.HEADER, proof)
                      .content(Json.write(new JoinCode(command, host.snapshot().code(), "Борис"))),
                  address);
            } catch (Exception e) {
              throw new IllegalStateException(e);
            }
          };
      case REJOIN -> {
        // Пропуск меняется с каждым возвратом; повтор запроса идёт с тем, с каким ушёл.
        var last = new AtomicReference<>(leave(enter(host, fresh())).credential());
        var sent = new HashMap<UUID, String>();
        yield (address, command) -> {
          var reply =
              send(
                  json(
                          post("/api/v1/rooms/{id}/rejoin", host.roomId()),
                          Map.of("commandId", command, "name", "Борис"))
                      .header(
                          "Authorization",
                          "Bearer " + sent.computeIfAbsent(command, _ -> last.get())),
                  address);
          if (reply.admission() != null) last.set(reply.admission().credential());
          return reply;
        };
      }
      case SAVED -> {
        // Трое за одним адресом: предел профиля свой, а адрес у них общий.
        var shelves = new ArrayList<String>();
        for (int i = 0; i < 3; i++) {
          var shelf = "Bearer " + secret();
          var who = enter(host, fresh());
          favorites.save(shelf, host.roomId(), who.credential());
          leave(who);
          shelves.add(shelf);
        }
        var turn = new HashMap<UUID, String>();
        yield (address, command) ->
            send(
                json(
                        post("/api/v1/favorites/{id}/join", host.roomId()),
                        Map.of("commandId", command, "name", "Борис"))
                    .header(
                        "Authorization",
                        turn.computeIfAbsent(command, _ -> shelves.get(turn.size() % 3))),
                address);
      }
      case TELEGRAM, GUEST -> {
        var identity = secret();
        var telegram = door == Door.TELEGRAM;
        var body = new HashMap<String, Object>(Map.of("identity", identity, "name", "Борис"));
        if (telegram) body.put("admit", true);
        yield (address, command) -> {
          body.put("commandId", command);
          return send(
              json(
                      post(
                          "/internal/telegram/rooms/{id}/" + (telegram ? "enter" : "guest"),
                          host.roomId()),
                      body)
                  .header("X-Service-Secret", InternalKeys.service(config.internalSecret())),
              address);
        };
      }
    };
  }

  static void refused(Reply reply) {
    assertThat(reply.code()).isEqualTo("ENTRY_RATE");
    assertThat(reply.status()).isEqualTo(429);
  }

  void open(String address) {
    assertThat(blocks.blockedUntil(address, null)).as("адрес не закрыт").isEmpty();
  }

  /** Сосед по адресу входит в другую встречу — такой же дверью; гостя зовут только в беседу. */
  Reply neighbour(Door door, String address) {
    return press(door == Door.GUEST ? Door.TELEGRAM : door, meeting(false)).press(address);
  }

  long tries(Admission host, String address) {
    return limits.count(
        "e2ee-entry-refused:" + host.roomId() + ":" + address, Rate.perMinute(TRIES));
  }

  // Повтор не ведёт к блоку ---------------------------------------------------------------------

  /** Сколько ни нажимай «Войти» снова — ответ один, адрес открыт, а чужие входы целы. */
  @ParameterizedTest
  @EnumSource(Door.class)
  void pressingAgainNeverClosesTheAddress(Door door) {
    var place = at(door);
    var address = fresh();
    spend(place.host(), address);
    for (int i = 0; i < MANY; i++) refused(place.door().press(address));
    open(address);
    assertThat(neighbour(door, address).status())
        .as("сосед входит в другую встречу")
        .isEqualTo(200);
    later(Duration.ofMinutes(1));
    for (int i = 0; i < PACE; i++) {
      var reply = place.door().press(address);
      assertThat(reply.status()).as("через минуту — сколько пускает темп").isEqualTo(200);
      leave(reply.admission());
    }
    refused(place.door().press(address));
    open(address);
  }

  /**
   * Входы адреса на эту минуту разобрали соседи. Встреча, которая отсюда всё равно никого не
   * впустит, отвечает сама: повтор и тут не ведёт к блоку. Другим встречам предел прежний.
   */
  @ParameterizedTest
  @EnumSource(value = Door.class, names = "CODE", mode = EnumSource.Mode.EXCLUDE)
  void aBusyNetworkIsNotClosedByPressingAgain(Door door) {
    var place = at(door);
    var address = fresh();
    spend(place.host(), address);
    var ip = config.abuse().perIp();
    for (int i = 0; i < 120; i++) limits.hit("favorite-ip:" + address, Rate.perMinute(120));
    for (int i = 0; i < ip.admissions().count(); i++)
      limits.hit("admission:" + address, ip.admissions());
    for (int i = 0; i < 20; i++) refused(place.door().press(address));
    open(address);
    assertThat(neighbour(door, address).code()).isEqualTo("RATE_LIMITED");
  }

  /** Страницы отклонённых шлют счёт своих ошибок: этот предел адрес тоже не закрывает. */
  @Test
  void reportsOfTheRefusedDoNotCloseTheAddress() throws Exception {
    var address = fresh();
    var last = new AtomicInteger();
    for (int i = 0; i < 40; i++)
      last.set(
          mvc.perform(
                  post("/api/v1/client-errors")
                      .header("X-Internal-Secret", config.internalSecret())
                      .header("X-Real-IP", address)
                      .contentType(MediaType.APPLICATION_JSON)
                      .content(
                          "{\"errors\":[{\"place\":\"join\",\"code\":\"ENTRY_RATE\",\"count\":1}]}"))
              .andReturn()
              .getResponse()
              .getStatus());
    assertThat(last.get()).as("предел сводок прежний").isEqualTo(429);
    open(address);
  }

  // Своя граница --------------------------------------------------------------------------------

  /** За границей замка не берут, а отказ тот же — и в счёте входов он стоит так же. */
  @ParameterizedTest
  @EnumSource(Door.class)
  void pastTheirBoundTriesDoNotTakeTheLock(Door door) {
    var place = at(door);
    var address = fresh();
    spend(place.host(), address);
    var counter = registry.counter("cord.joins", "door", door.metric(), "result", "entry_rate");
    double before = counter.count();
    for (int i = 0; i < TRIES; i++) {
      clearInvocations(repository);
      refused(place.door().press(address));
      verify(repository, atLeastOnce()).lockGlobal();
    }
    clearInvocations(repository);
    refused(place.door().press(address));
    verify(repository, never()).lockGlobal();
    verify(repository, never()).get(anyString(), eq(true));
    assertThat(counter.count()).isEqualTo(before + TRIES + 1);
    assertThat(tries(place.host(), address)).isEqualTo(TRIES);
    open(address);
  }

  /** Граница — на встречу и адрес: соседняя встреча и соседний адрес отвечают из встречи. */
  @Test
  void theBoundKnowsTheMeetingAndTheNetwork() {
    var place = at(Door.LINK);
    var another = at(Door.LINK);
    var address = fresh();
    var other = fresh();
    spend(place.host(), address);
    spend(place.host(), other);
    spend(another.host(), address);
    for (int i = 0; i <= TRIES; i++) refused(place.door().press(address));
    clearInvocations(repository);
    refused(place.door().press(other));
    refused(another.door().press(address));
    verify(repository, times(2)).lockGlobal();
  }

  /**
   * Окно попыток открывается позже окна темпа и кончается позже него. Вошёл бы по темпу — граница
   * его не держит.
   */
  @Test
  void theBoundDoesNotOutliveThePace() {
    var place = at(Door.LINK);
    var address = fresh();
    spend(place.host(), address);
    later(Duration.ofSeconds(50));
    for (int i = 0; i <= TRIES; i++) refused(place.door().press(address));
    later(Duration.ofSeconds(10));
    assertThat(tries(place.host(), address)).as("окно попыток ещё идёт").isEqualTo(TRIES);
    for (int i = 0; i < PACE; i++) {
      var reply = place.door().press(address);
      assertThat(reply.status()).isEqualTo(200);
      leave(reply.admission());
    }
    clearInvocations(repository);
    refused(place.door().press(address));
    verify(repository, never()).lockGlobal();
  }

  /** Ответ на принятый вход потерялся, и страница повторяет запрос: это тот же вход. */
  @ParameterizedTest
  @EnumSource(Door.class)
  void anAcceptedEntryIsRepeatedPastTheBound(Door door) {
    var place = at(door);
    var address = fresh();
    var command = UUID.randomUUID();
    var entered = place.door().press(address, command);
    assertThat(entered.status()).isEqualTo(200);
    leave(entered.admission());
    for (int i = 1; i < SPARE; i++) leave(enter(place.host(), address));
    for (int i = 0; i < TRIES; i++)
      assertThatThrownBy(() -> enter(place.host(), address))
          .hasMessageContaining("слишком часто входят");
    var again = place.door().press(address, command);
    assertThat(again.status()).isEqualTo(200);
    assertThat(again.admission().participantId()).isEqualTo(entered.admission().participantId());
  }

  /** Ни адреса, ни профиля вернувшийся не назвал — граница стоит на том, кого помнит встреча. */
  @Test
  void theBoundRemembersWhoReturns() {
    var host = meeting(true);
    var who = new Entrant(Secrets.hash(secret()), null).able(ABLE);
    var last = leave(rooms.join(host.roomId(), invited(host, UUID.randomUUID()), who));
    var unnamed = Entrant.UNKNOWN.able(ABLE);
    for (int i = 1; i < SPARE; i++) last = leave(returned(last, unnamed));
    var left = last;
    for (int i = 0; i <= TRIES; i++) {
      clearInvocations(repository);
      assertThatThrownBy(() -> returned(left, unnamed)).hasMessageContaining("слишком часто");
    }
    verify(repository, never()).lockGlobal();
  }

  Admission returned(Admission previous, Entrant who) {
    return rooms.rejoin(
        previous.roomId(), previous.credential(), new Rejoin(UUID.randomUUID(), "Борис"), who);
  }

  /** Попыток отсюда уже больше границы: дальше отвечают до замка. */
  void hold(Admission host, String address) {
    spend(host, address);
    for (int i = 0; i < TRIES; i++)
      limits.hit("e2ee-entry-refused:" + host.roomId() + ":" + address, Rate.perMinute(TRIES));
  }

  /** Ждать допуска можно и за границей: ждущий ещё не входит, и у двери предел свой. */
  @ParameterizedTest
  @EnumSource(
      value = Door.class,
      names = {"LINK", "CODE"})
  void whoeverWouldWaitIsNotHeld(Door door) {
    var place = at(door);
    var address = fresh();
    hold(place.host(), address);
    refused(place.door().press(address));
    rooms.roomSettings(
        place.host().roomId(), place.host().credential(), new RoomSettings("Планёрка", true));
    var reply = place.door().press(address);
    assertThat(reply.status()).isEqualTo(200);
    assertThat(
            rooms.read(place.host().roomId()).members.get(reply.admission().participantId()).status)
        .isEqualTo(RoomState.Status.WAITING);
  }

  /** Код завершённой встречи и встречи беседы и за границей отвечает как пустой номер. */
  @Test
  void theCodeOfAHiddenMeetingStaysHidden() {
    var closed = meeting(true);
    var ofAChat = at(Door.GUEST).host();
    var address = fresh();
    hold(closed, address);
    hold(ofAChat, address);
    rooms.command(
        closed.roomId(),
        closed.credential(),
        new Command(UUID.randomUUID(), "close", null, null, 0));
    for (var host : List.of(closed, ofAChat))
      assertThat(press(Door.CODE, host).press(address).code()).isEqualTo("CODE_INVALID");
  }

  // Чего это стоит остальным --------------------------------------------------------------------

  /** Открытой встрече правило стоит одного чтения счётчика, выключенное — ни одного. */
  @ParameterizedTest
  @EnumSource(value = Door.class, names = "GUEST", mode = EnumSource.Mode.EXCLUDE)
  void anOpenMeetingPaysOneRead(Door door) {
    var open = press(door, meeting(false));
    clearInvocations(limits);
    assertThat(open.press(fresh()).status()).isEqualTo(200);
    verify(limits, atMost(1)).count(startsWith("e2ee-entry"), any());
    verify(limits, never()).hit(startsWith("e2ee-entry"), any());
  }
}
