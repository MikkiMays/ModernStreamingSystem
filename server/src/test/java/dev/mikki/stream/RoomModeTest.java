package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.E2ee;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

/**
 * Режим встречи (Р-176): шифрованная она или открытая, решается один раз — при создании, по флагу
 * сервера, просьбе и умениям клиента — и живёт в столбце {@code rooms.e2ee}, а не в записи комнаты.
 * Просьбу о шифровании ядро либо выполняет, либо отказывает; открытой встречи вместо шифрованной
 * оно не создаёт.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:mode;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
class RoomModeTest {
  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaNodes nodes;
  @Autowired RateLimits limits;
  @Autowired JdbcClient jdbc;
  @MockitoSpyBean StreamProperties config;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  static final Set<String> ABLE = Set.of(ClientCaps.E2EE1);

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
  }

  /** Флаг сервера {@code E2EE} — как после перезапуска ядра с другим значением. */
  void flag(E2ee value) {
    doReturn(value).when(config).e2ee();
  }

  static Create request(Boolean e2ee) {
    return new Create(UUID.randomUUID(), "Планёрка", "Анна", false, null, null, null, null, e2ee);
  }

  static Entrant able(boolean able) {
    return able ? Entrant.UNKNOWN.able(ABLE) : Entrant.UNKNOWN;
  }

  Admission encrypted() {
    flag(E2ee.OPTIN);
    return rooms.create(request(true), able(true));
  }

  /** Столбец как он есть в базе. */
  int column(String roomId) {
    return jdbc.sql("SELECT e2ee FROM rooms WHERE id=?")
        .param(roomId)
        .query(Integer.class)
        .single();
  }

  long count(String table) {
    return jdbc.sql("SELECT COUNT(*) FROM " + table).query(Long.class).single();
  }

  static String code(Throwable thrown) {
    assertThat(thrown).isInstanceOf(Problem.class);
    return ((Problem) thrown).code();
  }

  /** Чем кончилось создание: режим новой встречи или код отказа. */
  String outcome(java.util.function.Supplier<Admission> create) {
    Admission admission;
    try {
      admission = create.get();
    } catch (Problem refused) {
      assertThat(refused.status()).isEqualTo(409);
      return refused.code();
    }
    var room = repository.get(admission.roomId(), false);
    assertThat(room.mode()).isEqualTo(column(admission.roomId()));
    assertThat(room.encrypted()).isEqualTo(room.mode() > 0);
    return room.encrypted() ? "шифрованная" : "открытая";
  }

  /** Таблица решений: флаг, просьба, умение клиента. */
  @ParameterizedTest
  @CsvSource({
    "OFF,      ,      нет, открытая",
    "OFF,      ,      да,  открытая",
    "OFF,      true,  нет, E2EE_UNAVAILABLE",
    "OFF,      true,  да,  E2EE_UNAVAILABLE",
    "OFF,      false, нет, открытая",
    "OFF,      false, да,  открытая",
    "OPTIN,    ,      нет, открытая",
    "OPTIN,    ,      да,  открытая",
    "OPTIN,    true,  нет, E2EE_CLIENT_REQUIRED",
    "OPTIN,    true,  да,  шифрованная",
    "OPTIN,    false, нет, открытая",
    "OPTIN,    false, да,  открытая",
    "DEFAULT,  ,      нет, открытая",
    "DEFAULT,  ,      да,  шифрованная",
    "DEFAULT,  true,  нет, E2EE_CLIENT_REQUIRED",
    "DEFAULT,  true,  да,  шифрованная",
    "DEFAULT,  false, нет, открытая",
    "DEFAULT,  false, да,  открытая",
    "REQUIRED, ,      нет, E2EE_CLIENT_REQUIRED",
    "REQUIRED, ,      да,  шифрованная",
    "REQUIRED, true,  нет, E2EE_CLIENT_REQUIRED",
    "REQUIRED, true,  да,  шифрованная",
    "REQUIRED, false, нет, E2EE_REQUIRED",
    "REQUIRED, false, да,  E2EE_REQUIRED",
  })
  void theModeIsDecidedAtCreation(E2ee flag, Boolean asked, String able, String outcome) {
    flag(flag);
    assertThat(outcome(() -> rooms.create(request(asked), able(able.equals("да")))))
        .isEqualTo(outcome);
  }

  /** Встреча беседы Telegram просьбы не несёт: решают флаг и умение клиента. */
  @ParameterizedTest
  @CsvSource({
    "OFF,      нет, открытая",
    "OFF,      да,  открытая",
    "OPTIN,    нет, открытая",
    "OPTIN,    да,  открытая",
    "DEFAULT,  нет, открытая",
    "DEFAULT,  да,  шифрованная",
    "REQUIRED, нет, E2EE_CLIENT_REQUIRED",
    "REQUIRED, да,  шифрованная",
  })
  void aPlaceMeetingIsDecidedAsUnnamed(E2ee flag, String able, String outcome) {
    flag(flag);
    var admin =
        new Entrant(Secrets.hash("identity:" + UUID.randomUUID()), null)
            .able(able.equals("да") ? ABLE : Set.of());
    assertThat(
            outcome(
                () ->
                    rooms.createByIdentity(
                        new Create(UUID.randomUUID(), "Встреча беседы", "Анна", false),
                        new RoomService.Look("telegram", null),
                        admin)))
        .isEqualTo(outcome);
  }

  /**
   * Отказ создания не оставляет следа: ни встречи, ни расписки, ни шага предела часа — и не выводит
   * человека из встречи, которую он согласился покинуть.
   */
  @Test
  void aRefusedCreationLeavesNoTrace() {
    var address = "198.51.100.17";
    var profile = Secrets.hash("профиль " + UUID.randomUUID());
    var seated =
        rooms.create(
            new Create(UUID.randomUUID(), "Прежняя", "Анна", false),
            new Entrant(profile, null, address));
    var elsewhere = stored(seated.roomId());
    var hourly = config.abuse();
    assertThat(limits.count("rooms:ip:" + address, hourly.perIp().roomsCreated())).isEqualTo(1);
    long receipts = count("command_receipts");
    long events = count("room_events");
    var leaving = new Entrant(profile, seated.roomId(), address);

    flag(E2ee.OFF);
    assertThat(code(catchThrowable(() -> rooms.create(request(true), leaving.able(ABLE)))))
        .isEqualTo("E2EE_UNAVAILABLE");
    flag(E2ee.OPTIN);
    assertThat(code(catchThrowable(() -> rooms.create(request(true), leaving))))
        .isEqualTo("E2EE_CLIENT_REQUIRED");
    flag(E2ee.REQUIRED);
    assertThat(code(catchThrowable(() -> rooms.create(request(false), leaving.able(ABLE)))))
        .isEqualTo("E2EE_REQUIRED");

    assertThat(count("rooms")).isEqualTo(1);
    assertThat(count("command_receipts")).isEqualTo(receipts);
    assertThat(count("room_events")).isEqualTo(events);
    assertThat(limits.count("rooms:ip:" + address, hourly.perIp().roomsCreated())).isEqualTo(1);
    assertThat(limits.count("rooms:profile:" + profile, hourly.perProfile().roomsCreated()))
        .isEqualTo(1);
    assertThat(stored(seated.roomId())).isEqualTo(elsewhere);
  }

  /** Повтор принятого создания отдаёт ту же встречу в том же режиме, какой бы флаг ни стоял. */
  @Test
  void aRepeatedCreationKeepsItsMode() {
    flag(E2ee.OPTIN);
    var wanted = request(true);
    var first = rooms.create(wanted, able(true));
    flag(E2ee.OFF);
    assertThat(rooms.create(wanted, able(true))).isEqualTo(first);
    assertThat(column(first.roomId())).isEqualTo(1);

    flag(E2ee.OFF);
    var plain = request(null);
    var open = rooms.create(plain, able(true));
    flag(E2ee.REQUIRED);
    assertThat(rooms.create(plain, able(true))).isEqualTo(open);
    assertThat(column(open.roomId())).isZero();
    assertThat(count("rooms")).isEqualTo(2);
  }

  /**
   * Просьба без поля {@code e2ee} пишется в отпечаток расписки ровно так, как писало её ядро до
   * этого поля: повтор создания, начатого до выкатки или отката, — тот же запрос, а не другой.
   */
  @Test
  void anUnnamedRequestKeepsItsReceiptFingerprint() {
    var id = UUID.randomUUID();
    assertThat(Json.write(new Create(id, "Планёрка", "Анна", true)))
        .isEqualTo(
            "{\"commandId\":\""
                + id
                + "\",\"title\":\"Планёрка\",\"name\":\"Анна\",\"approvalRequired\":true,"
                + "\"integrationsAllowed\":null,\"preferredNode\":null,\"measurements\":null,"
                + "\"manual\":null}");
  }

  /** Режим не меняют ни команды, ни настройки, ни конец встречи, ни открытие заново. */
  @Test
  void theModeOutlivesEverythingThatHappensToTheMeeting() {
    var host = encrypted();
    var guest =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Борис"),
            able(true));
    assertThat(column(host.roomId())).isEqualTo(1);
    command(host, "self.deafen", "true");
    assertThat(column(host.roomId())).isEqualTo(1);
    command(host, "invite.create", null);
    command(guest, "leave", null);
    rooms.roomSettings(host.roomId(), host.credential(), new RoomSettings("Другое имя", true));
    rooms.integrationSettings(host.roomId(), host.credential(), false);
    assertThat(column(host.roomId())).isEqualTo(1);
    flag(E2ee.OFF);
    command(host, "close", null);
    assertThat(column(host.roomId())).isEqualTo(1);

    var again =
        rooms.joinSaved(
            host.roomId(), host.participantId(), new Rejoin(UUID.randomUUID(), "Анна"), able(true));
    assertThat(rooms.read(again.roomId()).closedAt).isNull();
    assertThat(column(host.roomId())).isEqualTo(1);
    assertThat(rooms.read(host.roomId()).encrypted()).isTrue();
  }

  /** {@code save} столбец не пишет, что бы ни стояло в записи, — ни вверх, ни вниз. */
  @Test
  void savingNeverTouchesTheColumn() {
    var host = encrypted();
    var room = repository.get(host.roomId(), false);
    room.e2ee = 0;
    room.title = "Переименована";
    repository.save(room, now.get());
    assertThat(column(host.roomId())).isEqualTo(1);
    assertThat(rooms.read(host.roomId()).title).isEqualTo("Переименована");

    flag(E2ee.OFF);
    var plain = rooms.create(request(null));
    var open = repository.get(plain.roomId(), false);
    open.e2ee = 1;
    repository.save(open, now.get());
    assertThat(column(plain.roomId())).isZero();
  }

  /** В записи комнаты режима нет: ядро прежнего выпуска стёрло бы незнакомое поле. */
  @Test
  void theModeIsNotPartOfTheRecord() {
    var host = encrypted();
    assertNoField(stored(host.roomId()), "e2ee", "encrypted", "mode");
    assertNoField(Json.write(rooms.read(host.roomId())), "e2ee", "encrypted", "mode");
  }

  /**
   * Все чтения репозитория знают режим; запись мимо репозитория — нет, и молча открытой не слывёт.
   */
  @Test
  void onlyTheRepositoryKnowsTheMode() {
    var host = encrypted();
    flag(E2ee.OFF);
    var plain = rooms.create(request(null));
    assertThat(repository.get(host.roomId(), true).mode()).isEqualTo(1);
    var modes = new HashMap<String, Integer>();
    for (var room : repository.all()) modes.put(room.id, room.mode());
    assertThat(modes)
        .containsExactlyInAnyOrderEntriesOf(Map.of(host.roomId(), 1, plain.roomId(), 0));

    assertThatThrownBy(() -> new RoomState().encrypted())
        .isInstanceOf(IllegalStateException.class)
        .hasMessage("режим встречи не загружен");
    assertThatThrownBy(() -> new RoomState().mode()).isInstanceOf(IllegalStateException.class);
    var copy = Json.read(stored(host.roomId()), RoomState.class);
    assertThatThrownBy(copy::encrypted).isInstanceOf(IllegalStateException.class);
    copy.id = UUID.randomUUID().toString();
    copy.code = "000000001";
    assertThatThrownBy(() -> repository.insert(copy, now.get()))
        .isInstanceOf(IllegalStateException.class);
    assertThat(count("rooms")).isEqualTo(2);
  }

  // Снимок и токен ------------------------------------------------------------------------------

  /**
   * Режим в снимке видит всякий, у кого есть пропуск: и сидящий, и ожидающий у двери, и вышедший.
   */
  @Test
  void theSnapshotNamesTheMode() {
    var host = encrypted();
    rooms.roomSettings(host.roomId(), host.credential(), new RoomSettings("Планёрка", true));
    var invite = host.inviteUrl().split("invite=")[1];
    var waiting =
        rooms.join(host.roomId(), new Join(UUID.randomUUID(), invite, "Борис"), able(true));
    assertThat(rooms.read(host.roomId()).members.get(waiting.participantId()).status)
        .isEqualTo(RoomState.Status.WAITING);

    assertThat(host.snapshot().e2ee()).isEqualTo(1);
    assertThat(waiting.snapshot().e2ee()).isEqualTo(1);
    assertThat(rooms.snapshot(host.roomId(), host.credential()).e2ee()).isEqualTo(1);
    var behindTheDoor = rooms.snapshot(host.roomId(), waiting.credential());
    assertThat(behindTheDoor.e2ee()).isEqualTo(1);
    assertThat(behindTheDoor.participants()).hasSize(1);
    assertThat(Json.tree(Json.write(behindTheDoor)).path("e2ee").asInt()).isEqualTo(1);
    command(host, "leave", null);
    assertThat(rooms.snapshot(host.roomId(), host.credential()).e2ee()).isEqualTo(1);
  }

  /** Снимок открытой встречи — прежний: незнакомого поля в нём нет ни у кого. */
  @Test
  void theSnapshotOfAnOpenMeetingIsUnchanged() {
    flag(E2ee.OPTIN);
    var host = rooms.create(request(null), able(true));
    assertThat(host.snapshot().e2ee()).isNull();
    assertNoField(Json.write(host), "e2ee");
    assertNoField(Json.write(rooms.snapshot(host.roomId(), host.credential())), "e2ee");
    command(host, "leave", null);
    assertNoField(Json.write(rooms.snapshot(host.roomId(), host.credential())), "e2ee");
  }

  /** Имя, которым токен медиа называет участника медиасерверу; пусто — не называет никак. */
  String nameInToken(Admission who) {
    var room = repository.get(who.roomId(), false);
    var token =
        new MediaGateway(config, nodes, repository)
            .token(room, room.members.get(who.participantId()))
            .token();
    var claims =
        new String(
            Base64.getUrlDecoder().decode(token.split("\\.")[1]),
            java.nio.charset.StandardCharsets.UTF_8);
    assertThat(Json.tree(claims).path("sub").asText()).isEqualTo(who.participantId());
    return Json.tree(claims).path("name").asText("");
  }

  /** Медиасервер имён людей шифрованной встречи не знает; бот и открытая встреча — как были. */
  @Test
  void theMediaTokenOfAnEncryptedMeetingHasNoName() {
    var host = encrypted();
    var music = rooms.addMusicService(host.roomId(), UUID.randomUUID());
    assertThat(nameInToken(host)).isEmpty();
    assertThat(nameInToken(music)).isEqualTo("Музыка");

    flag(E2ee.OFF);
    var open = rooms.create(request(null));
    var openMusic = rooms.addMusicService(open.roomId(), UUID.randomUUID());
    assertThat(nameInToken(open)).isEqualTo("Анна");
    assertThat(nameInToken(openMusic)).isEqualTo("Музыка");
  }

  Ack command(Admission by, String type, String text) {
    now.incrementAndGet();
    return rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, text, null, 0));
  }

  /**
   * Полей с такими именами в JSON нет ни на какой глубине. Подстроку здесь искать нельзя: в JSON
   * полно случайных строк, и {@code e2ee} — четыре шестнадцатеричные цифры — в них изредка
   * встречается.
   */
  static void assertNoField(String json, String... names) {
    for (var name : names) assertThat(Json.tree(json).findValue(name)).as("поле %s", name).isNull();
  }

  String stored(String roomId) {
    return jdbc.sql("SELECT state FROM rooms WHERE id=?")
        .param(roomId)
        .query(String.class)
        .single();
  }
}
