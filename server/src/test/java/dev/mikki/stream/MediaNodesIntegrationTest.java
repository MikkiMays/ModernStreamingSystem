package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

import dev.mikki.stream.api.ApiController;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Contracts.Create;
import dev.mikki.stream.room.Contracts.Join;
import dev.mikki.stream.room.Contracts.NodeMeasure;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomState;
import dev.mikki.stream.shared.Problem;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Встреча живёт на одном узле медиа (R195): узел выбирается при создании по замеру создателя,
 * токены ведут на него, сигналинг другого узла её не пускает, а смерть узла переселяет её на живой.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:nodes;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.node-id=fra"
    })
@ActiveProfiles("local")
class MediaNodesIntegrationTest {
  static final Path REGISTRY;

  static {
    try {
      REGISTRY = Files.createTempFile("cord-nodes", ".json");
      Files.writeString(
          REGISTRY,
          """
          {"format":"cord.nodes/1","nodes":[
            {"id":"fra","control":true,"title":{"ru":"Франкфурт"},"rtcUrl":"wss://rtc-fra.test",
             "probeUrl":"https://fra.test","stun":"stun:turn-fra.test:3478","internalUrl":"http://127.0.0.1:7880","maxRooms":8,"enabled":true},
            {"id":"hel","index":1,"title":{"ru":"Хельсинки","en":"Helsinki"},"rtcUrl":"wss://rtc-hel.test",
             "probeUrl":"https://hel.test","stun":"stun:turn-hel.test:3478","internalUrl":"http://127.0.0.1:21000","maxRooms":2,"enabled":true}
          ]}
          """);
    } catch (IOException e) {
      throw new IllegalStateException(e);
    }
  }

  @DynamicPropertySource
  static void registry(DynamicPropertyRegistry registry) {
    registry.add("stream.nodes-file", () -> REGISTRY.toString());
  }

  /**
   * Была ли открыта транзакция, когда переезд разослал {@code room.changed}: замок строки комнаты
   * держится, только пока транзакция открыта.
   */
  static final List<Boolean> MOVE_IN_TRANSACTION =
      new java.util.concurrent.CopyOnWriteArrayList<>();

  static volatile boolean watchMoves;

  /** Переезд этой комнаты падает (сбой посреди переезда — транзакция откатывается). */
  static volatile String failMove;

  @org.springframework.boot.test.context.TestConfiguration
  static class MoveWatch {
    @org.springframework.context.annotation.Bean
    dev.mikki.stream.room.RoomObserver moveWatch() {
      return new dev.mikki.stream.room.RoomObserver() {
        @Override
        public void moved(RoomState room, String from, String to, String reason, long now) {
          if (room.id.equals(failMove)) throw new IllegalStateException("move failed on purpose");
        }

        @Override
        public void changed(RoomState room, String event, long now) {
          if (watchMoves && "room.changed".equals(event))
            MOVE_IN_TRANSACTION.add(
                org.springframework.transaction.support.TransactionSynchronizationManager
                    .isActualTransactionActive());
        }
      };
    }
  }

  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaService media;
  @Autowired MediaNodes nodes;
  @Autowired ApiController api;
  @Autowired StreamProperties config;
  @Autowired JdbcClient jdbc;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;

  /**
   * Время — одно на все тесты класса и только вперёд: резерв недавно поставленных встреч и
   * остывание узлов (Р-135) считаются от него, а бин узлов общий.
   */
  static final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(anyString())).thenReturn(true);
    nodes.down("hel", false);
    nodes.down("fra", false);
    calm();
  }

  /**
   * Узлы — один бин на все тесты класса: горячий узел и резерв прошлого теста остывают здесь —
   * несколько опросов в спокойствии с запасом времени на гистерезис, резерв и ступень.
   */
  void calm() {
    for (int i = 0; i < 3; i++) {
      for (var id : List.of("fra", "hel")) nodes.load(id, MediaNodes.Sample.rooms(0, 0));
      now.addAndGet(120_000);
    }
  }

  static MediaNodes.Sample cpu(double share) {
    return new MediaNodes.Sample(3, 12, share, 0, 100, 0.4, 0.3, 300);
  }

  Create create(String preferred) {
    return new Create(
        UUID.randomUUID(),
        "Встреча",
        "Организатор",
        false,
        null,
        preferred,
        preferred == null ? null : List.of(new NodeMeasure(preferred, 12, 11, true)));
  }

  @Test
  void theCreatorsMeasurementPicksTheNodeAndEveryTokenLeadsThere() {
    var host = rooms.create(create("hel"));
    var room = rooms.read(host.roomId());
    assertThat(room.mediaNode).isEqualTo("hel");
    assertThat(host.snapshot().mediaNode()).isEqualTo("hel");
    var token =
        new MediaGateway(config, nodes, repository)
            .token(room, room.members.get(host.participantId()));
    assertThat(token.url()).isEqualTo("wss://rtc-hel.test");

    // Гость идёт туда же — узел задан комнатой, не его замером.
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
    assertThat(guest.snapshot().mediaNode()).isEqualTo("hel");

    // Сигналинг узла hel пускает, узла fra — нет; старый шлюз без заголовка считается узлом
    // управления.
    media.authorizeSignaling(token.token(), "hel");
    assertThatThrownBy(() -> media.authorizeSignaling(token.token(), "fra"))
        .isInstanceOf(Problem.class);
    assertThatThrownBy(() -> media.authorizeSignaling(token.token())).isInstanceOf(Problem.class);

    // Без предпочтения и у комнат без узла — узел управления.
    var plain = rooms.create(create(null));
    assertThat(rooms.read(plain.roomId()).mediaNode).isEqualTo("fra");
    var legacy = rooms.read(plain.roomId());
    legacy.mediaNode = null;
    repository.save(legacy, now.get());
    assertThat(rooms.snapshot(plain.roomId(), plain.credential()).mediaNode()).isEqualTo("fra");
    var legacyToken =
        new MediaGateway(config, nodes, repository)
            .token(legacy, legacy.members.get(plain.participantId()));
    assertThat(legacyToken.url()).isEqualTo("wss://rtc-fra.test");
    media.authorizeSignaling(legacyToken.token());
    media.authorizeSignaling(legacyToken.token(), "fra");
  }

  @Test
  void aDeadNodeSendsItsMeetingsToAnotherAndPeopleIntoRecovery() {
    var host = rooms.create(create("hel"));
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
    media.observe(
        host.roomId(),
        Map.of(host.participantId(), "PA_1", guest.participantId(), "PA_2"),
        now.incrementAndGet());
    var untouched = rooms.create(create(null));
    assertThat(rooms.read(host.roomId()).members.get(guest.participantId()).status)
        .isEqualTo(RoomState.Status.CONNECTED);

    nodes.down("hel", true);
    MOVE_IN_TRANSACTION.clear();
    watchMoves = true;
    try {
      media.evacuate("hel");
    } finally {
      watchMoves = false;
    }
    // Переезд — под замком строки комнаты: в транзакции, а не мимо прокси (вход или выход во время
    // переезда иначе затирается).
    assertThat(MOVE_IN_TRANSACTION).isNotEmpty().containsOnly(true);

    var moved = rooms.read(host.roomId());
    assertThat(moved.mediaNode).isEqualTo("fra");
    assertThat(moved.mediaMoves).isEqualTo(1);
    assertThat(rooms.snapshot(host.roomId(), host.credential()).mediaMoves()).isEqualTo(1);
    assertThat(rooms.snapshot(untouched.roomId(), untouched.credential()).mediaMoves())
        .isEqualTo(0);
    assertThat(moved.members.values()).allMatch(m -> m.status == RoomState.Status.RECOVERING);
    assertThat(moved.members.get(guest.participantId()).recoveryDeadline)
        .isEqualTo(now.get() + config.recoverySeconds() * 1000L);
    assertThat(rooms.read(untouched.roomId()).mediaNode).isEqualTo("fra");
    // Новый токен ведёт на живой узел, тот же пропуск и та же ссылка.
    assertThat(
            new MediaGateway(config, nodes, repository)
                .token(moved, moved.members.get(guest.participantId()))
                .url())
        .isEqualTo("wss://rtc-fra.test");
    // Пока узел мёртв, новые встречи на него не ставятся даже по предпочтению.
    assertThat(rooms.read(rooms.create(create("hel")).roomId()).mediaNode).isEqualTo("fra");
  }

  /**
   * Встреча на узле hel: хозяин на связи, гость потерян узлом и восстанавливает связь — его срок
   * назначен сейчас.
   */
  RoomState recoveringGuestOnHel() {
    var host = rooms.create(create("hel"));
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
    media.observe(
        host.roomId(),
        Map.of(host.participantId(), "PA_1", guest.participantId(), "PA_2"),
        now.incrementAndGet());
    media.observe(host.roomId(), Map.of(host.participantId(), "PA_1"), now.incrementAndGet());
    var room = rooms.read(host.roomId());
    assertThat(room.members.get(guest.participantId()).status)
        .isEqualTo(RoomState.Status.RECOVERING);
    return room;
  }

  /** Восстанавливающий связь в комнате {@code room}. */
  static RoomState.Member recovering(RoomState room) {
    return room.members.values().stream()
        .filter(m -> m.status == RoomState.Status.RECOVERING)
        .findFirst()
        .orElseThrow();
  }

  /**
   * Узел умирает не сразу: правило одного человека ждёт его смерти 20 с, а тот, кого узел потерял,
   * к этому времени уже восстанавливает связь. Встреча переезжает — и он получает целое окно на
   * переход к новому узлу, а не остаток старого: иначе встреча кончалась бы у него через пять
   * секунд после переезда (06.12.2026).
   */
  @Test
  void aMemberAlreadyRecoveringGetsAWholeWindowWhenTheMeetingMoves() {
    var room = recoveringGuestOnHel();
    var guest = recovering(room).id;
    long window = config.recoverySeconds() * 1000L;
    now.addAndGet(window - 5_000);
    assertThat(room.members.get(guest).recoveryDeadline - now.get()).isEqualTo(5_000);

    nodes.down("hel", true);
    media.evacuate("hel");

    var moved = rooms.read(room.id);
    assertThat(moved.mediaNode).isEqualTo("fra");
    assertThat(moved.members.get(guest).status).isEqualTo(RoomState.Status.RECOVERING);
    assertThat(moved.members.get(guest).recoveryDeadline)
        .isGreaterThanOrEqualTo(now.get() + window);
  }

  /** Срок дальше целого окна переезд не укорачивает. */
  @Test
  void aLongerRecoveryDeadlineSurvivesTheMove() {
    var room = recoveringGuestOnHel();
    var guest = recovering(room).id;
    long window = config.recoverySeconds() * 1000L;
    long far = now.get() + window + 60_000;
    room.members.get(guest).recoveryDeadline = far;
    repository.save(room, now.get());

    nodes.down("hel", true);
    media.evacuate("hel");

    var moved = rooms.read(room.id);
    assertThat(moved.mediaNode).isEqualTo("fra");
    assertThat(moved.members.get(guest).recoveryDeadline).isEqualTo(far);
  }

  /** Ручной выбор при создании (Р-101): узел уважается; занятый — замена со словами, не отказ. */
  @Test
  void aManualNodeIsHonouredAndAFallbackIsNamedWhenItCannotBe() {
    var host = rooms.create(manual("hel"));
    assertThat(rooms.read(host.roomId()).mediaNode).isEqualTo("hel");
    assertThat(host.nodeFallback()).isNull();

    nodes.down("hel", true);
    var fallen = rooms.create(manual("hel"));
    assertThat(rooms.read(fallen.roomId()).mediaNode).isEqualTo("fra");
    assertThat(fallen.nodeFallback())
        .isEqualTo(new dev.mikki.stream.room.Contracts.NodeFallback("hel", "fra"));
    // Авто с тем же исходом — без плашки: человек ничего не просил.
    assertThat(rooms.create(create("hel")).nodeFallback()).isNull();
  }

  /** Своя команда на каждый вызов: одинаковый commandId вернул бы квитанцию прошлого входа. */
  Create manual(String node) {
    return new Create(
        UUID.randomUUID(), "Встреча", "Организатор", false, null, node, null, true, null);
  }

  /**
   * Ручной перевод идущей встречи (Р-104): создатель — да, гость — нет; те же проверки, что у
   * узлов.
   */
  @Test
  void theCreatorMovesTheMeetingAndEveryoneReconnectsThere() {
    var host = rooms.create(create("fra"));
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
    media.observe(
        host.roomId(),
        Map.of(host.participantId(), "PA_1", guest.participantId(), "PA_2"),
        now.incrementAndGet());
    assertThat(host.snapshot().you().can()).contains("media.move");
    assertThat(rooms.snapshot(guest.roomId(), guest.credential()).you().can())
        .doesNotContain("media.move");

    assertThatThrownBy(
            () -> media.move(guest.roomId(), guest.credential(), UUID.randomUUID(), "hel"))
        .isInstanceOf(Problem.class)
        .satisfies(e -> assertThat(((Problem) e).status()).isEqualTo(403));
    assertThatThrownBy(() -> media.move(host.roomId(), host.credential(), UUID.randomUUID(), "msk"))
        .isInstanceOf(Problem.class)
        .satisfies(e -> assertThat(((Problem) e).code()).isEqualTo("NODE_UNAVAILABLE"));
    // Тот же узел — успех без переезда.
    assertThat(media.move(host.roomId(), host.credential(), UUID.randomUUID(), "fra").ok())
        .isTrue();
    assertThat(rooms.read(host.roomId()).mediaMoves).isNull();

    var ack = media.move(host.roomId(), host.credential(), UUID.randomUUID(), "hel");
    assertThat(ack.ok()).isTrue();
    var moved = rooms.read(host.roomId());
    assertThat(moved.mediaNode).isEqualTo("hel");
    assertThat(moved.mediaMoves).isEqualTo(1);
    assertThat(moved.members.values()).allMatch(m -> m.status == RoomState.Status.RECOVERING);
    assertThat(
            new MediaGateway(config, nodes, repository)
                .token(moved, moved.members.get(guest.participantId()))
                .url())
        .isEqualTo("wss://rtc-hel.test");

    // Пока люди восстанавливаются — второй перевод не принимается; после — не чаще раза в минуту.
    assertThatThrownBy(() -> media.move(host.roomId(), host.credential(), UUID.randomUUID(), "fra"))
        .isInstanceOf(Problem.class)
        .satisfies(e -> assertThat(((Problem) e).code()).isEqualTo("MEDIA_MOVE_BUSY"));
    media.observe(
        host.roomId(),
        Map.of(host.participantId(), "PB_1", guest.participantId(), "PB_2"),
        now.incrementAndGet());
    assertThatThrownBy(() -> media.move(host.roomId(), host.credential(), UUID.randomUUID(), "fra"))
        .isInstanceOf(Problem.class)
        .satisfies(e -> assertThat(((Problem) e).code()).isEqualTo("MEDIA_MOVE_RATE"));
    now.addAndGet(MediaService.MOVE_INTERVAL_MS);
    assertThat(media.move(host.roomId(), host.credential(), UUID.randomUUID(), "fra").ok())
        .isTrue();
    assertThat(rooms.read(host.roomId()).mediaMoves).isEqualTo(2);
    // Мёртвый или дренируемый узел — отказ словами, а не переезд в никуда. Люди сначала
    // возвращаются на связь (иначе окно восстановления истекло бы вместе с минутой ожидания).
    media.observe(
        host.roomId(),
        Map.of(host.participantId(), "PC_1", guest.participantId(), "PC_2"),
        now.incrementAndGet());
    now.addAndGet(MediaService.MOVE_INTERVAL_MS);
    nodes.down("hel", true);
    assertThatThrownBy(() -> media.move(host.roomId(), host.credential(), UUID.randomUUID(), "hel"))
        .isInstanceOf(Problem.class)
        .satisfies(e -> assertThat(((Problem) e).code()).isEqualTo("NODE_UNAVAILABLE"));
  }

  /**
   * Общего предела встреч нет (Р-135): сорок встреч разом создаются, в каждую входят, и дверь
   * пустой встречи не закрывается тем, что сорок других идут. Пределы антибота (10 в час с адреса,
   * 6 с профиля) — про создателя, а не про сервер; здесь создатель — служба без адреса.
   */
  @Test
  void fortyMeetingsAtOnceAreAllAdmittedWithoutAnyCountLimit() throws Exception {
    var created =
        new java.util.concurrent.CopyOnWriteArrayList<dev.mikki.stream.room.Contracts.Admission>();
    try (var pool = java.util.concurrent.Executors.newFixedThreadPool(8)) {
      var futures = new java.util.ArrayList<java.util.concurrent.Future<?>>();
      for (int i = 0; i < 40; i++)
        futures.add(pool.submit(() -> created.add(rooms.create(create(null)))));
      for (var future : futures) future.get();
    }
    assertThat(created).hasSize(40);
    assertThat(created.stream().map(dev.mikki.stream.room.Contracts.Admission::roomId).distinct())
        .hasSize(40);
    // Пачка расходится по узлам: каждая поставленная встреча резервирует свою долю, пока её нет в
    // метриках (Р-135), — и ни одной не отказано.
    assertThat(
            created.stream()
                .map(a -> rooms.read(a.roomId()).mediaNode)
                .collect(java.util.stream.Collectors.toSet()))
        .containsExactlyInAnyOrder("fra", "hel");
    // Каждая — с человеком на связи, то есть по-настоящему идёт.
    for (var host : created)
      media.observe(
          host.roomId(),
          Map.of(host.participantId(), "PA_" + host.roomId()),
          now.incrementAndGet());
    now.addAndGet(RoomState.FRESH_MS + 1);
    assertThat(repository.all().stream().filter(r -> r.busy(now.get()))).hasSize(40);
    // Сорок первая: создаётся, стоит пустой дольше 30 с — и всё равно пускает гостя.
    var late = rooms.create(create(null));
    now.addAndGet(RoomState.FRESH_MS + 1);
    assertThat(rooms.read(late.roomId()).busy(now.get())).isFalse();
    var guest =
        rooms.join(
            late.roomId(),
            new Join(UUID.randomUUID(), late.inviteUrl().split("invite=")[1], "Гость"));
    assertThat(guest.participantId()).isNotBlank();
    for (var host : created)
      assertThat(
              rooms.join(
                  host.roomId(),
                  new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость")))
          .isNotNull();
  }

  /**
   * Перегруженный узел новых встреч не берёт, пока у другого есть запас: встреча идёт на следующий
   * ближайший; ручной выбор — замена со словами (Р-101). Запаса нет нигде — встреча всё равно
   * создаётся, на наименее загруженном узле, а не отказ (Р-135).
   */
  @Test
  void aHotNodeSpillsNewMeetingsOverAndASaturatedFleetStillAdmits() {
    nodes.load("hel", cpu(0.85));
    assertThat(nodes.levelOf(nodes.resolve("hel")).state()).isEqualTo("full");
    var spilled = rooms.create(create("hel"));
    assertThat(rooms.read(spilled.roomId()).mediaNode).isEqualTo("fra");
    assertThat(spilled.nodeFallback()).isNull();
    var manual = rooms.create(manual("hel"));
    assertThat(rooms.read(manual.roomId()).mediaNode).isEqualTo("fra");
    assertThat(manual.nodeFallback())
        .isEqualTo(new dev.mikki.stream.room.Contracts.NodeFallback("hel", "fra"));

    nodes.load("fra", cpu(0.95));
    assertThat(nodes.saturated()).isTrue();
    for (int i = 0; i < 5; i++) {
      var admitted = rooms.create(create("hel"));
      // hel (85 %) свободнее fra (95 %) — туда, хоть и горячий.
      assertThat(rooms.read(admitted.roomId()).mediaNode).isEqualTo("hel");
      assertThat(
              rooms.join(
                  admitted.roomId(),
                  new Join(UUID.randomUUID(), admitted.inviteUrl().split("invite=")[1], "Гость")))
          .isNotNull();
    }
  }

  /**
   * Идущая встреча ради нагрузки не переезжает (Р-102): узел стал горячим — люди остаются, новые
   * входят туда же; переезжает она только со смертью узла.
   */
  @Test
  void aRunningMeetingStaysOnItsHotNodeAndMovesOnlyWhenTheNodeDies() {
    var host = rooms.create(create("hel"));
    media.observe(host.roomId(), Map.of(host.participantId(), "PA_1"), now.incrementAndGet());
    nodes.load("hel", cpu(0.99));
    nodes.load("hel", cpu(0.99));
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
    assertThat(guest.snapshot().mediaNode()).isEqualTo("hel");
    var room = rooms.read(host.roomId());
    assertThat(room.mediaNode).isEqualTo("hel");
    assertThat(room.mediaMoves).isNull();
    assertThat(
            new MediaGateway(config, nodes, repository)
                .token(room, room.members.get(guest.participantId()))
                .url())
        .isEqualTo("wss://rtc-hel.test");

    nodes.down("hel", true);
    media.evacuate("hel");
    var moved = rooms.read(host.roomId());
    assertThat(moved.mediaNode).isEqualTo("fra");
    assertThat(moved.mediaMoves).isEqualTo(1);
  }

  /** Тело теста, которому можно бросать. */
  interface Body {
    void run() throws Exception;
  }

  /** hel на время теста — 2 ядра, 30 мест; реестр общий, поэтому после — как был. */
  void withSmallHel(Body body) throws Exception {
    var original = Files.readString(REGISTRY);
    Files.writeString(
        REGISTRY,
        original.replace(
            "\"maxRooms\":2,\"enabled\":true}", "\"maxRooms\":2,\"enabled\":true,\"cores\":2}"));
    var stamp = System.currentTimeMillis() + 1_000;
    Files.setLastModifiedTime(REGISTRY, java.nio.file.attribute.FileTime.fromMillis(stamp));
    now.addAndGet(120_000);
    try {
      assertThat(nodes.resolve("hel").cores()).isEqualTo(2);
      body.run();
    } finally {
      failMove = null;
      Files.writeString(REGISTRY, original);
      Files.setLastModifiedTime(REGISTRY, java.nio.file.attribute.FileTime.fromMillis(stamp + 1));
      now.addAndGet(120_000);
      assertThat(nodes.resolve("hel").cores()).isZero();
    }
  }

  /** Встреча на fra, в которой {@code people} человек на связи. */
  String meeting(int people) {
    var host = rooms.create(create("fra"));
    var invite = host.inviteUrl().split("invite=")[1];
    var present = new java.util.HashMap<String, String>();
    present.put(host.participantId(), "PA_0");
    for (int i = 1; i < people; i++)
      present.put(
          rooms
              .join(host.roomId(), new Join(UUID.randomUUID(), invite, "Гость " + i))
              .participantId(),
          "PA_" + i);
    media.observe(host.roomId(), present, now.incrementAndGet());
    var room = rooms.read(host.roomId());
    assertThat(room.mediaNode).isEqualTo("fra");
    assertThat(room.members.values())
        .filteredOn(m -> m.status == RoomState.Status.CONNECTED)
        .hasSize(people);
    return host.roomId();
  }

  /**
   * Узел умер, а встреча не помещается ни на один живой (05.12.2026): она остаётся, где была, —
   * людей не гоняют переподключаться на узел, который их не вынесет; проход повторяется каждым
   * опросом, и встреча уезжает, как только место нашлось. Журнал об этом — не на каждом проходе.
   */
  @Test
  @org.junit.jupiter.api.extension.ExtendWith(
      org.springframework.boot.test.system.OutputCaptureExtension.class)
  void aMeetingThatFitsNoLiveNodeStaysOnTheDeadOneUntilOneDoes(
      org.springframework.boot.test.system.CapturedOutput output) throws Exception {
    withSmallHel(
        () -> {
          var id = meeting(3);
          // На hel уже 28 человек (ЦП спокоен — не горячий): трое не помещаются.
          nodes.load("hel", new MediaNodes.Sample(2, 28, 0.2, 0, 10, 0.3, 0.3, 300));
          assertThat(nodes.hot("hel")).isFalse();
          nodes.down("fra", true);
          media.evacuate("fra");
          media.evacuate("fra");
          var stayed = rooms.read(id);
          assertThat(stayed.mediaNode).isEqualTo("fra");
          assertThat(stayed.mediaMoves).isNull();
          assertThat(stayed.members.values()).allMatch(m -> m.status == RoomState.Status.CONNECTED);
          assertThat(output.getAll().split("stays on dead node fra: no node fits 3 people", -1))
              .hasSize(2);

          // Место освободилось — следующий проход её увозит.
          nodes.load("hel", new MediaNodes.Sample(2, 27, 0.2, 0, 10, 0.3, 0.3, 300));
          media.evacuate("fra");
          var moved = rooms.read(id);
          assertThat(moved.mediaNode).isEqualTo("hel");
          assertThat(moved.mediaMoves).isEqualTo(1);
          assertThat(moved.members.values()).allMatch(m -> m.status == RoomState.Status.RECOVERING);
        });
  }

  /**
   * Порядок переезда — от большей встречи к меньшей, а не как база отдала строки: на 30 мест
   * уезжают 20 и 4, встреча на 12 ждёт (20 + 12 > 30). В каком порядке встречи создавались — всё
   * равно.
   */
  @Test
  void theLargestMeetingClaimsScarceSeatsFirstWhateverTheRowOrder() throws Exception {
    withSmallHel(
        () -> {
          for (var sizes : List.of(List.of(4, 12, 20), List.of(20, 12, 4))) {
            jdbc.sql("DELETE FROM rooms").update();
            nodes.down("fra", false);
            calm();
            var ids = new java.util.HashMap<Integer, String>();
            for (var size : sizes) ids.put(size, meeting(size));
            nodes.down("fra", true);
            media.evacuate("fra");
            assertThat(rooms.read(ids.get(20)).mediaNode).as("20 of " + sizes).isEqualTo("hel");
            assertThat(rooms.read(ids.get(4)).mediaNode).as("4 of " + sizes).isEqualTo("hel");
            assertThat(rooms.read(ids.get(12)).mediaNode).as("12 of " + sizes).isEqualTo("fra");
            assertThat(rooms.read(ids.get(12)).mediaMoves).isNull();
          }
        });
  }

  /**
   * Переезд одной встречи упал — остальные всё равно переезжают, а места упавшей сразу
   * освобождаются: её же резерв не держит их до следующего прохода.
   */
  @Test
  void aMoveThatFailsReleasesItsSeatsAndTheOthersStillMove() throws Exception {
    withSmallHel(
        () -> {
          var big = meeting(20);
          var small = meeting(4);
          nodes.down("fra", true);
          failMove = big;
          media.evacuate("fra");
          assertThat(rooms.read(big).mediaNode).isEqualTo("fra");
          assertThat(rooms.read(big).mediaMoves).isNull();
          assertThat(rooms.read(small).mediaNode).isEqualTo("hel");
          // Заняты только 4 места встречи, что уехала: 26 свободны.
          assertThat(nodes.refuge("probe", "fra", 26)).map(n -> n.id()).contains("hel");
          nodes.release("hel", "probe");
          // Сбой прошёл — следующий проход увозит и её.
          failMove = null;
          media.evacuate("fra");
          assertThat(rooms.read(big).mediaNode).isEqualTo("hel");
          assertThat(rooms.read(big).mediaMoves).isEqualTo(1);
        });
  }

  @Test
  void capabilitiesListTheNodesPeopleCanMeasureControlFirst() {
    var caps = api.capabilities();
    assertThat(caps.nodes())
        .extracting(ApiController.MediaNodeInfo::id)
        .containsExactly("fra", "hel");
    assertThat(caps.nodes().get(1))
        .extracting(
            n -> n.title().get("ru"),
            ApiController.MediaNodeInfo::rtcUrl,
            ApiController.MediaNodeInfo::probeUrl,
            ApiController.MediaNodeInfo::stun,
            ApiController.MediaNodeInfo::control)
        .containsExactly(
            "Хельсинки",
            "wss://rtc-hel.test",
            "https://hel.test",
            "stun:turn-hel.test:3478",
            false);
    nodes.down("hel", true);
    assertThat(api.capabilities().nodes())
        .extracting(ApiController.MediaNodeInfo::id)
        .containsExactly("fra");
  }
}
