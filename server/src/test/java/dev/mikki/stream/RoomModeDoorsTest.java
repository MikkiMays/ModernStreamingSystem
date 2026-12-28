package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.E2ee;
import dev.mikki.stream.config.StreamProperties.E2eeChat;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Function;
import java.util.function.Supplier;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.util.AopTestUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * В шифрованную встречу входит только клиент, который умеет шифровать (Р-176), — какой бы дверью он
 * ни шёл. Отказ приходит тому, кто уже предъявил верное приглашение, код или пропуск, и не
 * оставляет следа: ни строки участника, ни расписки, ни события, ни выхода из другой встречи.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:modedoors;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off"
    })
@ActiveProfiles("local")
class RoomModeDoorsTest {
  @Autowired RoomService rooms;
  @Autowired FavoriteService favorites;
  @Autowired MediaService media;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @MockitoSpyBean StreamProperties config;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());
  MockMvc mvc;

  static final Set<String> ABLE = Set.of(ClientCaps.E2EE1);

  /** Умения страницы, которой открыт этот режим. */
  static Set<String> caps(int mode) {
    return mode == 2 ? E2eeMeetings.WITH_CHAT : ABLE;
  }

  static final RoomService.Look TELEGRAM = new RoomService.Look("telegram", null);
  static final String REQUIRED = "E2EE_CLIENT_REQUIRED";

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(gateway.token(any(), any()))
        .thenAnswer(
            call -> new MediaToken("wss://sfu", ((RoomState.Member) call.getArgument(1)).id, 1));
    mvc = MockMvcBuilders.webAppContextSetup(web).build();
  }

  void flag(E2ee value) {
    doReturn(value).when(config).e2ee();
  }

  void chat(E2eeChat value) {
    doReturn(value).when(config).e2eeChat();
  }

  // Двери --------------------------------------------------------------------------------------

  /**
   * Все двери во встречу. У возвратов — отдельно: вошедший раньше человек идёт другой веткой, а в
   * завершённую встречу дверь ещё и открывает её заново.
   */
  enum Door {
    LINK,
    CODE,
    REJOIN,
    SAVED,
    SAVED_CLOSED,
    IDENTITY,
    IDENTITY_BACK,
    IDENTITY_CLOSED,
    GUEST,
    GUEST_BACK
  }

  /** Человек у двери: кто он (без умений) и что сделает дверь, когда он войдёт. */
  record Arrival(String roomId, Entrant who, int mode, Function<Entrant, Admission> door) {
    Admission enter(Entrant as) {
      return door.apply(as);
    }

    Admission enterAble() {
      return enter(who.able(caps(mode)));
    }
  }

  static Entrant person() {
    return new Entrant(Secrets.hash("человек " + UUID.randomUUID()), null);
  }

  static Rejoin named(String name) {
    return new Rejoin(UUID.randomUUID(), name);
  }

  static String invite(Admission host) {
    return host.inviteUrl().split("invite=")[1];
  }

  /** Обычная встреча: шифрованная — по просьбе, открытая — без неё; с чатом — режим 2. */
  Admission meeting(int mode) {
    flag(E2ee.OPTIN);
    chat(mode == 2 ? E2eeChat.ON : E2eeChat.OFF);
    var host =
        rooms.create(
            new Create(
                UUID.randomUUID(),
                "Планёрка",
                "Анна",
                false,
                null,
                null,
                null,
                null,
                mode > 0 ? true : null),
            Entrant.UNKNOWN.able(caps(mode)));
    assertThat(rooms.read(host.roomId()).mode()).isEqualTo(mode);
    return host;
  }

  /** Встреча беседы Telegram: режим решает флаг, просьбы у неё нет. */
  Admission placeMeeting(int mode) {
    flag(mode > 0 ? E2ee.DEFAULT : E2ee.OPTIN);
    chat(mode == 2 ? E2eeChat.ON : E2eeChat.OFF);
    var host =
        rooms.createByIdentity(
            new Create(UUID.randomUUID(), "Встреча беседы", "Анна", false),
            TELEGRAM,
            person().able(caps(mode)));
    assertThat(rooms.read(host.roomId()).mode()).isEqualTo(mode);
    return host;
  }

  void command(Admission by, String type) {
    now.incrementAndGet();
    rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, null, null, 0));
  }

  Arrival at(Door door, int mode) {
    var who = person();
    return switch (door) {
      case LINK -> {
        var host = meeting(mode);
        yield new Arrival(
            host.roomId(),
            who,
            mode,
            as ->
                rooms.join(host.roomId(), new Join(UUID.randomUUID(), invite(host), "Борис"), as));
      }
      case CODE -> {
        var host = meeting(mode);
        yield new Arrival(
            host.roomId(),
            who,
            mode,
            as ->
                rooms.joinCode(
                    new JoinCode(UUID.randomUUID(), host.snapshot().code(), "Борис"), as));
      }
      case REJOIN -> {
        var host = meeting(mode);
        var before = left(host, who);
        yield new Arrival(
            host.roomId(),
            who,
            mode,
            as -> rooms.rejoin(host.roomId(), before.credential(), named("Борис"), as));
      }
      case SAVED, SAVED_CLOSED -> {
        var host = meeting(mode);
        var before = left(host, who);
        if (door == Door.SAVED_CLOSED) command(host, "close");
        yield new Arrival(
            host.roomId(),
            who,
            mode,
            as -> rooms.joinSaved(host.roomId(), before.participantId(), named("Борис"), as));
      }
      case IDENTITY, IDENTITY_BACK, IDENTITY_CLOSED -> {
        var host = placeMeeting(mode);
        Function<Entrant, Admission> enter =
            as -> rooms.enterByIdentity(host.roomId(), named("Борис"), true, TELEGRAM, as);
        if (door == Door.IDENTITY_BACK) command(enter.apply(who.able(caps(mode))), "leave");
        if (door == Door.IDENTITY_CLOSED) command(host, "close");
        yield new Arrival(host.roomId(), who, mode, enter);
      }
      case GUEST -> {
        var host = placeMeeting(mode);
        yield new Arrival(
            host.roomId(),
            who,
            mode,
            as -> rooms.enterGuest(host.roomId(), named("Борис"), "Анна", null, as));
      }
      case GUEST_BACK -> {
        var host = placeMeeting(mode);
        long entered = now.get();
        command(
            rooms.enterGuest(host.roomId(), named("Борис"), "Анна", null, who.able(caps(mode))),
            "leave");
        yield new Arrival(
            host.roomId(),
            who,
            mode,
            as -> rooms.enterGuest(host.roomId(), named("Борис"), "Анна", entered, as));
      }
    };
  }

  Admission left(Admission host, Entrant who) {
    var member =
        rooms.join(
            host.roomId(),
            new Join(UUID.randomUUID(), invite(host), "Борис"),
            who.able(E2eeMeetings.WITH_CHAT));
    command(member, "leave");
    return member;
  }

  // Проверки -----------------------------------------------------------------------------------

  static Problem refusal(ThrowingCallable call) {
    var thrown = catchThrowable(call);
    assertThat(thrown).isInstanceOf(Problem.class);
    return (Problem) thrown;
  }

  static void refused(ThrowingCallable call) {
    var refusal = refusal(call);
    assertThat(refusal.code()).isEqualTo(REQUIRED);
    assertThat(refusal.status()).isEqualTo(409);
  }

  /** Всё, что вход мог бы изменить: запись встречи, события, расписки, связи личностей. */
  Map<String, Object> trace(String roomId) {
    var trace = new LinkedHashMap<String, Object>();
    trace.put(
        "запись",
        jdbc.sql("SELECT state FROM rooms WHERE id=?").param(roomId).query(String.class).single());
    for (var table : List.of("room_events", "command_receipts", "room_identities"))
      trace.put(table, jdbc.sql("SELECT COUNT(*) FROM " + table).query(Long.class).single());
    return trace;
  }

  /**
   * Клиент без умения получает отказ на каждой двери, при любом флаге сервера, и встреча остаётся
   * ровно какой была; тот же человек с умением входит — и тогда, когда флаг уже выключен.
   */
  @ParameterizedTest
  @EnumSource(Door.class)
  void anEncryptedMeetingAdmitsOnlyAbleClients(Door door) {
    var arrival = at(door, 1);
    var before = trace(arrival.roomId());
    for (var value : E2ee.values()) {
      flag(value);
      refused(() -> arrival.enter(arrival.who()));
      refused(() -> arrival.enter(arrival.who().able(Set.of("e2ee2", "x"))));
      assertThat(trace(arrival.roomId())).isEqualTo(before);
    }
    flag(E2ee.OFF);
    var admission = arrival.enterAble();
    assertThat(admission.roomId()).isEqualTo(arrival.roomId());
    assertThat(rooms.read(admission.roomId()).members.get(admission.participantId()).status)
        .isEqualTo(RoomState.Status.JOINING);
    assertThat(rooms.read(admission.roomId()).encrypted()).isTrue();
  }

  /**
   * В встречу с чатом (Р-202) не входит и прежняя страница — та, что шифрует, но чата не
   * запечатывает: она молча теряла бы сообщения, которые остальные считают прочитанными. Обеих
   * умений ждут на каждой двери, какие бы настройки ни стояли; новая страница входит и после того,
   * как чат для новых встреч выключили.
   */
  @ParameterizedTest
  @EnumSource(Door.class)
  void aMeetingWithChatAdmitsOnlyPagesThatSealIt(Door door) {
    var arrival = at(door, 2);
    var before = trace(arrival.roomId());
    for (var value : E2ee.values())
      for (var chat : E2eeChat.values()) {
        flag(value);
        chat(chat);
        refused(() -> arrival.enter(arrival.who()));
        refused(() -> arrival.enter(arrival.who().able(Set.of(ClientCaps.E2EE1))));
        refused(() -> arrival.enter(arrival.who().able(Set.of(ClientCaps.E2EE2))));
        assertThat(trace(arrival.roomId())).isEqualTo(before);
      }
    flag(E2ee.OFF);
    chat(E2eeChat.OFF);
    var admission = arrival.enterAble();
    assertThat(admission.roomId()).isEqualTo(arrival.roomId());
    assertThat(rooms.read(admission.roomId()).mode()).isEqualTo(2);
    assertThat(rooms.read(admission.roomId()).members.get(admission.participantId()).status)
        .isEqualTo(RoomState.Status.JOINING);
  }

  /** Встреча с одобрением: прежняя страница не доходит и до ожидания у двери. */
  @Test
  void theWaitingRoomOfAMeetingWithChatAsksToo() {
    var host = meeting(2);
    rooms.roomSettings(host.roomId(), host.credential(), new RoomSettings("Планёрка", true));
    var who = person();
    var before = trace(host.roomId());
    refused(
        () ->
            rooms.join(
                host.roomId(), new Join(UUID.randomUUID(), invite(host), "Борис"), who.able(ABLE)));
    assertThat(trace(host.roomId())).isEqualTo(before);
    var waiting =
        rooms.join(
            host.roomId(), new Join(UUID.randomUUID(), invite(host), "Борис"), who.able(caps(2)));
    assertThat(rooms.read(host.roomId()).members.get(waiting.participantId()).status)
        .isEqualTo(RoomState.Status.WAITING);
    // Впустили — а медиа прежней странице с тем же пропуском всё равно нет.
    rooms.command(
        host.roomId(),
        host.credential(),
        new Command(UUID.randomUUID(), "participant.approve", null, waiting.participantId(), 0));
    refused(() -> media.token(waiting.roomId(), waiting.credential(), ABLE));
    assertThat(media.token(waiting.roomId(), waiting.credential(), caps(2)).token())
        .isEqualTo(waiting.participantId());
  }

  /** Открытая встреча умений не спрашивает — тоже при любом флаге. */
  @ParameterizedTest
  @EnumSource(Door.class)
  void anOpenMeetingAdmitsEveryone(Door door) {
    for (var value : E2ee.values()) {
      var arrival = at(door, 0);
      flag(value);
      var admission = arrival.enter(arrival.who());
      assertThat(rooms.read(admission.roomId()).members.get(admission.participantId()).status)
          .isEqualTo(RoomState.Status.JOINING);
    }
  }

  /** Согласие выйти из другой встречи отказ не исполняет; удачный вход — исполняет. */
  @ParameterizedTest
  @EnumSource(Door.class)
  void aRefusalDoesNotLeaveTheOtherMeeting(Door door) {
    var arrival = at(door, 1);
    flag(E2ee.OPTIN);
    var other =
        rooms.create(new Create(UUID.randomUUID(), "Другая", "Борис", false), arrival.who());
    var moving = new Entrant(arrival.who().profileHash(), other.roomId());
    var before = trace(other.roomId());
    refused(() -> arrival.enter(moving));
    assertThat(trace(other.roomId())).isEqualTo(before);

    arrival.enter(moving.able(ABLE));
    assertThat(rooms.read(other.roomId()).members.get(other.participantId()).status)
        .isEqualTo(RoomState.Status.LEFT);
  }

  /**
   * Умение спрашивают раньше правила «одна встреча»: иначе человека сперва звали бы выйти из другой
   * встречи и лишь потом говорили, что в эту ему не войти. С умением то же правило отвечает само —
   * значит, до него на этой двери дело доходит.
   */
  @ParameterizedTest
  @EnumSource(Door.class)
  void theCapabilityIsAskedBeforeTheOtherMeeting(Door door) {
    var arrival = at(door, 1);
    flag(E2ee.OPTIN);
    var other =
        rooms.create(new Create(UUID.randomUUID(), "Другая", "Борис", false), arrival.who());
    var staying = new Entrant(arrival.who().profileHash(), null);
    var here = trace(arrival.roomId());
    var there = trace(other.roomId());
    refused(() -> arrival.enter(staying));
    assertThat(trace(arrival.roomId())).isEqualTo(here);
    assertThat(trace(other.roomId())).isEqualTo(there);
    assertThat(rooms.read(other.roomId()).members.get(other.participantId()).status)
        .isEqualTo(RoomState.Status.JOINING);

    assertThat(refusal(() -> arrival.enter(staying.able(ABLE))).code())
        .isEqualTo("ALREADY_IN_MEETING");
  }

  /** Старый клиент профиля не присылает: умения возвращающегося — всё равно из его запроса. */
  @Test
  void aReturnWithoutAProfileStillNamesItsCapabilities() {
    var arrival = at(Door.REJOIN, 1);
    refused(() -> arrival.enter(Entrant.UNKNOWN));
    assertThat(arrival.enter(Entrant.UNKNOWN.able(ABLE)).roomId()).isEqualTo(arrival.roomId());
  }

  /** Посторонний получает тот же ответ, что и всегда: что встреча шифрованная, он не узнаёт. */
  @Test
  void aStrangerDoesNotLearnTheMode() {
    var host = meeting(1);
    var place = placeMeeting(1);
    var stranger = person();
    Map<String, ThrowingCallable> knocks = new LinkedHashMap<>();
    knocks.put(
        "INVITE_INVALID",
        () ->
            rooms.join(
                host.roomId(), new Join(UUID.randomUUID(), "x".repeat(43), "Чужой"), stranger));
    knocks.put(
        "CODE_INVALID",
        () ->
            rooms.joinCode(
                new JoinCode(UUID.randomUUID(), place.snapshot().code(), "Чужой"), stranger));
    knocks.put(
        "FORBIDDEN",
        () ->
            rooms.rejoin(
                host.roomId(), host.participantId() + ".подделка", named("Чужой"), stranger));
    knocks.put(
        "IDENTITY_UNKNOWN",
        () -> rooms.enterByIdentity(place.roomId(), named("Чужой"), false, TELEGRAM, stranger));
    knocks.put(
        "TELEGRAM_ONLY",
        () ->
            rooms.join(
                place.roomId(), new Join(UUID.randomUUID(), invite(place), "Чужой"), stranger));
    knocks.put(
        "GUEST_PASS_ENDED",
        () -> rooms.enterGuest(host.roomId(), named("Чужой"), null, null, stranger));
    for (var knock : knocks.entrySet())
      assertThat(refusal(knock.getValue()).code()).isEqualTo(knock.getKey());
    assertThat(refusal(() -> media.token(host.roomId(), "чужой.пропуск", Set.of())).code())
        .isEqualTo("FORBIDDEN");
  }

  // Токен медиа --------------------------------------------------------------------------------

  /** Токен медиа человеку — по умениям этого запроса; боту музыки — как всегда. */
  @Test
  void theMediaTokenAsksForTheSameCapability() {
    var host = meeting(1);
    var music = rooms.addMusicService(host.roomId(), UUID.randomUUID());
    for (var value : List.of(E2ee.OPTIN, E2ee.OFF)) {
      flag(value);
      refused(() -> media.token(host.roomId(), host.credential(), Set.of()));
      refused(() -> media.token(host.roomId(), host.credential()));
      assertThat(media.token(host.roomId(), host.credential(), ABLE).token())
          .isEqualTo(host.participantId());
      assertThat(media.token(music.roomId(), music.credential()).token())
          .isEqualTo(music.participantId());
    }
    var open = meeting(0);
    assertThat(media.token(open.roomId(), open.credential()).token())
        .isEqualTo(open.participantId());
  }

  // Растяжка -----------------------------------------------------------------------------------

  /**
   * Новая дверь, забывшая спросить умение, не соберёт ответа входа: это ошибка программы, а не
   * отказ человеку. Бот музыки умений не называет, и ему ответ собирается.
   */
  @Test
  void aDoorThatForgotToAskCannotAnswer() {
    var host = meeting(1);
    var music = rooms.addMusicService(host.roomId(), UUID.randomUUID());
    var room = rooms.read(host.roomId());
    var target = AopTestUtils.<RoomService>getUltimateTargetObject(rooms);
    Function<Entrant, Supplier<Admission>> answer =
        as ->
            () ->
                ReflectionTestUtils.invokeMethod(
                    target,
                    "admission",
                    room,
                    room.members.get(host.participantId()),
                    UUID.randomUUID(),
                    "",
                    as);
    assertThatThrownBy(() -> answer.apply(Entrant.UNKNOWN).get())
        .isInstanceOf(IllegalStateException.class);
    assertThat(answer.apply(Entrant.UNKNOWN.able(ABLE)).get().roomId()).isEqualTo(host.roomId());
    assertThat(music.snapshot()).isNotNull();
  }

  // Заголовок у каждой ручки -------------------------------------------------------------------

  Admission entered(MockHttpServletRequestBuilder request) throws Exception {
    return Json.read(
        mvc.perform(request.header(ClientCaps.HEADER, "e2ee1"))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString(StandardCharsets.UTF_8),
        Admission.class);
  }

  /** Без заголовка — отказ, с ним — вход; {@code request} — тот же запрос заново. */
  Admission asks(Supplier<MockHttpServletRequestBuilder> request) throws Exception {
    mvc.perform(request.get())
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value(REQUIRED));
    mvc.perform(request.get().header(ClientCaps.HEADER, "E2EE1"))
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value(REQUIRED));
    return entered(request.get());
  }

  static MockHttpServletRequestBuilder json(
      MockHttpServletRequestBuilder request, Map<String, Object> body) {
    return request.contentType(MediaType.APPLICATION_JSON).content(Json.write(body));
  }

  MockHttpServletRequestBuilder fromService(
      MockHttpServletRequestBuilder request, Map<String, Object> body) {
    return json(request, body)
        .header("X-Service-Secret", InternalKeys.service(config.internalSecret()));
  }

  @Test
  void everyPublicDoorReadsTheHeader() throws Exception {
    flag(E2ee.OPTIN);
    var create = UUID.randomUUID();
    var host =
        asks(
            () ->
                json(
                    post("/api/v1/rooms"),
                    Map.of(
                        "commandId", create, "title", "Планёрка", "name", "Анна", "e2ee", true)));
    assertThat(rooms.read(host.roomId()).encrypted()).isTrue();

    var join = UUID.randomUUID();
    var boris =
        asks(
            () ->
                json(
                    post("/api/v1/rooms/{id}/join", host.roomId()),
                    Map.of("commandId", join, "invite", invite(host), "name", "Борис")));
    var code = UUID.randomUUID();
    asks(
        () ->
            json(
                post("/api/v1/rooms/join-by-code"),
                Map.of("commandId", code, "code", host.snapshot().code(), "name", "Вера")));
    var back = UUID.randomUUID();
    asks(
        () ->
            json(
                    post("/api/v1/rooms/{id}/rejoin", host.roomId()),
                    Map.of("commandId", back, "name", "Борис"))
                .header("Authorization", "Bearer " + boris.credential()));

    var shelf = "Bearer " + "A".repeat(43);
    favorites.save(shelf, host.roomId(), host.credential());
    var saved = UUID.randomUUID();
    var again =
        asks(
            () ->
                json(
                        post("/api/v1/favorites/{id}/join", host.roomId()),
                        Map.of("commandId", saved, "name", "Анна"))
                    .header("Authorization", shelf));

    Supplier<MockHttpServletRequestBuilder> token =
        () ->
            post("/api/v1/rooms/{id}/media/token", host.roomId())
                .header("Authorization", "Bearer " + again.credential());
    mvc.perform(token.get())
        .andExpect(status().isConflict())
        .andExpect(jsonPath("$.code").value(REQUIRED));
    mvc.perform(token.get().header(ClientCaps.HEADER, "e2ee1"))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.token").value(again.participantId()));
  }

  @Test
  void everyDoorOfTheTelegramServiceReadsTheHeader() throws Exception {
    flag(E2ee.REQUIRED);
    var create = UUID.randomUUID();
    var host =
        asks(
            () ->
                fromService(
                    post("/internal/telegram/rooms"),
                    Map.of(
                        "commandId",
                        create,
                        "identity",
                        "a".repeat(43),
                        "title",
                        "Встреча беседы",
                        "name",
                        "Анна")));
    assertThat(rooms.read(host.roomId()).encrypted()).isTrue();
    var enter = UUID.randomUUID();
    asks(
        () ->
            fromService(
                post("/internal/telegram/rooms/{id}/enter", host.roomId()),
                Map.of(
                    "commandId",
                    enter,
                    "identity",
                    "b".repeat(43),
                    "name",
                    "Борис",
                    "admit",
                    true)));
    var guest = UUID.randomUUID();
    asks(
        () ->
            fromService(
                post("/internal/telegram/rooms/{id}/guest", host.roomId()),
                Map.of("commandId", guest, "identity", "c".repeat(43), "name", "Гость")));
  }
}
