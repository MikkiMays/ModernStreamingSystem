package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.api.BlockGuard;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.room.Lifecycle;
import dev.mikki.stream.room.Maintenance;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomService.Look;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.assertj.core.api.ThrowableAssert;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * «Все серверы сейчас заняты» (Р-167): кому дверь отказывает по измеренной нагрузке узла, а кому —
 * никогда. Пороги, выдержка и устаревшие метрики — {@code nodes.MediaNodesTest}.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:full;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off"
    })
@ActiveProfiles("local")
class ServersFullTest {
  static final Look TELEGRAM = new Look("telegram", null);

  @Autowired RoomService rooms;
  @Autowired MediaService media;
  @Autowired MediaNodes nodes;
  @Autowired Lifecycle lifecycle;
  @Autowired Maintenance maintenance;
  @Autowired StreamProperties config;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @Autowired RequestGuard requestGuard;
  @Autowired BlockGuard blockGuard;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
    calm();
  }

  @AfterEach
  void calm() {
    maintenance.set(false);
    nodes.load(nodes.control().id(), MediaNodes.Sample.rooms(0, 0));
  }

  /** ЦП узла держится на {@code share}, пока дверь не закроется; часы идут. */
  void busy(double share) {
    for (int i = 0; i < 8; i++) {
      now.addAndGet(2_000);
      nodes.load(nodes.control().id(), new MediaNodes.Sample(3, 12, share, 0, 10, 0.3, 0.3, 300));
    }
  }

  static Entrant person(String secret) {
    return new Entrant(Secrets.hash(secret), null, null);
  }

  static void full(ThrowableAssert.ThrowingCallable call) {
    assertThatThrownBy(call)
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.code()).isEqualTo("SERVERS_FULL");
              assertThat(problem.status()).isEqualTo(503);
              assertThat(problem.properties()).containsEntry("retryAfter", 30L);
              assertThat(problem.addressScoped()).isFalse();
            });
  }

  Admission create(Entrant entrant) {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Хозяин", false), entrant);
  }

  static Join link(Admission host) {
    return new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость");
  }

  void connected(Admission admission) {
    media.observe(
        admission.roomId(), Map.of(admission.participantId(), "PA_first"), now.incrementAndGet());
  }

  void leave(Admission admission) {
    rooms.command(
        admission.roomId(),
        admission.credential(),
        new Command(UUID.randomUUID(), "leave", null, null, 0));
  }

  long meetings() {
    return jdbc.sql("SELECT COUNT(*) FROM rooms").query(Long.class).single();
  }

  @Test
  void pastTheFirstThresholdNewMeetingsAreRefusedAndRunningOnesStillTakePeople() {
    var host = create(Entrant.UNKNOWN);
    connected(host);
    busy(0.90);
    full(() -> create(Entrant.UNKNOWN));
    full(
        () ->
            rooms.createByIdentity(
                new Create(UUID.randomUUID(), "Беседа", "Анна", false), TELEGRAM, person("админ")));
    assertThat(meetings()).isOne();
    assertThat(rooms.join(host.roomId(), link(host)).participantId()).isNotBlank();
  }

  @Test
  void pastTheSecondThresholdNewPeopleAreRefusedAtEveryDoor() {
    var host = create(Entrant.UNKNOWN);
    connected(host);
    var code = rooms.read(host.roomId()).code;
    busy(0.97);
    full(() -> rooms.join(host.roomId(), link(host)));
    full(() -> rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Гость")));
    full(
        () ->
            rooms.enterByIdentity(
                host.roomId(),
                new Rejoin(UUID.randomUUID(), "Участник"),
                true,
                TELEGRAM,
                person("участник")));
    rooms.telegramFlags(host.roomId(), true, true);
    full(
        () ->
            rooms.enterGuest(
                host.roomId(),
                new Rejoin(UUID.randomUUID(), "Гость"),
                "Иван",
                null,
                person("гость")));
    assertThat(rooms.read(host.roomId()).members).hasSize(1);
  }

  /** Обрыв, перезагрузка, та же ссылка с того же устройства — человек уже в этой встрече. */
  @Test
  void whoeverIsAlreadyInTheMeetingReturnsWhateverTheLoad() {
    var host = create(person("хозяин"));
    var guest = rooms.join(host.roomId(), link(host), person("гость"));
    var member =
        rooms.enterByIdentity(
            host.roomId(),
            new Rejoin(UUID.randomUUID(), "Участник"),
            true,
            TELEGRAM,
            person("участник"));
    connected(host);
    leave(guest);
    busy(0.99);
    assertThat(
            rooms.rejoin(host.roomId(), host.credential(), new Rejoin(UUID.randomUUID(), "Хозяин")))
        .isNotNull();
    assertThat(
            rooms.rejoin(host.roomId(), guest.credential(), new Rejoin(UUID.randomUUID(), "Гость")))
        .isNotNull();
    assertThat(rooms.join(host.roomId(), link(host), person("гость"))).isNotNull();
    assertThat(
            rooms.enterByIdentity(
                host.roomId(),
                new Rejoin(UUID.randomUUID(), "Участник"),
                true,
                TELEGRAM,
                person("участник")))
        .isNotNull();
    assertThat(member).isNotNull();
    // Бот идущей встречи — не человек у двери.
    assertThat(rooms.addMusicService(host.roomId(), UUID.randomUUID())).isNotNull();
  }

  /**
   * Открыть завершённую сохранённую встречу — начать новую: первый порог, и встреча не проснулась.
   */
  @Test
  void reopeningAFinishedMeetingCountsAsANewOne() {
    var admin =
        rooms.createByIdentity(
            new Create(UUID.randomUUID(), "Беседа", "Анна", false), TELEGRAM, person("админ"));
    connected(admin);
    rooms.command(
        admin.roomId(), admin.credential(), new Command(UUID.randomUUID(), "close", null, null, 0));
    assertThat(rooms.read(admin.roomId()).closedAt).isNotNull();
    busy(0.90);
    full(
        () ->
            rooms.enterByIdentity(
                admin.roomId(),
                new Rejoin(UUID.randomUUID(), "Анна"),
                true,
                TELEGRAM,
                person("админ")));
    assertThat(rooms.read(admin.roomId()).closedAt).isNotNull();
  }

  /** Повтор принятого создания отдаёт прежнюю встречу; дренаж отвечает своим отказом. */
  @Test
  void anAcceptedCreationIsRepeatedAndDrainingSpeaksForItself() {
    var request = new Create(UUID.randomUUID(), "Встреча", "Хозяин", false);
    var first = rooms.create(request);
    busy(0.90);
    assertThat(rooms.create(request).roomId()).isEqualTo(first.roomId());
    maintenance.set(true);
    assertThatThrownBy(() -> create(Entrant.UNKNOWN))
        .isInstanceOfSatisfying(
            Problem.class, problem -> assertThat(problem.code()).isEqualTo("MAINTENANCE"));
  }

  /** HTTP: 503, `Retry-After`, код — и пределы адреса и профиля целы, сколько ни пробуй. */
  @Test
  void theRefusalNamesTheWaitAndCostsNothing() throws Exception {
    var mvc = MockMvcBuilders.webAppContextSetup(web).addFilters(requestGuard, blockGuard).build();
    var host = create(Entrant.UNKNOWN);
    connected(host);
    busy(0.97);
    var admissions = config.abuse().perIp().admissions().count();
    for (int i = 0; i < admissions + 5; i++) {
      // Часы пределов — настоящие, а опрос узла — тестовый: нагрузка держится.
      mvc.perform(
              post("/api/v1/rooms")
                  .contentType(MediaType.APPLICATION_JSON)
                  .content(Json.write(new Create(UUID.randomUUID(), "Встреча", "Я", false))))
          .andExpect(status().isServiceUnavailable())
          .andExpect(header().string("Retry-After", "30"))
          .andExpect(jsonPath("$.code").value("SERVERS_FULL"))
          .andExpect(jsonPath("$.retryAfter").value(30));
      mvc.perform(
              post("/api/v1/rooms/{id}/join", host.roomId())
                  .contentType(MediaType.APPLICATION_JSON)
                  .content(Json.write(link(host))))
          .andExpect(status().isServiceUnavailable());
      mvc.perform(
              post("/api/v1/rooms/join-by-code")
                  .contentType(MediaType.APPLICATION_JSON)
                  .content(
                      Json.write(
                          new JoinCode(
                              UUID.randomUUID(), rooms.read(host.roomId()).code, "Гость"))))
          .andExpect(status().isServiceUnavailable());
    }
    assertThat(meetings()).isOne();
    // Освободились серверы — тот же человек входит с первого раза.
    calm();
    mvc.perform(
            post("/api/v1/rooms")
                .contentType(MediaType.APPLICATION_JSON)
                .content(Json.write(new Create(UUID.randomUUID(), "Встреча", "Я", false))))
        .andExpect(status().isOk());
  }
}
