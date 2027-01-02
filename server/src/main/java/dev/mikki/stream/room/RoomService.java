package dev.mikki.stream.room;

import static dev.mikki.stream.room.Contracts.*;
import static dev.mikki.stream.room.RoomState.Status.*;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.E2ee;
import dev.mikki.stream.config.StreamProperties.E2eeChat;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Permissions.Action;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import dev.mikki.stream.shared.SharedReads;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import java.util.function.Predicate;
import java.util.function.Supplier;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RoomService {
  private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(RoomService.class);
  private final RoomRepository rooms;
  private final StreamProperties config;
  private final Secrets secrets;
  private final Clock clock;
  private final GameClock games;
  private final ApplicationEventPublisher events;
  private final RateLimits limits;
  private final List<RoomObserver> observers;
  private final Maintenance maintenance;
  private final dev.mikki.stream.nodes.MediaNodes nodes;
  private final dev.mikki.stream.nodes.LossReports losses;
  private final SecureRandom codeRandom = new SecureRandom();

  /**
   * Последний номер события каждой комнаты, зафиксированный в базе этим процессом.
   *
   * <p>Секундный проход сокетов ({@code RoomSocket.catchUp}) сверяет с ним номер каждого сокета и
   * идёт в базу только за отставшими. Раньше каждый открытый сокет раз в секунду делал два запроса
   * (A13 модели угроз), и шестьсот сокетов одного ключа выбирали весь пул соединений.
   */
  private final Map<String, Long> sequences = new java.util.concurrent.ConcurrentHashMap<>();

  /**
   * Когда показывающий в последний раз прислал кадр превью: ключ «комната:участник».
   *
   * <p>Обе карты живут, пока встреча идёт: с её концом записи уходят ({@link #published}). Раньше
   * они не чистились вовсе и росли на запись за каждую встречу до перезапуска ядра.
   */
  private final Map<String, Long> previewAt = new java.util.concurrent.ConcurrentHashMap<>();

  /** Чаще этого кадры превью не рассылаются. */
  public static final long PREVIEW_INTERVAL_MS = 2000;

  /** Причина конца встречи, которую видят участники: её завершили технические работы (R194). */
  public static final String MAINTENANCE = "maintenance";

  /** Все серверы заняты (Р-167): отказ двери по измеренной нагрузке — {@link #requireCapacity}. */
  public static final String SERVERS_FULL = "SERVERS_FULL";

  /** Код отказа предела входов в шифрованную встречу (Р-189): по нему дверь возвращает шаги. */
  public static final String ENTRY_RATE = "ENTRY_RATE";

  /** Сроки после простоя ядра считаются от его возобновления — почему и как, в самом классе. */
  private final Heartbeat heartbeat;

  private final RetentionMeter retention;

  public RoomService(
      RoomRepository rooms,
      StreamProperties config,
      Secrets secrets,
      Clock clock,
      GameClock games,
      ApplicationEventPublisher events,
      RateLimits limits,
      List<RoomObserver> observers,
      Maintenance maintenance,
      dev.mikki.stream.nodes.MediaNodes nodes,
      dev.mikki.stream.nodes.LossReports losses,
      Heartbeat heartbeat,
      RetentionMeter retention) {
    this.heartbeat = heartbeat;
    this.retention = retention;
    this.nodes = nodes;
    this.losses = losses;
    this.rooms = rooms;
    this.config = config;
    this.secrets = secrets;
    this.clock = clock;
    this.games = games;
    this.events = events;
    this.limits = limits;
    this.observers = List.copyOf(observers);
    this.maintenance = maintenance;
  }

  public long now() {
    return clock.millis();
  }

  public RoomState read(String roomId) {
    return rooms.get(roomId, false);
  }

  public RoomState lock(String roomId) {
    return rooms.get(roomId, true);
  }

  /**
   * Пропуска участников, которые ядро недавно проверило: «комната:хэш пропуска» → когда. Только
   * удачные проверки — выдуманным пропуском карту не заполнить; с концом встречи записи уходят.
   */
  private final Map<String, Long> verified = new java.util.concurrent.ConcurrentHashMap<>();

  /** Сколько проверенный пропуск считается знакомым без повторного чтения комнаты. */
  static final long VERIFIED_MS = 60_000;

  /** Больше проверенных пропусков ядро не помнит: карта начинается заново. */
  static final int VERIFIED_LIMIT = 20_000;

  /**
   * Кто спрашивает — до замка (R236, {@code docs/architecture/core-scale.md} §6): пропуск участника
   * должен быть настоящим, иначе {@code 403} (или {@code 404}, {@code 410}) без единого замка.
   *
   * <p>Раньше замок строки комнаты брался первым, а пропуск проверялся уже под ним: запрос с
   * выдуманным пропуском вставал в очередь перед людьми встречи и держал соединение с базой, пока
   * ждал. Теперь комната сначала читается без замка. Чтобы настоящий участник не платил за это
   * вторым разбором комнаты на каждую команду, удачная проверка запоминается на {@link
   * #VERIFIED_MS}; решает всё равно проверка под замком — эта только не подпускает к нему чужих.
   */
  public void verify(String roomId, String credential) {
    if (credential == null) throw Problem.forbidden();
    var key = roomId + ":" + Secrets.hash(credential);
    long at = now();
    var known = verified.get(key);
    if (known != null && at >= known && at - known < VERIFIED_MS) return;
    authenticate(read(roomId), credential);
    if (verified.size() >= VERIFIED_LIMIT) verified.clear();
    verified.put(key, at);
  }

  /** Замок строки комнаты — только предъявившему настоящий пропуск ({@link #verify}). */
  public RoomState lockFor(String roomId, String credential) {
    verify(roomId, credential);
    return lock(roomId);
  }

  /*
   Двери без профиля — для служб и тестов. Каждая помечена @Transactional сама: вызов соседнего
   метода изнутри бина мимо прокси транзакции не открывает, и общий замок без неё не держится.
  */
  @Transactional
  public Admission create(Create request) {
    return create(request, Entrant.UNKNOWN);
  }

  @Transactional
  public Admission create(Create request, Entrant entrant) {
    return create(request, entrant, "create", false, (room, creator) -> {});
  }

  /**
   * Служба Telegram: встреча беседы с личностью админа как создателем (spec §7.3, §10 п. 1).
   *
   * <p>Всё как у обычного создания — пределы, правило одной встречи, выбор узла, — только профиль
   * входящего здесь хэш личности ({@code entrant.profileHash()}): по нему считаются пределы и T52,
   * им встреча помнит, кто её создал. Встреча сразу закрыта местом и закреплена — её создают для
   * места беседы, — а личность связана с создателем: с любого устройства своего Telegram админ
   * входит в неё тем же участником-владельцем ({@link #enterByIdentity}). И только так: встреча
   * помечена созданной личностью ({@link RoomRepository#placeFounded}), и по пропуску комнаты её
   * создатель не возвращается ({@link #keepsOwnDoor}). Расписка — на личность: повтор того же
   * {@code commandId} отдаёт ту же встречу. Создатель получает облик двери ({@link Look}).
   *
   * <p>Предела открытых встреч на профиль (A1, {@link #openRooms}) у встречи места нет (Ruling 11):
   * она привязана к беседе, где служба проверила права админа, а создание и так ограничено часом —
   * службой (на человека и на беседу) и ядром ({@code rooms:ip}, {@code rooms:profile}). Иначе
   * админ трёх живых бесед не создал бы встречу третьей. Предел на адрес остаётся.
   */
  @Transactional
  public Admission createByIdentity(Create request, Look look, Entrant entrant) {
    var identity = Objects.requireNonNull(entrant.profileHash(), "identity");
    Objects.requireNonNull(look, "look");
    return create(
        request,
        entrant,
        identityCreateScope(identity),
        true,
        (room, creator) -> {
          creator.via = look.via();
          creator.avatar = look.avatar();
          room.placeLocked = true;
          room.pinnedAt = now();
          linkIdentity(room.id, identity, creator.id);
          rooms.markPlaceFounded(room.id);
        });
  }

  /**
   * Облик участника, каким его называет дверь службы (шаг 4а): {@code via} — откуда человек ({@code
   * "telegram"} или {@code "guest"} — гость по пропуску, шаг 4б), {@code avatar} — путь его
   * картинки на своём домене или {@code null}, если фото нет. Пометку ставит дверь, а не тело
   * запроса: забыть её нельзя, подделать нечем. Образец пути проверяет ручка ({@code
   * TelegramController.AVATAR}) — сюда доходит уже свой адрес.
   *
   * <p>Облик проверяет себя сам: другой пометки нет, а у гостя нет картинки от службы — его
   * личность служба завела пропуску, фото у неё взять неоткуда. Дверь, назвавшая иное, — ошибка в
   * ядре, и участник с выдуманной пометкой во встречу не попадает.
   */
  public record Look(String via, String avatar) {
    /**
     * Образец пути картинки службы — один на ядро: его проверяет ручка ({@code
     * TelegramController.AVATAR}), и по нему же ядро отличает картинку службы от той, что участник
     * поставил себе сам (data URI команды {@code profile.avatar}).
     */
    public static final String SERVICE_AVATAR = "/api/v1/telegram/media/[A-Za-z0-9_-]{22}";

    private static final java.util.regex.Pattern SERVICE_PATH =
        java.util.regex.Pattern.compile(SERVICE_AVATAR);

    public Look {
      if (!"telegram".equals(via) && !"guest".equals(via))
        throw new IllegalArgumentException("Unknown look: " + via);
      if ("guest".equals(via) && avatar != null)
        throw new IllegalArgumentException("A guest has no service avatar");
    }

    /** Без пути картинки: адрес с её ключом — и есть доступ к ней, в журнале ему не место. */
    @Override
    public String toString() {
      return "Look[via=" + via + "]";
    }

    /** Картинка от службы — путь на своём домене, а не своя картинка участника. */
    static boolean fromService(String avatar) {
      return avatar != null && SERVICE_PATH.matcher(avatar).matches();
    }
  }

  /** Повтор уже принятого создания встречи места тем же {@code commandId}: расписка есть. */
  public boolean identityCreated(String identity, UUID commandId) {
    return receipted(identityCreateScope(identity), commandId);
  }

  /**
   * Повтор уже принятого входа личностью в эту встречу тем же {@code commandId} — и входа гостя
   * тоже: расписка у обеих дверей одна, на встречу и хэш личности.
   */
  public boolean identityEntered(String roomId, String identity, UUID commandId) {
    return receipted(identityScope(roomId, identity), commandId);
  }

  private static String identityCreateScope(String identity) {
    return "identity:create:" + identity;
  }

  private static String identityScope(String roomId, String identity) {
    return "identity:" + roomId + ":" + identity;
  }

  /**
   * Создать встречу. {@code place} — встреча места беседы (без предела открытых встреч на профиль);
   * {@code founded} — что ещё сделать с только что записанной встречей и её создателем до
   * объявления: строки, ссылающиеся на встречу, можно писать только после её вставки.
   */
  private Admission create(
      Create request,
      Entrant entrant,
      String scope,
      boolean place,
      java.util.function.BiConsumer<RoomState, RoomState.Member> founded) {
    maintenance.requireOpenDoors();
    // Предел в час — до общего замка: пачка запросов скрипта получает отказ, не вставая в очередь
    // перед людьми (A1). Здесь только сверка, шаг счётчика — после удачи: отказ не съедает предел.
    var origin = origin(entrant);
    var address = entrant.address();
    var hour = config.abuse();
    // Повтор уже принятого создания (та же расписка) отдаёт прежний ответ мимо пределов: их шаг
    // сделала первая попытка, и последний слот часа не должен отказать тому, кто его и занял.
    if (!receipted(scope, request.commandId())) {
      // Предел адреса и предел профиля отвечают одним кодом, но разной пометкой: в автоблок идёт
      // только отказ по адресу (`Problem.perAddress`).
      if (address != null && limits.exhausted("rooms:ip:" + address, hour.perIp().roomsCreated()))
        throw new Problem(
                429, "ROOMS_PER_HOUR", "Слишком много новых встреч за час. Попробуйте позже")
            .perAddress();
      if (entrant.profileHash() != null
          && limits.exhausted(
              "rooms:profile:" + entrant.profileHash(), hour.perProfile().roomsCreated()))
        throw new Problem(
            429, "ROOMS_PER_HOUR", "Слишком много новых встреч за час. Попробуйте позже");
      // Дренаж отвечает своим отказом ниже: на нём встреч нет и при пустых серверах.
      if (config.admissionOpen() && !maintenance.on() && nodes.fullForNew())
        throw serversFull(false);
    }
    rooms.lockGlobal();
    return receipt(
        scope,
        request.commandId(),
        request,
        Admission.class,
        () -> {
          if (!config.admissionOpen())
            throw new Problem(503, "DRAINING", "Сервер временно не принимает новые встречи");
          // Дренаж перед выкаткой (W1b): новых встреч нет, идущие доигрывают, вход в них открыт.
          if (maintenance.on()) throw maintenance.refusal();
          var room = new RoomState();
          room.id = UUID.randomUUID().toString();
          // Первым делом: отказ в шифровании не должен вывести человека из другой встречи.
          room.e2ee = mode(request.e2ee(), entrant);
          // Здесь — до подсчёта открытых встреч адреса, а не после, как в остальных дверях:
          // человек, который один держит встречу и согласился из неё выйти, освобождает себе место
          // в пределе A1. Откажет подсчёт — выход откатится вместе со всем остальным.
          oneMeeting(room.id, entrant);
          // Общего потолка встреч нет (R228, Р-135): новая встреча идёт на ближайший узел с запасом
          // (MediaNodes). Отказ — выше и только по измеренной нагрузке всех узлов (Р-167).
          var busy = rooms.all().stream().filter(r -> r.busy(now())).toList();
          openRooms(busy, origin, place ? null : entrant.profileHash());
          room.code = newCode();
          room.title = Names.title(request.title());
          room.createdAt = now();
          room.approvalRequired = request.approvalRequired();
          room.integrationsAllowed = !Boolean.FALSE.equals(request.integrationsAllowed());
          room.createdFrom = origin;
          room.createdBy = entrant.profileHash();
          // Узел медиа — по замеру пути создателя (R195); ядро проверяет его по реестру и живости.
          var manual = Boolean.TRUE.equals(request.manual()) && request.preferredNode() != null;
          var choice =
              nodes.choose(request.preferredNode(), measures(request.measurements()), manual);
          room.mediaNode = choice.node().id();
          if (request.preferredNode() != null || request.measurements() != null)
            log.info(
                "room {} on node {} ({}{}; asked {}; measured {})",
                room.id,
                room.mediaNode,
                choice.reason(),
                manual ? ", manual" : "",
                request.preferredNode(),
                request.measurements());
          // Просили узел руками, а дали другой — человеку скажут словами (Р-101), не откажут.
          var fallback =
              manual && !room.mediaNode.equals(request.preferredNode())
                  ? new NodeFallback(request.preferredNode(), room.mediaNode)
                  : null;
          var member = newMember(room, request.name(), true, request.commandId(), entrant);
          var url = invite(room);
          rooms.insert(room, now());
          founded.accept(room, member);
          for (var observer : observers) observer.opened(room, entrant.profileHash(), now());
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          if (address != null) limits.hit("rooms:ip:" + address, hour.perIp().roomsCreated());
          if (entrant.profileHash() != null)
            limits.hit("rooms:profile:" + entrant.profileHash(), hour.perProfile().roomsCreated());
          var admission = admission(room, member, request.commandId(), url, entrant);
          return fallback == null
              ? admission
              : new Admission(
                  admission.roomId(),
                  admission.participantId(),
                  admission.credential(),
                  admission.inviteUrl(),
                  admission.recoverySeconds(),
                  admission.snapshot(),
                  fallback);
        });
  }

  /**
   * Режим новой встречи (Р-176): 0 — открытая, 1 и 2 — шифрованная. {@code asked} — просьба
   * клиента, умение — {@link ClientCaps#E2EE1}. Решается один раз, до первой записи.
   *
   * <pre>
   * флаг      не названо                     true                        false
   * off       открытая                       E2EE_UNAVAILABLE            открытая
   * optin     открытая                       умеет — шифрованная,        открытая
   *                                          нет — E2EE_CLIENT_REQUIRED
   * default   умеет — шифрованная,           как в optin                 открытая
   *           нет — открытая
   * required  умеет — шифрованная,           как в optin                 E2EE_REQUIRED
   *           нет — E2EE_CLIENT_REQUIRED
   * </pre>
   *
   * <p>Просьба либо выполнена, либо отклонена: открытой встречи вместо шифрованной ядро молча не
   * создаёт. Единственная открытая «из-за неумения» — при {@code default}, у клиента, который о
   * шифровании не знает и о нём не просил.
   *
   * <p>Шифрованная — с чатом (2), если он на сервере включён и создатель умеет его запечатывать
   * ({@link ClientCaps#E2EE2}); иначе без него (1). Это не отказ: звук, видео и показ зашифрованы в
   * обеих (Р-202).
   */
  private int mode(Boolean asked, Entrant entrant) {
    var flag = config.e2ee();
    boolean able = entrant.can(ClientCaps.E2EE1);
    int encrypted = config.e2eeChat() == E2eeChat.ON && entrant.can(ClientCaps.E2EE2) ? 2 : 1;
    if (Boolean.TRUE.equals(asked) && flag == E2ee.OFF)
      throw Problem.conflict("E2EE_UNAVAILABLE", "Шифрованные встречи на этом сервере выключены");
    if (Boolean.FALSE.equals(asked) && flag == E2ee.REQUIRED)
      throw Problem.conflict(
          "E2EE_REQUIRED",
          "Этот сервер создаёт только шифрованные встречи. Обновите страницу или приложение");
    if (Boolean.TRUE.equals(asked) || asked == null && flag == E2ee.REQUIRED) {
      if (!able) throw clientCannotEncrypt();
      return encrypted;
    }
    return asked == null && flag == E2ee.DEFAULT && able ? encrypted : 0;
  }

  /** Клиент шифровать не умеет, а без этого ни войти в такую встречу, ни создать её. */
  private static Problem clientCannotEncrypt() {
    return Problem.conflict(
        "E2EE_CLIENT_REQUIRED", "Для зашифрованной встречи обновите страницу или приложение");
  }

  /**
   * Замеры создателя для выбора узла (R200): лучшее из UDP и TCP в мс; узел без ответа — {@code
   * null}, он в сравнении не участвует.
   */
  static List<MediaNodes.Measure> measures(List<Contracts.NodeMeasure> measured) {
    if (measured == null) return List.of();
    var out = new ArrayList<MediaNodes.Measure>(measured.size());
    for (var m : measured) {
      var udp = Boolean.TRUE.equals(m.udpOpen()) ? m.udpMs() : null;
      var ms = udp != null ? udp : m.tcpMs();
      out.add(new MediaNodes.Measure(m.node(), ms, udp != null));
    }
    return out;
  }

  /**
   * Ключ адреса входящего, как его хранит комната: HMAC секретом сервера, а не сам адрес (П8). По
   * нему считается, сколько встреч с этого адреса сейчас открыто, и блокирует владелец сервера.
   */
  private String origin(Entrant entrant) {
    return secrets.address(entrant.address());
  }

  /**
   * Сколько встреч одного адреса и одного профиля одновременно занимают место на сервере (A1).
   *
   * <p>Без этого предела пять запросов с одного адреса раз в тридцать секунд держали бы сервер
   * пачкой пустых встреч: встреча считается, пока она моложе тридцати секунд, а скрипту ничего не
   * стоит создавать новые. Считаются встречи {@link RoomState#busy} с человеком на месте. Это
   * защита от скрипта, а не ёмкость: общего предела встреч нет (Р-135).
   */
  private void openRooms(List<RoomState> all, String origin, String profile) {
    var abuse = config.abuse();
    // Встреча, из которой создатель уже ушёл и где никого нет, не считается, даже если она моложе
    // тридцати секунд: человек, передумавший и создавший новую, — не скрипт.
    var busy = all.stream().filter(r -> r.seatedHumans() > 0).toList();
    if (origin != null
        && busy.stream().filter(r -> origin.equals(r.createdFrom)).count()
            >= abuse.perIp().openRooms())
      throw new Problem(
              429, "OPEN_ROOMS", "Из вашей сети уже идёт несколько встреч. Завершите одну из них")
          .perAddress();
    if (profile != null
        && busy.stream().filter(r -> profile.equals(r.createdBy)).count()
            >= abuse.perProfile().openRooms())
      throw new Problem(429, "OPEN_ROOMS", "У вас уже идут встречи. Завершите одну из них");
  }

  private String newCode() {
    String code;
    do {
      code = String.format(Locale.ROOT, "%09d", codeRandom.nextInt(1_000_000_000));
    } while (rooms.codeExists(code));
    return code;
  }

  /**
   * Что старым комнатам проставляется при запуске.
   *
   * <p>Код встречи — комнатам, заведённым до того, как коды появились. Отметка последнего входа —
   * всем: миграция не умеет считать её из снимка (одно и то же выражение должно работать и в
   * Postgres, и в H2 у тестов) и ставит туда {@code updated_at}, а он у комнаты, которую годами
   * переписывала уборка, означает «сегодня». Решения об удалении это не касается — их принимает
   * {@link Lifecycle} по свежему снимку, — но запрос «что скоро удалится» неделю показывал бы
   * пусто. Здесь столбец один раз приводится к тому, что говорит сам снимок.
   *
   * <p>Дальше он поддерживается сам: {@code save} пишет его при каждом изменении комнаты.
   */
  @org.springframework.context.event.EventListener(
      org.springframework.boot.context.event.ApplicationReadyEvent.class)
  @Transactional
  public void adoptLegacyRooms() {
    rooms.lockGlobal();
    for (var old : rooms.all())
      if (old.code == null) {
        var room = lock(old.id);
        room.code = newCode();
        rooms.save(room, now());
      } else rooms.touch(old.id, old.lastSeenAt(now()));
  }

  @Transactional
  public Admission joinCode(JoinCode request) {
    return joinCode(request, Entrant.UNKNOWN);
  }

  @Transactional
  public Admission joinCode(JoinCode request, Entrant entrant) {
    maintenance.requireOpenDoors();
    var address = entrant.address();
    if (address != null
        && limits.exhausted("code-miss:" + address, config.abuse().perIp().codeMisses()))
      throw new Problem(
              429,
              "CODE_MISSES",
              "Слишком много неверных кодов. Попробуйте позже или войдите по ссылке")
          .perAddress();
    // Код ищется до общего замка: перебор не встаёт в очередь перед теми, кто создаёт встречи и
    // входит по ссылке (A3). Замок берётся только под найденную комнату.
    var found = rooms.findForCode(request.code());
    if (found.isEmpty()) throw codeMiss(address);
    boolean shield = shielded();
    // Под «щитом» ждать допуска поставят каждого — предел входов не о них.
    if (!shield && entryHeld(found.get(), entrant, "code:" + found.get(), request.commandId())) {
      var seen = read(found.get());
      // Завершённая и встреча беседы ответят ниже как пустой номер, а ждать допуска можно и тут.
      if (seen.closedAt == null && !Boolean.TRUE.equals(seen.placeLocked) && !seen.approvalRequired)
        throw entryRate();
    }
    rooms.lockGlobal();
    var room = lock(found.get());
    // Завершённая встреча отвечает тем же, что и несуществующий код: иначе по разнице 410 и 404
    // перебором находились бы коды сохранённых встреч. Встреча беседы (spec §10 п. 2) — тоже, и
    // промах считается так же: посторонний с её кодом не узнаёт ни что она есть, ни что она из
    // беседы, а предел промахов не отличает её от пустого номера.
    if (room.closedAt != null || Boolean.TRUE.equals(room.placeLocked)) throw codeMiss(address);
    return receipt(
        "code:" + room.id,
        request.commandId(),
        request,
        Admission.class,
        () -> {
          requireOpen(room);
          requireAble(room, entrant);
          checkDoor(room, null);
          requireCapacity(room, participated(room, entrant.profileHash()));
          oneMeeting(room.id, entrant);
          var member = newMember(room, request.name(), false, request.commandId(), entrant);
          // «Щит»: пока сервер отбивается от перебора, верный код ведёт к двери ведущего, а не
          // внутрь. Угаданный код тогда ничего не даёт без согласия того, кто во встрече.
          if (shield && member.approved) {
            member.approved = false;
            member.status = WAITING;
            member.recoveryDeadline = null;
          }
          // Код — такое же приглашение, как ссылка, и решает про них обоих одна настройка
          // комнаты. Раньше вход по коду ждал подтверждения **всегда**, и выбор «По ссылке и
          // коду — сразу» не значил ничего: правильный номер не открывал дверь, пока хозяин
          // не нажмёт кнопку. Теперь ждёт ровно тот, кого попросили подождать.
          member.codeRequest = !member.approved;
          seat(room, member, entrant);
          room.emptySince = null;
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          return admission(room, member, request.commandId(), null, entrant);
        });
  }

  /** Ключ серверного счётчика промахов кодом — по нему включается «щит» (A3). */
  private static final String SERVER_MISSES = "code-miss:server";

  /**
   * Промах кодом: шаг счётчиков адреса и сервера и один и тот же ответ на «нет такого кода» и
   * «встреча завершена».
   */
  private Problem codeMiss(String address) {
    var abuse = config.abuse();
    if (address != null) limits.hit("code-miss:" + address, abuse.perIp().codeMisses());
    limits.hit(SERVER_MISSES, abuse.server().codeMisses());
    return new Problem(404, "CODE_INVALID", "Проверьте код встречи");
  }

  /**
   * Включён ли «щит»: промахов кодом по всему серверу больше {@code abuse.server.code-misses}. Пока
   * он включён, вход по коду идёт через допуск ведущего, а задача «не бот» дороже.
   */
  public boolean shielded() {
    return limits.exhausted(SERVER_MISSES, config.abuse().server().codeMisses());
  }

  /**
   * Частота чата у человека (A6): свой предел сообщений, отдельный от общего предела команд, и одно
   * и то же сообщение подряд не чаще, чем раз в {@code chat-repeat}. Отказ получает только он —
   * остальные пишут дальше.
   */
  private void chatAllowed(RoomState room, RoomState.Member member, String text, String address) {
    var abuse = config.abuse().perMember();
    var last =
        rooms
            .jdbc()
            .sql(
                "SELECT content, created_at FROM messages WHERE room_id=? AND participant_id=?"
                    + " ORDER BY created_at DESC LIMIT 1")
            .params(room.id, member.id)
            .query((row, i) -> Map.entry(row.getString(1), row.getLong(2)))
            .optional();
    if (last.isPresent()
        && last.get().getKey().equals(text)
        && now() - last.get().getValue() < abuse.chatRepeat().toMillis())
      throw new Problem(429, "CHAT_REPEAT", "Это сообщение уже отправлено. Подождите немного");
    if (limits.exceeded("chat:" + member.id, abuse.chatMessages()))
      throw new Problem(429, "CHAT_RATE", "Слишком много сообщений подряд. Подождите минуту");
    // То же на адрес (A6): у каждой вкладки свой предел участника, и десяток вкладок одного скрипта
    // писали бы вдесятеро больше человека. Предел адреса щедрее — за NAT офис.
    if (address != null
        && limits.exceeded("chat-ip:" + address, config.abuse().perIp().chatMessages()))
      throw new Problem(429, "CHAT_RATE_IP", "Из вашей сети пишут слишком часто. Подождите минуту");
  }

  /** Снять «щит» досрочно — рычаг владельца сервера (E10) и уборка в тестах. */
  public void forgetCodeMisses() {
    limits.reset(SERVER_MISSES, config.abuse().server().codeMisses());
  }

  @Transactional
  public Admission rejoin(String roomId, String credential, Rejoin request) {
    return rejoin(roomId, credential, request, Entrant.UNKNOWN);
  }

  @Transactional
  public Admission rejoin(String roomId, String credential, Rejoin request, Entrant entrant) {
    maintenance.requireOpenDoors();
    // Пропуск — до общего замка и без замков вовсе: чужой или выдуманный в очередь не встаёт.
    var seen = read(roomId);
    var known = authenticate(seen, credential, true);
    if (returnsAtOnce(seen, known))
      entryGate(
          roomId,
          remembered(seen, known, entrant),
          returnScope(roomId, known),
          request.commandId());
    rooms.lockGlobal();
    var room = lock(roomId);
    var previous = authenticate(room, credential, true);
    return returnMember(room, previous, request, false, false, false, null, null, entrant);
  }

  @Transactional
  public Admission joinSaved(String roomId, String memberId, Rejoin request) {
    return joinSaved(roomId, memberId, request, Entrant.UNKNOWN);
  }

  @Transactional
  public Admission joinSaved(String roomId, String memberId, Rejoin request, Entrant entrant) {
    maintenance.requireOpenDoors();
    rooms.lockGlobal();
    var room = lock(roomId);
    var member = room.members.get(memberId);
    if (member == null) throw Problem.forbidden();
    return returnMember(room, member, request, true, false, false, null, null, entrant);
  }

  /** Сколько вход личностью держит участника у предела строк ({@link #checkDoor}): spec §7.10. */
  static final long IDENTITY_KEEPS_MS = java.time.Duration.ofDays(7).toMillis();

  /**
   * Чем один вход личностью отличается от другого с тем же номером: тело без самой личности. Облик
   * ({@link Look}) сюда не входит: повтор того же входа с уже сменившимся фото — тот же вход.
   */
  record IdentityEntry(UUID commandId, String name, boolean admit) {}

  /**
   * Служба Telegram: войти во встречу личностью (spec §7.2, §10 п. 1).
   *
   * <p>Личность связана с участником этой встречи, и он не вычищен у предела строк, — это
   * возвращение того же человека ({@link #returnMember}): создатель остаётся создателем, прежний
   * сеанс на другом устройстве получает «сеанс заменён», закрытая встреча открывается. Не связана,
   * но служба ручается членством в беседе ({@code admit}), — новый участник, сразу допущенный:
   * членство в беседе — допуск, лобби и «щит» его не держат. Иначе {@code 403 IDENTITY_UNKNOWN}: в
   * чужую встречу личность нового участника не заводит. Вошедший — новый или вернувшийся — получает
   * облик двери ({@link Look}) с каждым входом заново.
   *
   * <p>Встречу, закрытую местом ({@link #placeGate}), дверь личности открывает только с
   * ручательством (шаг 6, решение 15): связанной личности без него — {@code 403 TELEGRAM_ONLY}. Так
   * вход с полки аккаунта не обходит членство в беседе, к которой встречу привязали позже.
   *
   * <p>Расписка — на встречу и хэш личности, как у избранного на профиль: сеанс участника меняется
   * с каждым входом, а повтор того же {@code commandId} должен отдать тот же вход.
   */
  @Transactional
  public Admission enterByIdentity(
      String roomId, Rejoin request, boolean admit, Look look, Entrant entrant) {
    maintenance.requireOpenDoors();
    var identity = Objects.requireNonNull(entrant.profileHash(), "identity");
    // Без облика вход личностью сошёл бы за возврат по пропуску (`returnMember`).
    Objects.requireNonNull(look, "look");
    // Встреча — до общего замка: несуществующая отвечает 404, не вставая в очередь (R236 §6).
    read(roomId);
    var scope = identityScope(roomId, identity);
    // За кого беседа ручается, тот входит сразу; остальные возвращаются, как из избранного.
    if (admit) entryGate(roomId, entrant, scope, request.commandId());
    else
      returnGate(roomId, () -> linkedMember(roomId, identity), entrant, scope, request.commandId());
    rooms.lockGlobal();
    var room = lock(roomId);
    return receipt(
        identityScope(room.id, identity),
        request.commandId(),
        new IdentityEntry(request.commandId(), request.name(), admit),
        Admission.class,
        () -> {
          var known = linkedMember(room.id, identity).map(room.members::get).orElse(null);
          if (known != null) {
            /*
             Без ручательства известная личность — вход с полки аккаунта (шаг 6, решение 15), и
             встречу, закрытую местом, он не открывает: её могли привязать к беседе уже после
             того, как человек сохранил её в аккаунт, а в беседе он не состоит — или его из неё
             исключили. Связь с участником членства не заменяет; его проверяет служба и ручается
             (`admit`). Отказ — до возврата: он не будит завершённую встречу и не сменяет сеанс.
            */
            if (!admit) placeGate(room);
            return returnMember(room, known, request, true, admit, true, look, null, entrant);
          }
          if (!admit) throw new Problem(403, "IDENTITY_UNKNOWN", "Вы ещё не участник этой встречи");
          requireAble(room, entrant);
          if (room.closedAt != null) reopen(room, identity);
          requireOpen(room);
          checkDoor(room, null);
          requireCapacity(room, participated(room, entrant.profileHash()));
          oneMeeting(room.id, entrant);
          var member = newMember(room, request.name(), false, request.commandId(), entrant);
          member.via = look.via();
          member.avatar = look.avatar();
          // Сразу во встречу, как служебный участник: допуск уже дала беседа.
          member.approved = true;
          member.status = JOINING;
          member.recoveryDeadline = now() + config.joinSeconds() * 1000L;
          seat(room, member, entrant);
          room.emptySince = null;
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          linkIdentity(room.id, identity, member.id);
          return admission(room, member, request.commandId(), null, entrant);
        });
  }

  /**
   * Чем один вход гостя отличается от другого с тем же номером: тело без личности. Имя
   * пригласившего и время первого входа сюда не входят: между попыткой и её повтором служба могла
   * записать первый вход, а пригласивший — удалить свои данные, и это всё тот же вход.
   */
  record GuestEntry(UUID commandId, String name) {}

  /**
   * Служба Telegram: гость входит во встречу беседы по пропуску (шаг 4б).
   *
   * <p>Пропуск выдаёт и проверяет служба; ядру она называет личность гостя (её она завела пропуску)
   * и время его первого удачного входа — {@code enteredAt}, {@code null} у первого входа. Пропуск —
   * допуск: лобби и «щит» гостя не держат, закрытие местом тоже — это и есть дверь беседы для того,
   * кто в беседе не состоит. Гость получает облик двери: пометку {@code "guest"} без картинки и имя
   * пригласившего — как его назвала служба в этот раз ({@code invitedBy}).
   *
   * <p>Когда пропуск не пускает ({@link #guestGate}): встреча не закрыта местом — пропуска во
   * встречу без беседы не бывает; встреча завершена — гость её не открывает; встречу открыли заново
   * после его первого входа — это уже другая встреча, а пропуск жил до закрытия прежней.
   *
   * <p>Личность связана с участником — тот же человек возвращается новым сеансом ({@link
   * #returnMember}), прежний получает «сеанс заменён»; встречу возврат не открывает. Вышедший сам
   * возвращается так же; исключённого ведущим пропуск больше не пускает — {@code 410
   * GUEST_PASS_ENDED}: участника беседы после исключения возвращает её дверь (членство — допуск), а
   * у гостя допуск один, и ведущий его отнял. Отказ ничего не пишет. Не связана — новый участник,
   * сразу допущенный, со строкой личности, как у {@link #enterByIdentity}: по ней гость
   * возвращается, считается среди сидящих ({@link #identityPresence}) и по ней же его отзывают
   * ({@link #forgetIdentity}). Вернуть дверь гостя может только гостя: личность, связанная с
   * участником без пометки гостя, — {@code 403}; пропуск никого не делает организатором.
   *
   * <p>Расписка — как у входа личностью: на встречу и хэш личности.
   */
  @Transactional
  public Admission enterGuest(
      String roomId, Rejoin request, String invitedBy, Long enteredAt, Entrant entrant) {
    maintenance.requireOpenDoors();
    var identity = Objects.requireNonNull(entrant.profileHash(), "identity");
    var look = new Look("guest", null);
    var inviter = Names.inviter(invitedBy);
    // Встреча и пропуск — до общего замка (R236 §6): погасший пропуск в очередь входов не встаёт.
    // Повтор уже принятого входа идёт к своей расписке.
    var seen = read(roomId);
    if (!receipted(identityScope(seen.id, identity), request.commandId()))
      guestGate(seen, enteredAt);
    entryGate(roomId, entrant, identityScope(roomId, identity), request.commandId());
    rooms.lockGlobal();
    var room = lock(roomId);
    return receipt(
        identityScope(room.id, identity),
        request.commandId(),
        new GuestEntry(request.commandId(), request.name()),
        Admission.class,
        () -> {
          guestGate(room, enteredAt);
          var known = linkedMember(room.id, identity).map(room.members::get).orElse(null);
          if (known != null) {
            if (!"guest".equals(known.via) || known.owner) throw Problem.forbidden();
            // Решение ведущего старше пропуска: исключённого гостя он обратно не пускает.
            if (known.status == REMOVED) throw guestPassEnded();
            return returnMember(room, known, request, false, true, true, look, inviter, entrant);
          }
          requireOpen(room);
          requireAble(room, entrant);
          checkDoor(room, null);
          requireCapacity(room, participated(room, entrant.profileHash()));
          oneMeeting(room.id, entrant);
          var member = newMember(room, request.name(), false, request.commandId(), entrant);
          member.via = look.via();
          member.avatar = look.avatar();
          member.invitedBy = inviter;
          // Сразу во встречу, как участник беседы: допуск — сам пропуск.
          member.approved = true;
          member.status = JOINING;
          member.recoveryDeadline = now() + config.joinSeconds() * 1000L;
          seat(room, member, entrant);
          room.emptySince = null;
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          linkIdentity(room.id, identity, member.id);
          return admission(room, member, request.commandId(), null, entrant);
        });
  }

  /**
   * Действует ли гостевой пропуск для этой встречи (шаг 4б). {@code enteredAt} — когда гость
   * впервые вошёл по нему, {@code null} — ещё не входил.
   *
   * <p>Не закрыта местом — {@code 410 GUEST_PASS_ENDED}: место сняли, пропуска погасли. Завершена,
   * а гость ещё не входил, — {@code 409 GUEST_MEETING_CLOSED}: пропуск цел и пустит, когда встречу
   * откроет участник беседы; сам гость её не открывает. Завершена после его входа или с тех пор
   * открыта заново ({@link RoomState#openedAt} позже входа) — {@code 410 GUEST_PASS_ENDED}: пропуск
   * жил до закрытия той встречи, в которую гость вошёл. Запись встречи проверка не меняет.
   */
  private static void guestGate(RoomState room, Long enteredAt) {
    if (!Boolean.TRUE.equals(room.placeLocked)) throw guestPassEnded();
    boolean closed = room.closedAt != null;
    if (enteredAt == null) {
      if (closed)
        throw Problem.conflict(
            "GUEST_MEETING_CLOSED",
            "Встреча сейчас не идёт. Попросите пригласившего войти и откройте ссылку снова");
      return;
    }
    if (closed || (room.openedAt != null && room.openedAt > enteredAt)) throw guestPassEnded();
  }

  private static Problem guestPassEnded() {
    return new Problem(410, "GUEST_PASS_ENDED", "Пропуск больше не действует");
  }

  /** Участник, с которым связана личность в этой встрече, — если связана. */
  private Optional<String> linkedMember(String roomId, String identity) {
    return rooms
        .jdbc()
        .sql("SELECT member_id FROM room_identities WHERE identity_hash=? AND room_id=?")
        .params(identity, roomId)
        .query(String.class)
        .optional();
  }

  /**
   * Связать личность с участником встречи: строка новая — или прежняя, чей участник вычищен у
   * предела строк ({@link #checkDoor}). Строка держит и саму встречу, как избранное.
   */
  private void linkIdentity(String roomId, String identity, String memberId) {
    long at = now();
    var moved =
        rooms
            .jdbc()
            .sql(
                "UPDATE room_identities SET member_id=?, linked_at=?, entered_at=?"
                    + " WHERE identity_hash=? AND room_id=?")
            .params(memberId, at, at, identity, roomId)
            .update();
    if (moved == 0)
      rooms
          .jdbc()
          .sql(
              "INSERT INTO room_identities(identity_hash,room_id,member_id,linked_at,entered_at)"
                  + " VALUES(?,?,?,?,?)")
          .params(identity, roomId, memberId, at, at)
          .update();
  }

  /** Строка «встреча + личность → участник». */
  private record IdentityLink(String roomId, String identityHash, String memberId) {}

  private static final RowMapper<IdentityLink> IDENTITY_LINK =
      (rs, n) -> new IdentityLink(rs.getString(1), rs.getString(2), rs.getString(3));

  /** Личности одной встречи — по хэшу: порядок от запроса к запросу один и о людях молчит. */
  private List<IdentityLink> identitiesIn(String roomId) {
    return rooms
        .jdbc()
        .sql(
            "SELECT room_id, identity_hash, member_id FROM room_identities WHERE room_id=?"
                + " ORDER BY identity_hash")
        .param(roomId)
        .query(IDENTITY_LINK)
        .list();
  }

  /** Встречи одной личности — по номеру встречи: замки встреч берутся всегда в одном порядке. */
  private List<IdentityLink> meetingsOf(String identityHash) {
    return rooms
        .jdbc()
        .sql(
            "SELECT room_id, identity_hash, member_id FROM room_identities WHERE identity_hash=?"
                + " ORDER BY room_id")
        .param(identityHash)
        .query(IDENTITY_LINK)
        .list();
  }

  /**
   * Служба Telegram: звезда вошедшего в аккаунт (шаг 6) — связать личность с участником, чей
   * пропуск комнаты предъявлен. Дальше дверь личности ({@link #enterByIdentity}) и без ручательства
   * службы возвращает этого участника — с любого устройства, пока встречу не закрыли местом; сам он
   * остаётся во встрече со своим пропуском: связь — не вход.
   *
   * <p>Кому можно — тому же, кому избранное ({@code FavoriteService.save}): участнику с действующим
   * пропуском, которого встреча приняла. Сменённый сеанс, исключённый и ждущий в лобби — {@code
   * 403}; бот и гость по пропуску беседы (шаг 4б) — тоже: личность гостя служба завела его
   * пропуску, и живёт она, пока жив он. Встреча, закрытая местом, — {@code 403 TELEGRAM_ONLY}
   * ({@link #placeGate}, решение 15): на полку аккаунта она не кладётся, её дверь — беседа.
   * Участник уже связан с другой личностью — {@code 403 LINKED_ELSEWHERE} ({@link #linkMember}).
   *
   * <p>Пропуск — до замков (R236 §6): чужой или выдуманный в очередь не встаёт. Затем общий замок и
   * встреча, как у входа: новую строку личности пишут только двери под общим замком, и забывание
   * ({@link #forgetIdentity}) между своим списком и концом её не пропустит. Под замком всё
   * проверяется ещё раз. Ответ — встреча для полки ({@link ShelfRoom}) глазами того участника, за
   * которым личность осталась, и завёл ли связь этот вызов ({@code created}).
   */
  @Transactional
  public ShelfRoom linkByPass(String roomId, String identityHash, String credential, Look look) {
    Objects.requireNonNull(identityHash, "identity");
    Objects.requireNonNull(look, "look");
    var seen = read(roomId);
    if (!linkable(seen, authenticate(seen, credential))) throw Problem.forbidden();
    rooms.lockGlobal();
    var room = lock(roomId);
    var member = authenticate(room, credential);
    if (!linkable(room, member)) throw Problem.forbidden();
    placeGate(room);
    var linked = linkMember(room, identityHash, member, look);
    if (linked == null) throw linkedElsewhere();
    return shelfRoom(room, linked.holder(), linked.created());
  }

  /**
   * Можно ли связать личность с этим участником: встреча его приняла ({@link #historyAllowed}), он
   * человек и не гость по пропуску беседы.
   */
  private boolean linkable(RoomState room, RoomState.Member member) {
    return historyAllowed(room, member) && member.human() && !"guest".equals(member.via);
  }

  /**
   * Итог связи ({@link #linkMember}): участник, за которым личность осталась, и завёл ли вызов
   * новую строку «встреча + личность» — до него у личности в этой встрече строки не было.
   */
  private record Linked(RoomState.Member holder, boolean created) {}

  /**
   * Связать личность с участником — общее у звезды ({@link #linkByPass}) и переноса полки ({@link
   * #importFavorites}); встреча уже под замком. Возвращает участника, за которым личность осталась,
   * и завёл ли этот вызов строку ({@link Linked}), или {@code null} — связать нельзя, ничего не
   * записано. Строка новая, только если у личности в этой встрече не было никакой: повтор, перенос
   * связи к создателю и связь, оставшаяся за прежним, — не новая (связь была и до вызова, и снимать
   * её при сбое своей записи служба не должна).
   *
   * <p>Личность уже у этого участника — повтор: строка не трогается. У участника уже другая
   * личность — отказ ({@code null}; у звезды — {@link #linkedElsewhere}, Ruling 3): у участника не
   * больше одной личности, иначе второй вошедший на общем компьютере, нажав звезду во вкладке чужой
   * встречи, навсегда стал бы тем же участником — и создателем. Личность уже у другого участника
   * этой встречи (решение 14): создатель побеждает не-создателя, иначе остаётся прежний — и за ним
   * ответ. Перенос связи идёт по правилу «Больше не я» ({@link #dropIdentity}): прежний участник
   * больше не «человек Telegram», а его сеансы, вошедшие этой личностью, гаснут.
   *
   * <p>Связанный участник помечен сразу (решение 17): {@code via: "telegram"} и картинка службы —
   * только если своей картинки у него нет; новый путь службы заменяет прежний, а нет пути — прежний
   * снят. Изменилось видимое — {@code room.changed} и объявление сокетам после фиксации;
   * завершённой встрече объявлять некому, в записи только меняется облик.
   */
  private Linked linkMember(
      RoomState room, String identityHash, RoomState.Member member, Look look) {
    var row = linkedMember(room.id, identityHash);
    var holder = row.map(room.members::get).orElse(null);
    boolean announce = false;
    boolean changed = false;
    if (holder != member) {
      if (linkedOtherwise(room.id, member.id, identityHash)) return null;
      if (holder != null && !(member.owner && !holder.owner)) return new Linked(holder, false);
      if (holder != null) {
        var dropped = dropIdentity(room, identityHash, holder, member);
        announce = dropped.announce();
        changed = dropped.changed();
      }
      linkIdentity(room.id, identityHash, member.id);
    }
    if (!"telegram".equals(member.via)) {
      member.via = "telegram";
      announce = true;
    }
    if ((member.avatar == null || Look.fromService(member.avatar))
        && !Objects.equals(member.avatar, look.avatar())) {
      member.avatar = look.avatar();
      announce = true;
    }
    saveAndAnnounce(room, announce, changed);
    return new Linked(member, row.isEmpty());
  }

  /**
   * Отказ звезде: участник уже связан с другой личностью (Ruling 3). Свой код, а не общий {@code
   * FORBIDDEN}: веб по нему объясняет человеку, что его участник этой встречи на этом устройстве
   * уже связан с другим аккаунтом Telegram, — пропуск-то у него настоящий. Связан, а не «сохранён»:
   * связь бывает и дверью беседы, не только звездой (волна правок А шага 6, Ruling 22). О том, чей
   * это аккаунт, отказ молчит.
   */
  private static Problem linkedElsewhere() {
    return new Problem(
        403,
        "LINKED_ELSEWHERE",
        "Эта встреча на этом устройстве уже связана с другим аккаунтом Telegram");
  }

  /** Есть ли у участника встречи другая личность, кроме названной. */
  private boolean linkedOtherwise(String roomId, String memberId, String identityHash) {
    return rooms
            .jdbc()
            .sql(
                "SELECT COUNT(*) FROM room_identities WHERE room_id=? AND member_id=? AND"
                    + " identity_hash<>?")
            .params(roomId, memberId, identityHash)
            .query(Long.class)
            .single()
        > 0;
  }

  /**
   * Записать встречу после правки связи личности: {@code announce} — изменилось то, что видят
   * остальные (кто-то вышел, у кого-то сменился облик), {@code changed} — изменилась только запись.
   * Событие и объявление сокетам после фиксации — у открытой встречи; завершённой объявлять нечего
   * и некому.
   */
  private void saveAndAnnounce(RoomState room, boolean announce, boolean changed) {
    boolean open = announce && room.closedAt == null;
    if (open) emit(room, "room.changed", EventPayload.changed());
    if (announce || changed) rooms.save(room, now());
    if (open) events.publishEvent(new RoomChanged(room.id));
  }

  /**
   * Снять личность с участника встречи так, чтобы забыванию после этого нечего было искать в этой
   * встрече, — правило «Больше не я» шага 4б ({@link #unlinkCreator}), общее для всех, кто снимает
   * или переносит строку «встреча + личность» мимо забывания: «Убрать из аккаунта» ({@link
   * #unlinkIdentity}) и перенос связи к создателю ({@link #linkMember}) — тоже. «Удалить мои
   * данные» ({@link #forgetIdentity}) находит встречи только по строкам, а чистит в самих встречах:
   * хэш, пропуски, картинку. Снятая строка не должна оставить во встрече ничего из этого.
   *
   * <p>Сеансы, несущие хэш этой личности в {@link RoomState#profiles}, — выданные дверью личности и
   * возвраты, наследующие его, — гаснут, как при забывании: сидящий выходит, как по «Выйти»,
   * пропуск получает новый случайный секрет, облик Telegram — пометка и картинка — снят, хэша в
   * записи больше нет. Участник строки ({@code holder}) со своим профилем устройства — связан
   * звездой, личностью не входил, или вернулся в браузере из избранного — остаётся во встрече со
   * своим пропуском и теряет только пометку и картинку службы: свою картинку (data URI) он ставил
   * сам. Сменённые сеансы той же цепочки остаются без облика ({@link #bareChain}). {@code keep} —
   * участник, к которому связь переходит: его не трогают. Строку, запись встречи и объявление
   * делает вызывающий.
   */
  private Unlinked dropIdentity(
      RoomState room, String identityHash, RoomState.Member holder, RoomState.Member keep) {
    boolean announce = false;
    boolean changed = false;
    var sessions = new HashSet<String>();
    if (holder != null && holder != keep) sessions.add(holder.id);
    for (var member : room.members.values()) {
      if (member == keep) continue;
      if (identityHash.equals(room.profiles.get(member.id))) {
        sessions.add(member.id);
        if (member.human() && member.occupiesSeat()) {
          depart(member);
          announce = true;
        }
        member.secretHash = Secrets.hash(unknownSecret());
        member.via = null;
        member.avatar = null;
        changed = true;
      } else if (member == holder) {
        if ("telegram".equals(member.via)) {
          member.via = null;
          announce = true;
        }
        if (Look.fromService(member.avatar)) {
          member.avatar = null;
          announce = true;
        }
      }
    }
    // Сменённые строки той же цепочки: облик, записанный до шага 6, забывание уже не найдёт.
    var chained = bareChain(room, sessions, keep);
    announce |= chained.announce();
    changed |= chained.changed();
    if (room.profiles
        .entrySet()
        .removeIf(
            entry ->
                identityHash.equals(entry.getValue())
                    && (keep == null || !keep.id.equals(entry.getKey())))) changed = true;
    return new Unlinked(announce, changed || announce);
  }

  /**
   * Служба Telegram: «Убрать из аккаунта» (шаг 6) — снять связь личности с участником обычной
   * встречи. Строки больше нет: дверь личности без ручательства службы отвечает {@code 403
   * IDENTITY_UNKNOWN}, а на полке встреча — {@code gone}. Что остаётся во встрече — по правилу
   * {@link #dropIdentity}: участник, связанный звездой, сидит дальше со своего устройства без
   * пометки и картинки службы; сеанс, вошедший из аккаунта, выходит, и его пропуск гаснет. Хэша
   * личности в записи встречи после этого нет — и в «кто создал» тоже.
   *
   * <p>Ничего не делает, когда связи нет (повтор), встречи нет (уборка её уже унесла — отказ {@code
   * 404} служба повторяла бы зря) и когда встреча закрыта местом: там строка личности — дверь
   * беседы и «Это я» ({@link #telegramHost}), их снимают свои двери. Встреча — до общего замка, как
   * у входа личностью (R236 §6): несуществующая отвечает «снимать нечего», не вставая в очередь;
   * затем общий замок — первым из замков, как у входа и забывания, — и встреча под ним ещё раз.
   */
  @Transactional
  public void unlinkIdentity(String roomId, String identityHash) {
    Objects.requireNonNull(identityHash, "identity");
    RoomState room;
    try {
      read(roomId);
      rooms.lockGlobal();
      room = lock(roomId);
    } catch (Problem gone) {
      if (gone.status() != 404) throw gone;
      return;
    }
    if (Boolean.TRUE.equals(room.placeLocked)) return;
    var linked = linkedMember(room.id, identityHash).orElse(null);
    if (linked == null) return;
    var dropped = dropIdentity(room, identityHash, room.members.get(linked), null);
    boolean changed = dropped.changed();
    if (identityHash.equals(room.createdBy)) {
      room.createdBy = null;
      changed = true;
    }
    rooms
        .jdbc()
        .sql("DELETE FROM room_identities WHERE room_id=? AND identity_hash=?")
        .params(room.id, identityHash)
        .update();
    saveAndAnnounce(room, dropped.announce(), changed);
  }

  /** Сколько записей избранного переносится в аккаунт за раз: полка устройства — десять встреч. */
  static final int IMPORT_LIMIT = 50;

  /** Запись избранного для переноса: встреча и участник, которым профиль в неё возвращается. */
  private record Saved(String roomId, String memberId) {}

  /** Избранное профиля — по номеру встречи: замки встреч берутся всегда в одном порядке. */
  private List<Saved> savedBy(String profileHash) {
    return rooms
        .jdbc()
        .sql(
            "SELECT room_id, member_id FROM favorites WHERE profile_hash=? ORDER BY room_id LIMIT "
                + IMPORT_LIMIT)
        .param(profileHash)
        .query((rs, n) -> new Saved(rs.getString(1), rs.getString(2)))
        .list();
  }

  /**
   * Служба Telegram: перенос полки устройства в аккаунт (шаг 6) — связать личность с участником
   * каждой записи избранного профиля. Секрет профиля человек предъявил службе сам; ядру она
   * называет его хэш — тот же ключ, что у избранного. Избранное устройства при этом не меняется.
   *
   * <p>По каждой записи — то же, что звезда с пропуском её участника ({@link #linkByPass}, {@link
   * #linkMember}), только без отказов: запись, которую звезда не приняла бы, пропускается. Это
   * встреча, которой уже нет; участник, которого нет в записи встречи (не пережил предел строк);
   * встреча, закрытая местом (решение 15); участник исключённый, ждущий в лобби, гость по пропуску
   * беседы; участник, уже связанный с другой личностью (Ruling 3). Ответ — встречи, в которых
   * личность после переноса связана, по номеру встречи, и у каждой — завёл ли связь сам перенос
   * ({@code created}); пропущенных в нём нет.
   *
   * <p>Пустое избранное — ответ без единого замка. Иначе общий замок — первым, затем встречи по
   * номеру, как у забывания ({@link #forgetIdentity}); не больше {@link #IMPORT_LIMIT} записей.
   */
  @Transactional
  public List<ShelfRoom> importFavorites(String identityHash, String profileHash, Look look) {
    Objects.requireNonNull(identityHash, "identity");
    Objects.requireNonNull(profileHash, "profile");
    Objects.requireNonNull(look, "look");
    if (savedBy(profileHash).isEmpty()) return List.of();
    rooms.lockGlobal();
    var answers = new ArrayList<ShelfRoom>();
    for (var saved : savedBy(profileHash)) {
      RoomState room;
      try {
        room = lock(saved.roomId());
      } catch (Problem gone) {
        if (gone.status() != 404) throw gone;
        continue;
      }
      var member = room.members.get(saved.memberId());
      if (member == null
          || Boolean.TRUE.equals(room.placeLocked)
          || member.status == REMOVED
          || member.replacedBy != null
          || !linkable(room, member)) continue;
      var linked = linkMember(room, identityHash, member, look);
      if (linked != null) answers.add(shelfRoom(room, linked.holder(), linked.created()));
    }
    return answers;
  }

  /**
   * Встреча для полки аккаунта глазами участника, с которым связана личность; {@code created} —
   * строку связи завёл этот вызов.
   */
  private ShelfRoom shelfRoom(RoomState room, RoomState.Member member, boolean created) {
    boolean closed = room.closedAt != null;
    int people =
        closed
            ? 0
            : (int) room.members.values().stream().filter(m -> m.human() && onAir(m)).count();
    return new ShelfRoom(
        room.id,
        closed ? "closed" : people > 0 ? "live" : "open",
        room.title,
        room.code,
        people,
        member.owner,
        Boolean.TRUE.equals(room.placeLocked),
        created);
  }

  /**
   * Открыть завершённую встречу заново — из избранного и входом личностью ({@code opener} — профиль
   * того, кто открыл). Закрытую владельцем сервера — не раньше его срока.
   */
  private void reopen(RoomState room, String opener) {
    if (room.closedByServer != null && now() < room.closedByServer)
      throw new Problem(
          403,
          "CLOSED_BY_SERVER",
          "Встречу завершил владелец сервера — открыть её снова пока нельзя",
          Map.of("until", room.closedByServer));
    room.closedByServer = null;
    room.closedFor = null;
    // Открытая заново встреча беседы — новая: сидевшие в прежней читают её, только войдя снова.
    room.closedWith = null;
    room.members.values().forEach(m -> m.atClose = null);
    // Конец встречи это уже унёс; здесь — на случай, если её завершил прежний образ ядра.
    forgetSealed(room);
    freezeHistory(room, room.closedAt);
    room.closedAt = null;
    room.mediaDrained = false;
    // Открытая заново встреча — новая встреча: её время идёт с нового начала, и потолок
    // длительности тоже считается заново.
    room.startedAt = null;
    room.openedAt = now();
    room.endsAt = null;
    room.cinemaTraffic = null;
    for (var observer : observers) observer.opened(room, opener, now());
  }

  /**
   * Тот же человек возвращается новым сеансом. {@code reopens} — завершённую встречу можно открыть
   * (избранное, личность); {@code admitted} — допуск уже есть (членство в беседе), лобби не держит;
   * {@code service} — вход службы (личностью): закрытие местом ({@link #placeGate}) его не держит,
   * он сам и есть дверь беседы; {@code look} — облик, который назвала дверь службы, или {@code
   * null} у возврата по пропуску и из избранного: тогда человек Telegram и гость наследуют прежний;
   * {@code invitedBy} — кто пригласил, как назвала дверь гостя в этот раз (у остальных дверей —
   * {@code null}).
   */
  private Admission returnMember(
      RoomState room,
      RoomState.Member previous,
      Rejoin request,
      boolean reopens,
      boolean admitted,
      boolean service,
      Look look,
      String invitedBy,
      Entrant entrant) {
    return receipt(
        returnScope(room.id, previous),
        request.commandId(),
        request,
        Admission.class,
        () -> {
          /*
           Кто входит на самом деле. Старый клиент и Mini App профиля не присылают — вернувшийся
           остаётся тем профилем (или личностью), каким был, и правило одной встречи (T52) стоит на
           нём: иначе старый пропуск вернул бы человека во встречу, которую он покинул ради другой,
           и он был бы в двух сразу. Согласие выйти оттуда (`leave`) — из самого запроса.
          */
          var who = remembered(room, previous, entrant);
          /*
           Встреча беседы (spec §4, §10 п. 2): по пропуску и из избранного в неё возвращается только
           создатель обычной встречи Cord, которую привязали к месту, — его вход работает, как до
           привязки (`keepsOwnDoor`). Создатель встречи, созданной личностью, входит через службу,
           как все: его допуск — членство в беседе. Проверка — до открытия заново: отказ не должен
           будить завершённую встречу. Сменённый сеанс не проверяется: ниже ему ответят «сеанс
           заменён» — человек уже во встрече на другом устройстве, и «только из Telegram» было бы
           неправдой; повтор принятого возврата отдаёт расписка выше.
          */
          if (!service && previous.replacedBy == null && !keepsOwnDoor(room, previous))
            placeGate(room);
          // Тоже до открытия заново: старый клиент не должен будить завершённую встречу.
          requireAble(room, who);
          var returning = participated(room, previous);
          if (reopens && room.closedAt != null) reopen(room, who.profileHash());
          requireOpen(room);
          if (previous.replacedBy != null)
            throw Problem.conflict(
                "SESSION_REPLACED",
                "Вы уже вошли в эту встречу в другом окне или на другом устройстве");
          // A fresh media identity fences late leave RPCs and old client callbacks.
          // The room, conversation and host rights survive an explicit return.
          var atOnce = returnsAtOnce(room, previous);
          previous.status = LEFT;
          checkDoor(room, previous);
          requireCapacity(room, returning || participated(room, who.profileHash()));
          oneMeeting(room.id, who);
          var member = newMember(room, request.name(), previous.owner, request.commandId(), who);
          /*
           Облик (шаг 4а). Дверь службы называет его с каждым входом заново — и «фото убрано» тоже:
           прежняя картинка не остаётся. Возврат по пропуску и из избранного облика не называет, и
           человек Telegram остаётся собой: пометка и картинка переходят с прежней строки — его
           устройство картинку не шлёт. У остальных, как раньше, картинку пришлёт клиент.

           «Кто пригласил» (шаг 4б) не наследуется никогда: имя называет дверь гостя с каждым
           входом, и нет его в этот раз — нет и пометки; из прежней строки оно уходит тоже.
           Пригласивший мог удалить свои данные — тогда служба имени больше не шлёт, и следующий
           вход гостя стирает его из записи встречи.
          */
          if (look != null) {
            member.via = look.via();
            member.avatar = look.avatar();
          } else if (previous.via != null) {
            member.via = previous.via;
            member.avatar = previous.avatar;
          }
          member.invitedBy = invitedBy;
          previous.invitedBy = null;
          member.codeRequest = !admitted && previous.codeRequest;
          /*
           Исключение заканчивает встречу для человека, а не знакомство с комнатой.

           Раньше статус REMOVED закрывал дверь навсегда: сохранённая комната показывала
           «доступ отозван», а прежний вход больше не работал — и это при том, что та же
           ссылка-приглашение пускала того же человека обратно новым участником. Одно и то же
           действие означало то запрет, то паузу, в зависимости от того, какой дверью пойти.

           Теперь оно означает одно: выйти отсюда сейчас. Вернуться можно тем же путём, каким
           заходят все, — и ровно на тех же условиях: комната с подтверждением спросит
           ведущего снова, а прежнее согласие исключённому не наследуется. Ведущему, которому
           нужен настоящий запрет, отвечает подтверждение входа: оно и есть «не пускать».
          */
          member.approved = admitted || atOnce;
          member.status = member.approved ? JOINING : WAITING;
          member.recoveryDeadline = member.approved ? now() + config.joinSeconds() * 1000L : null;
          room.waitingFrom.remove(previous.id);
          seat(room, member, who);
          previous.owner = false;
          previous.replacedBy = member.id;
          previous.generation++;
          previous.screen = false;
          previous.recoveryDeadline = null;
          /*
           Облик на сменённой строке не остаётся (шаг 6). Она никому не видна и вернуться ею нельзя
           («сеанс заменён»), а пометка и картинка уже перешли к новому сеансу или названы заново.
           Потом их с неё не снял бы никто: «Убрать из аккаунта», перенос связи и «Удалить мои
           данные» чистят действующий сеанс и те, что несут хэш личности, — а сеанс со своим
           профилем устройства, связанный звездой и сменённый перезагрузкой страницы, не из них: путь
           фото человека остался бы в записи встречи.
          */
          previous.via = null;
          previous.avatar = null;
          /*
           Строки участников считаются по людям (SEC-003). У личности во встрече их не больше двух:
           действующая и только что сменённая — та остаётся, чтобы прежнее устройство услышало
           «сеанс заменён», а не «доступ закрыт». Сеансы старше неё уходят сразу: иначе один человек
           беседы повторными входами довёл бы встречу до предела строк (`checkDoor`) и закрыл её
           для всех. Сообщения автора несут его имя сами, строка им не нужна. Только у входов
           службы: в обычной встрече старая вкладка с пропуском позапрошлого сеанса должна узнать,
           что её сменили, — там сменённые строки снимает чистка у предела.
          */
          if (service) {
            room.members.values().removeIf(m -> previous.id.equals(m.replacedBy));
            room.profiles.keySet().retainAll(room.members.keySet());
          }
          rooms
              .jdbc()
              .sql("UPDATE favorites SET member_id=? WHERE room_id=? AND member_id=?")
              .params(member.id, room.id, previous.id)
              .update();
          // Строка личности переходит к новому сеансу так же. Входом для неё считается любое
          // возвращение участника, какой бы дверью: «не заходил неделю» у предела строк
          // (`checkDoor`) — про человека, а не про дверь.
          rooms
              .jdbc()
              .sql(
                  "UPDATE room_identities SET member_id=?, entered_at=? WHERE room_id=? AND"
                      + " member_id=?")
              .params(member.id, now(), room.id, previous.id)
              .update();
          // Вернувшийся — тот же человек с новым идентификатором. Место за столом и фишки
          // принадлежат человеку, а не сессии: без этой строки стул с деньгами остался бы
          // пустовать до конца игры, а его хозяин сидел бы рядом зрителем.
          if (room.poker != null) room.poker.rebind(previous.id, member.id, member.name);
          if (room.durak != null) room.durak.rebind(previous.id, member.id, member.name);
          if (room.chess != null) room.chess.rebind(previous.id, member.id, member.name);
          if (room.gartic != null) room.gartic.rebind(previous.id, member.id, member.name);
          room.emptySince = null;
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          return admission(room, member, request.commandId(), null, who);
        });
  }

  /**
   * Впустит ли встреча вернувшегося сразу или поставит ждать допуска. Прежнее согласие ведущего
   * остаётся в силе, пока он человека не исключил.
   */
  private static boolean returnsAtOnce(RoomState room, RoomState.Member previous) {
    return previous.owner
        || (previous.status != REMOVED && previous.approved)
        || (!previous.codeRequest && !room.approvalRequired && previous.status != WAITING);
  }

  /** Вернувшийся, каким его помнит встреча: своего профиля не назвал — остаётся прежний. */
  private static Entrant remembered(RoomState room, RoomState.Member previous, Entrant entrant) {
    return entrant.profileHash() != null
        ? entrant
        : new Entrant(
            room.profiles.get(previous.id), entrant.leave(), entrant.address(), entrant.caps());
  }

  private static String returnScope(String roomId, RoomState.Member previous) {
    return "rejoin:" + roomId + ":" + previous.id;
  }

  /** Сколько строк участников помнит встреча: дальше уборка, а не нашла что убрать — отказ. */
  static final int MEMBER_ROWS_MAX = 500;

  /** До скольких строк уборка у предела доводит встречу, если срока вышедших не хватило. */
  static final int MEMBER_ROWS_KEEP = 400;

  /**
   * Открыта ли дверь для входящего: сервер принимает и у встречи не кончились входы. Число идущих
   * встреч двери не касается (Р-135). Место во встрече или очередь у двери решает {@link #seat} —
   * когда уже ясно, войдёт человек сразу или будет ждать допуска. {@code returning} — строка, по
   * которой возвращаются, или {@code null} у нового участника.
   */
  private void checkDoor(RoomState room, RoomState.Member returning) {
    if (!config.admissionOpen())
      throw new Problem(503, "DRAINING", "Сервер завершает действующие встречи");
    // Жёсткий предел строк участников (входы и возвраты, не места): снимок и база комнаты не растут
    // без конца. Мест во встрече — `max-participants`, их проверяет `seat`. Остаются те, к кому
    // возвращаются: участник, которым личность входила меньше недели назад (spec §7.10), — иначе
    // человек беседы, заходивший вчера, вернулся бы чужим, — и, пока хватает остальных, участник из
    // избранного. Создатель остаётся всегда (M6): его строка во встрече одна — при возврате флаг
    // переходит новой, — а без неё он вернулся бы рядовым или чужим. Сменённый сеанс уходит сразу,
    // не дожидаясь срока (SEC-003): человек уже во встрече другой строкой, и предел считает людей,
    // а не их входы.
    if (room.members.size() >= MEMBER_ROWS_MAX) {
      var linked =
          new HashSet<>(
              rooms
                  .jdbc()
                  .sql("SELECT member_id FROM room_identities WHERE room_id=? AND entered_at>?")
                  .params(room.id, now() - IDENTITY_KEEPS_MS)
                  .query(String.class)
                  .list());
      var saved =
          new HashSet<>(
              rooms
                  .jdbc()
                  .sql("SELECT member_id FROM favorites WHERE room_id=?")
                  .param(room.id)
                  .query(String.class)
                  .list());
      // Возвращающийся — тоже из тех, к кому возвращаются: его строку сменит новая, и по ней же
      // повтор этого возврата получит свою расписку, а не «доступ закрыт».
      Predicate<RoomState.Member> gone =
          m -> !m.occupiesSeat() && !m.owner && m != returning && !linked.contains(m.id);
      Predicate<RoomState.Member> ordinary = gone.and(m -> !saved.contains(m.id));
      room.members
          .values()
          .removeIf(
              ordinary.and(
                  m ->
                      m.replacedBy != null
                          || now() - m.joinedAt > config.retention().messages().toMillis()));
      // Дверь закрывают живые места, а не память о вышедших: раньше полтысячи вышедших за сутки
      // держали её закрытой для всех. Не хватило срока — уходят и недавние, сколько бы времени ни
      // прошло. Убранный возвращается не по пропуску, а как новый: по коду или ссылке.
      if (room.members.size() >= MEMBER_ROWS_MAX) trimRows(room, ordinary);
      // Не хватило и рядовых — уходят строки, которые держит только избранное: предел и здесь
      // считает живые места. Сама запись избранного остаётся: встреча в списке человека есть, с
      // пометкой «участника нет» (`FavoriteService.list`), и входит он в неё как новый.
      if (room.members.size() >= MEMBER_ROWS_MAX) trimRows(room, gone);
      room.profiles.keySet().retainAll(room.members.keySet());
    }
    if (room.members.size() >= MEMBER_ROWS_MAX)
      throw new Problem(
          429, "SESSION_LIMIT", "Слишком много повторных входов в эту встречу. Попробуйте позже");
  }

  /**
   * Довести встречу до {@link #MEMBER_ROWS_KEEP} строк, убирая из {@code candidates}: сначала
   * строки, по которым на связь никто не выходил, затем самые давние по входу. Человек, который во
   * встрече был, дорожит возвращением больше, чем строка, оставшаяся от одного захода к двери.
   */
  private static void trimRows(RoomState room, Predicate<RoomState.Member> candidates) {
    room.members.values().stream()
        .filter(candidates)
        .sorted(
            Comparator.comparing((RoomState.Member m) -> m.mediaSid != null)
                .thenComparingLong(m -> m.joinedAt))
        .limit(room.members.size() - MEMBER_ROWS_KEEP)
        .map(m -> m.id)
        .toList()
        .forEach(room.members::remove);
  }

  /**
   * Есть ли серверам куда принять человека (Р-167): в идущую встречу — пока её узел не дошёл до
   * второго порога; в пустую — это начало встречи — ещё и пока не заняты все узлы.
   *
   * <p>{@code returning} — человек уже был в этой встрече ({@link #participated}): обрыв, сменённая
   * сеть или перезагрузка страницы не повод оставить его за дверью. Боты сюда не ходят, а переезд
   * узла людей заново не впускает.
   */
  private void requireCapacity(RoomState room, boolean returning) {
    if (returning) return;
    if (nodes.fullForEntry(room.mediaNode)) throw serversFull(true);
    if (room.seatedHumans() == 0 && nodes.fullForNew()) throw serversFull(false);
  }

  private Problem serversFull(boolean entry) {
    nodes.refused(entry);
    return new Problem(
        503,
        "SERVERS_FULL",
        "Все серверы сейчас заняты. Попробуйте подключиться чуть позже",
        Map.of("retryAfter", MediaNodes.RETRY_AFTER_SECONDS));
  }

  /**
   * Был ли человек во встрече с тех пор, как она идёт: занимает место, ждёт у двери или выпал.
   * Исключённый ведущим — не был: он входит заново. Завершённая встреча кончилась для всех.
   */
  private static boolean participated(RoomState room, RoomState.Member member) {
    if (room.closedAt != null || member.status == REMOVED) return false;
    return member.occupiesSeat()
        || member.joinedAt >= (room.openedAt != null ? room.openedAt : room.createdAt);
  }

  /** То же по профилю или личности входящего — у дверей, которые заводят новую строку. */
  private static boolean participated(RoomState room, String profile) {
    return profile != null
        && room.members.values().stream()
            .anyMatch(
                m -> m.human() && profile.equals(room.profiles.get(m.id)) && participated(room, m));
  }

  /**
   * Место во встрече или очередь у двери для только что вошедшего {@code member} (уже в комнате, со
   * своим статусом).
   *
   * <p>Место — только для людей. Бот его не занимает: иначе встреча с музыкой вмещала бы на одного
   * человека меньше, чем написано в настройках (T06, П3). SFU пускает на четыре подключения больше
   * предела — как раз для ботов и переходных сессий.
   *
   * <p>Ожидающий допуска места не занимает (A5): у двери свой потолок {@code meeting.waiting} и не
   * больше {@code per-ip.waiting-per-room} заявок с одного адреса. Место он получает, когда ведущий
   * его впустит, — и только если оно есть ({@link #admitWaiting}).
   *
   * <p>Место сразу в шифрованной встрече — ещё и предел входов ({@link #countEntry}). Он последний:
   * после него вход уже ни в чём не отказывает, и засчитан бывает только принятый.
   */
  private void seat(RoomState room, RoomState.Member member, Entrant entrant) {
    if (!member.human()) return;
    if (member.status != WAITING) {
      if (room.seatedHumans() > config.maxParticipants()) throw roomFull();
      if (room.encrypted()) countEntry(room, entrant);
      return;
    }
    room.waitingFrom
        .keySet()
        .removeIf(id -> room.members.get(id) == null || room.members.get(id).status != WAITING);
    if (room.waitingHumans() > config.meeting().waiting())
      throw Problem.conflict(
          "WAITING_FULL", "Зал ожидания встречи заполнен. Попробуйте чуть позже");
    if (entrant.address() == null) return;
    var from = secrets.address(entrant.address());
    if (room.waitingFrom.values().stream().filter(from::equals).count()
        >= config.abuse().perIp().waitingPerRoom())
      throw new Problem(
          429, "WAITING_LIMIT", "Из вашей сети уже ждут в зале ожидания этой встречи");
    room.waitingFrom.put(member.id, from);
  }

  /** За какой срок даётся запас входов в шифрованную встречу. */
  private static final Duration ENTRIES_SPARE = Duration.ofHours(1);

  /** Сколько отклонённых попыток в минуту с одного адреса доходят до самой встречи (Р-189). */
  private static final Rate ENTRY_TRIES = Rate.perMinute(60);

  /**
   * Предел входов с одного адреса в одну шифрованную встречу (Р-189). Каждый вход стоит всем её
   * участникам служебных сообщений шифрования, и частыми выходами и входами один адрес не должен
   * занимать их связь.
   *
   * <p>Окон два. Запас — два полных состава встречи в час: офис за одним адресом входит целиком и
   * целиком возвращается после обрыва. Темп — {@code per-ip.e2ee-entries}: он пускает и дальше,
   * когда запас потрачен. Отказ — только когда исчерпаны оба; отклонённый вход не засчитан. Адреса
   * нет — считаем по профилю или личности, нет ни того, ни другого — не считаем.
   *
   * <p>Пометки {@link Problem#perAddress} у отказа нет: за адресом может быть честный класс, и
   * закрывать его надолго незачем. Поэтому и повтор после отказа к автоблоку не ведёт: шаги общих
   * пределов адреса дверь возвращает ({@code api.Entries}), а у самих отклонённых попыток счёт свой
   * ({@link #entryGate}).
   */
  private void countEntry(RoomState room, Entrant entrant) {
    var pace = config.abuse().perIp().e2eeEntries();
    var key = entryKey(room.id, entrant);
    if (pace.unlimited() || key == null) return;
    if (entriesSpent(room.id, entrant)) {
      limits.hit("e2ee-entry-refused:" + key, ENTRY_TRIES);
      throw entryRate();
    }
    // Имена у счётчиков разные: темп могут назвать и за час, а период — часть ключа окна.
    limits.hit("e2ee-entry-spare:" + key, entriesSpare());
    limits.hit("e2ee-entry:" + key, pace);
  }

  /**
   * Дверь встречи до общего замка: отклонённых попыток отсюда за минуту уже столько, что следующая
   * получает тот же отказ, не вставая в очередь ко встрече (Р-189). К автоблоку это не ведёт.
   *
   * <p>Одного счёта попыток мало: его окно открывается позже окон предела и кончается позже них, и
   * держал бы он тех, кого предел уже впускает. Поэтому отказывает он, только пока исчерпан и сам
   * предел. Повтор принятого входа ({@code scope} — его расписка) — тот же вход, а не попытка.
   *
   * <p>Кого встреча поставит ждать допуска, того дверь сюда не ведёт: он ещё не входит, и предел
   * входов не о нём. Режима встречи она здесь может ещё не знать: открытой проверка стоит одного
   * чтения счётчика.
   */
  void entryGate(String roomId, Entrant entrant, String scope, UUID commandId) {
    if (entryHeld(roomId, entrant, scope, commandId)) throw entryRate();
  }

  /**
   * {@link #entryGate} у двери, которая знает вернувшегося только по записи ({@code member}): из
   * избранного и с полки аккаунта. Встреча читается, лишь когда граница пройдена. Записи нет или
   * вернувшийся встанет ждать — ответит сама дверь.
   */
  void returnGate(
      String roomId,
      Supplier<Optional<String>> member,
      Entrant entrant,
      String scope,
      UUID commandId) {
    if (!entryHeld(roomId, entrant, scope, commandId)) return;
    var seen = read(roomId);
    if (member.get().map(seen.members::get).filter(m -> returnsAtOnce(seen, m)).isPresent())
      throw entryRate();
  }

  private boolean entryHeld(String roomId, Entrant entrant, String scope, UUID commandId) {
    var key = entryKey(roomId, entrant);
    return key != null
        && !config.abuse().perIp().e2eeEntries().unlimited()
        && limits.exhausted("e2ee-entry-refused:" + key, ENTRY_TRIES)
        && entriesSpent(roomId, entrant)
        && !receipted(scope, commandId);
  }

  /** Исчерпан ли предел входов отсюда в эту шифрованную встречу (Р-189) — без шага счётчиков. */
  public boolean entriesSpent(String roomId, Entrant entrant) {
    var key = entryKey(roomId, entrant);
    return key != null
        && limits.exhausted("e2ee-entry-spare:" + key, entriesSpare())
        && limits.exhausted("e2ee-entry:" + key, config.abuse().perIp().e2eeEntries());
  }

  private Rate entriesSpare() {
    return new Rate(2 * config.maxParticipants(), ENTRIES_SPARE);
  }

  /** Встреча и откуда входят: адрес, без него профиль; неизвестно ни то, ни другое — null. */
  private static String entryKey(String roomId, Entrant entrant) {
    if (entrant.address() != null) return roomId + ":" + entrant.address();
    return entrant.profileHash() != null ? roomId + ":profile:" + entrant.profileHash() : null;
  }

  public static Problem entryRate() {
    return new Problem(
        429,
        "ENTRY_RATE",
        "Из вашей сети слишком часто входят в эту встречу. Попробуйте через минуту");
  }

  /** Ведущий впускает ожидающего — если во встрече есть место (A5). */
  private void admitWaiting(RoomState room, RoomState.Member target) {
    target.approved = true;
    target.status = JOINING;
    target.recoveryDeadline = now() + config.joinSeconds() * 1000L;
    room.waitingFrom.remove(target.id);
    if (target.human() && room.seatedHumans() > config.maxParticipants()) throw roomFull();
  }

  private Problem roomFull() {
    return Problem.conflict(
        "ROOM_FULL", "Во встрече нет свободных мест (предел — " + config.maxParticipants() + ")");
  }

  @Transactional
  public Admission join(String roomId, Join request) {
    return join(roomId, request, Entrant.UNKNOWN);
  }

  @Transactional
  public Admission join(String roomId, Join request, Entrant entrant) {
    maintenance.requireOpenDoors();
    /*
     Встреча и приглашение — до общего замка и без замков вовсе (R236 §6). Раньше замок брался
     первым, и вход по ссылке в несуществующую встречу или с выдуманным приглашением вставал в общую
     очередь входов. Повтор уже принятого входа (та же расписка) идёт прежним путём: человек,
     повторивший запрос после обрыва, получает свой вход, даже если приглашение успели отозвать.
    */
    if (!receipted("join:" + roomId, request.commandId())) {
      var seen = read(roomId);
      requireOpen(seen);
      requireInvite(seen, request.invite());
      placeGate(seen);
      // Кого поставят ждать допуска, тот ещё не входит — предел входов не о нём.
      if (!seen.approvalRequired) entryGate(roomId, entrant, "join:" + roomId, request.commandId());
    }
    rooms.lockGlobal();
    var room = lock(roomId);
    return receipt(
        "join:" + roomId,
        request.commandId(),
        request,
        Admission.class,
        () -> {
          requireOpen(room);
          if (!config.admissionOpen())
            throw new Problem(503, "DRAINING", "Сервер завершает действующие встречи");
          requireInvite(room, request.invite());
          placeGate(room);
          requireAble(room, entrant);
          checkDoor(room, null);
          requireCapacity(room, participated(room, entrant.profileHash()));
          oneMeeting(room.id, entrant);
          var member = newMember(room, request.name(), false, request.commandId(), entrant);
          seat(room, member, entrant);
          room.emptySince = null;
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          return admission(room, member, request.commandId(), null, entrant);
        });
  }

  /**
   * В шифрованную встречу входит только клиент, который умеет её шифровать (Р-176): остальные
   * прислали бы в неё открытое и не прочли бы чужого. Дверь спрашивает это после своей проверки
   * приглашения, кода или пропуска — посторонний режима встречи не узнаёт — и до первого изменения:
   * отказ не заводит участника, не будит завершённую встречу и не выводит из другой.
   */
  public void requireAble(RoomState room, Entrant entrant) {
    if (!able(room, entrant)) throw clientCannotEncrypt();
  }

  /**
   * Содержимое встречи — переписку, превью показа, файлы, доску — ядро принимает открытым только в
   * открытой встрече (Р-176). В шифрованной отказывает, пока у содержимого нет запечатанного вида:
   * клиент, который прислал открытое, ошибся, и сохранить это значило бы нарушить обещание встречи.
   * Запечатанный вид есть у переписки ({@link RoomState#sealedChat}) и у файлов чата (Р-208, {@code
   * AttachmentService}).
   */
  public void requirePlain(RoomState room) {
    if (room.encrypted())
      throw Problem.conflict("E2EE_CONTENT", "В зашифрованной встрече это пока недоступно");
  }

  /**
   * Умение режима N — все слова от {@code e2ee1} до {@code e2ee<N>}: каждый режим — прежний и ещё
   * что-то. Открытая встреча умений не спрашивает.
   */
  private static boolean able(RoomState room, Entrant entrant) {
    for (int mode = 1; mode <= room.mode(); mode++) if (!entrant.can("e2ee" + mode)) return false;
    return true;
  }

  /** Приглашение встречи настоящее: не отозвано и не истекло — иначе {@code 403}. */
  private void requireInvite(RoomState room, String invite) {
    var hash = Secrets.hash(invite);
    var valid =
        room.invites.values().stream()
            .anyMatch(
                i -> !i.revoked() && i.expiresAt() > now() && Secrets.equal(i.secretHash(), hash));
    if (!valid) throw new Problem(403, "INVITE_INVALID", "Приглашение истекло или отозвано");
  }

  /**
   * Встреча закрыта местом Telegram (spec §4, §10 п. 2): пока она привязана к беседе, её открывает
   * беседа — входом службы ({@link #enterByIdentity}), — а публичные двери новых входов не дают: ни
   * приглашение, ни возврат по пропуску и из избранного (кроме создателя встречи Cord, привязанной
   * к месту, {@link #keepsOwnDoor}), ни новая строка избранного ({@link FavoriteService#save}). И
   * вход службы — только с ручательством членства: связанной личности без него (вход с полки
   * аккаунта, шаг 6) отвечают так же. Проверка — после приглашения: что встреча из беседы, узнаёт
   * только тот, у кого живая ссылка. Код сюда не ходит — ему отвечают как на неверный код ({@link
   * #codeMiss}), чтобы перебор не нашёл встречу.
   *
   * <p>Тем же отказом отвечают двери чтения тому, кто во встрече не сидит ({@link #reader}):
   * пропуск комнаты остаётся у вышедшего, а из беседы его могли исключить.
   *
   * <p>Сидящих во встрече закрытие не касается: связь, восстановление, чтение и пропуск медиа идут
   * по действующему пропуску, мимо дверей.
   */
  static void placeGate(RoomState room) {
    if (Boolean.TRUE.equals(room.placeLocked))
      throw new Problem(403, "TELEGRAM_ONLY", "Эта встреча открывается из беседы Telegram");
  }

  /**
   * Приглашение от бота — одно на комнату, пока оно живо (A11 модели угроз).
   *
   * <p>Раньше каждый {@code /meet} выдавал новое, и сотня команд от любого участника группы
   * выбирала потолок в сто приглашений комнаты на сутки: ведущий больше не мог пригласить никого.
   * Ссылка выводится из номера приглашения и секрета сервера, поэтому ту же ссылку можно выдать
   * снова, не храня её. Отозванное или почти истёкшее — повод выдать новое.
   */
  @Transactional
  public String serviceInvite(String roomId) {
    maintenance.requireOpenDoors();
    var room = lock(roomId);
    requireOpen(room);
    var held = room.botInvite == null ? null : room.invites.get(room.botInvite);
    if (held != null && !held.revoked() && held.expiresAt() > now() + 3_600_000L)
      return inviteUrl(room, held.id());
    room.botInvite = newInvite(room);
    var url = inviteUrl(room, room.botInvite);
    emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
    return url;
  }

  /**
   * Служба кинозала: встреча выбрала {@code percent} процентов своего потолка трафика (A8).
   *
   * <p>Ядро трафик не считает — считает служба, она же и отказывает сверх потолка. Здесь только
   * память для снимка: всем во встрече — плашка, и тем, кто войдёт позже. Доля только растёт,
   * повтор ничего не меняет; завершённой встрече сообщать нечего.
   */
  @Transactional
  public void cinemaTraffic(String roomId, int percent) {
    var room = lock(roomId);
    if (room.closedAt != null) return;
    if (room.cinemaTraffic != null && room.cinemaTraffic >= percent) return;
    room.cinemaTraffic = percent;
    emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
  }

  /**
   * Служба Telegram: флаги встречи беседы — «закрыта местом» и «закреплена» (spec §10 пп. 2–3).
   *
   * <p>Служба присылает оба флага целиком при каждой привязке и отвязке и повторяет их сверкой,
   * поэтому повтор ничего не меняет: отметка закрепления ставится один раз и не сдвигается, а
   * комната без изменений не переписывается и никого не будит. Завершённой встрече флаги тоже
   * меняются — место отвязывают и тогда, когда во встрече никого.
   *
   * <p>Смена флагов открытой встречи (шаг 4б) — {@code room.changed} и объявление сокетам после
   * фиксации: снимок несёт «название задаёт беседа» ({@code titleLocked}), и у сидящих оно должно
   * появиться или пропасть сразу, а не после перезагрузки. Сидящие при этом остаются во встрече.
   *
   * <p>Место снято — снят и список сидевших при закрытии ({@link RoomState#closedWith}): он нужен
   * только двери встречи беседы, обычная отвечает и вышедшему ({@link #reader}). Иначе привязка
   * заново вернула бы прежним сидевшим чтение итога по старому списку. Список, который оставил
   * прежний образ (он снимает флаг, а список — нет), снимает и повтор тех же флагов.
   */
  @Transactional
  public void telegramFlags(String roomId, boolean placeLocked, boolean pinned) {
    var room = lock(roomId);
    // Снятый флаг — null, а не false: комната без места пишется ровно как до флагов (откат образа).
    Boolean locked = placeLocked ? Boolean.TRUE : null;
    Long pinnedAt = pinned ? (room.pinnedAt != null ? room.pinnedAt : now()) : null;
    boolean changed =
        !Objects.equals(room.placeLocked, locked) || !Objects.equals(room.pinnedAt, pinnedAt);
    boolean stale = locked == null && room.closedWith != null;
    if (!changed && !stale) return;
    /*
     Отвязка закреплённой засчитывается как последний вход (Ruling 6): срок сохранённой идёт от неё,
     а не от давнего ухода последнего человека — иначе месяц простоявшую закреплённой встречу уборка
     унесла бы тем же проходом. Повторное «не закреплена» сюда не попадает — срок не сдвигается.

     Своего поля нет: отметку несёт `emptySince`. Он входит в `lastSeenAt`, и `save` переносит её в
     `rooms.last_seen_at`; а у завершённой встречи больше ни на что не влияет — `Lifecycle` смотрит
     его только у открытой, возврат во встречу сбрасывает. Открытой сдвигать нечего: она закроется
     позже отвязки, и `closedAt` будет свежее.
    */
    if (room.pinnedAt != null && !pinned && room.closedAt != null)
      room.emptySince = Math.max(room.emptySince != null ? room.emptySince : 0, now());
    room.placeLocked = locked;
    room.pinnedAt = pinnedAt;
    if (locked == null) room.closedWith = null;
    boolean announce = changed && room.closedAt == null;
    if (announce) emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
    if (announce) events.publishEvent(new RoomChanged(room.id));
  }

  /**
   * Служба Telegram: название встречи беседы — то, что у беседы или темы, к которой она привязана.
   *
   * <p>Служба присылает название при каждом открытии Cord в этом месте, поэтому повтор ничего не
   * меняет: то же название — комната не переписывается и участников не будит. Новое — {@code
   * room.changed}, и все во встрече перечитывают снимок, как после {@link #roomSettings}.
   *
   * <p>Завершённой встрече название тоже меняется — беседу переименовывают и тогда, когда во
   * встрече никого, — но она от этого не открывается: в записи меняется только название. {@code
   * emptySince}, {@code closedWith} и отметка последнего входа остаются как были, так что срок
   * уборки от переименования не сдвигается; события нет — слушать его некому.
   *
   * <p>Правила названия — те же, что при создании ({@link Names#title}). Привязана ли встреча к
   * месту, здесь не спрашивается: дверь открыта только ключу службы, и какие встречи называть,
   * знает она.
   */
  @Transactional
  public void telegramTitle(String roomId, String title) {
    var room = lock(roomId);
    var named = Names.title(title);
    if (named.equals(room.title)) return;
    room.title = named;
    if (room.closedAt == null) emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
  }

  /**
   * Служба Telegram: кто спрашивает о встрече пропуском комнаты — её создатель во встрече? (шаг
   * 4б). Перед кодом привязки и для панели «Подключить Telegram»: решение о привязке — создателя
   * (право {@code telegram.link}), и принимает его ядро, а не копия правила у службы.
   *
   * <p>Без замка и без записи. Отказы — те же, что у {@link #roomSettings}: встречи нет — {@code
   * 404}, чужой или выдуманный пропуск, не создатель, создатель вне встречи и завершённая встреча —
   * {@code 403} ({@link #seatedCreator}), истёкшая история — {@code 410}. {@code identityHash} —
   * хэш личности привязавшего или {@code null}: ответ скажет, связана ли она с создателем («Это я»,
   * {@link #telegramHost}).
   */
  public PlaceOwner telegramOwner(String roomId, String credential, String identityHash) {
    var room = read(roomId);
    var creator = seatedCreator(room, credential);
    boolean hosted =
        identityHash != null
            && linkedMember(room.id, identityHash).filter(creator.id::equals).isPresent();
    return new PlaceOwner(
        room.title, Boolean.TRUE.equals(room.placeLocked), rooms.placeFounded(room.id), hosted);
  }

  /**
   * Служба Telegram: кто во встрече предъявил этот пропуск — перед приглашением в беседу. В отличие
   * от {@link #telegramOwner}, годится любой сидящий человек, а не только создатель. Без замка и
   * без записи. Чужой пропуск, служба, ждущий у двери, вышедший и завершённая встреча — {@code
   * 403}.
   */
  public PlaceSeat telegramSeat(String roomId, String credential) {
    var room = read(roomId);
    var member = authenticate(room, credential);
    if (!member.human()
        || !member.occupiesSeat()
        || member.status == RoomState.Status.WAITING
        || room.closedAt != null) throw Problem.forbidden();
    var people = (int) room.members.values().stream().filter(m -> m.human() && onAir(m)).count();
    return new PlaceSeat(member.name, "guest".equals(member.via), people);
  }

  /**
   * Служба Telegram: «Это я» (шаг 4б, Р10) — создатель встречи Cord, привязанной к беседе,
   * связывает с собой личность привязавшего: дверь беседы ({@link #enterByIdentity}) этой личностью
   * возвращает его организатором, а прежний сеанс получает «сеанс заменён».
   *
   * <p>Только у встречи, закрытой местом и созданной не личностью ({@code 409 HOST_UNAVAILABLE}): у
   * встречи без места входить из Telegram некуда, а создатель встречи беседы и так входит из неё.
   * Личность связана с другим участником этой встречи — он, если сидит, выходит, как по «Выйти»
   * (остальные видят это сразу), и строка переходит к создателю. Связана с создателем — ничего.
   * Связать — значит и снять прежнюю «Это я» другой личности ({@link #unlinkCreator}):
   * организатором из Telegram входит только привязавший.
   *
   * <p>Пропуск — до замков (R236 §6); затем общий замок и встреча, как у входа: новую строку
   * личности пишут только двери под общим замком, и забывание личности ({@link #forgetIdentity})
   * между своим списком и концом её не пропустит.
   */
  @Transactional
  public void telegramHost(String roomId, String credential, String identityHash) {
    Objects.requireNonNull(identityHash, "identity");
    verify(roomId, credential);
    rooms.lockGlobal();
    var room = lock(roomId);
    var creator = seatedCreator(room, credential);
    if (!Boolean.TRUE.equals(room.placeLocked) || rooms.placeFounded(room.id))
      throw hostUnavailable();
    var linked = linkedMember(room.id, identityHash).orElse(null);
    if (creator.id.equals(linked)) return;
    boolean left = false;
    var seated = linked == null ? null : room.members.get(linked);
    if (seated != null && seated.human() && seated.occupiesSeat()) {
      depart(seated);
      left = true;
    }
    var unlinked = unlinkCreator(room, creator.id, identityHash);
    left |= unlinked.announce();
    if (left) emit(room, "room.changed", EventPayload.changed());
    if (left || unlinked.changed()) rooms.save(room, now());
    // Сокеты встречи узнают о выходе сразу после фиксации, а не на следующем проходе.
    if (left) events.publishEvent(new RoomChanged(room.id));
    linkIdentity(room.id, identityHash, creator.id);
  }

  /**
   * Служба Telegram: обратное «Это я» — строка личности создателя снята ({@link #unlinkCreator}), и
   * дверь беседы той личностью организатора больше не возвращает. Нет строки — ничего. Встрече, с
   * которой место уже сняли, — тоже можно: строка осталась бы связью с создателем. У встречи,
   * созданной личностью, — {@code 409 HOST_UNAVAILABLE}: эта строка — единственная дверь её
   * создателя, по пропуску он не возвращается ({@link #keepsOwnDoor}).
   */
  @Transactional
  public void telegramUnhost(String roomId, String credential) {
    verify(roomId, credential);
    var room = lock(roomId);
    var creator = seatedCreator(room, credential);
    if (rooms.placeFounded(room.id)) throw hostUnavailable();
    var unlinked = unlinkCreator(room, creator.id, null);
    if (unlinked.announce()) emit(room, "room.changed", EventPayload.changed());
    if (unlinked.changed()) rooms.save(room, now());
    if (unlinked.announce()) events.publishEvent(new RoomChanged(room.id));
  }

  /**
   * Что сняла личность с участников встречи ({@link #dropIdentity}): {@code announce} — изменилось
   * то, что видят остальные (кто-то из сидящих вышел, у оставшегося сменился облик), {@code
   * changed} — изменилась запись встречи.
   */
  private record Unlinked(boolean announce, boolean changed) {}

  /**
   * Снять строки личностей, связанных с создателем {@code creatorId}, кроме {@code keep} (её
   * связывают заново), — так, чтобы забыванию после этого нечего было искать в этой встрече.
   * «Удалить мои данные» ({@link #forgetIdentity}) находит встречи только по строкам «встреча +
   * личность», а чистит в самих встречах: хэш, пропуски, картинку. Снятая строка не должна оставить
   * во встрече ничего из этого — забывание эту встречу уже не найдёт.
   *
   * <p>Поэтому вместе со строкой уходит и хэш снятой личности из {@link RoomState#profiles}, а её
   * сеансы — те, что несут этот хэш: выданные дверью беседы и возвраты из Mini App, наследующие
   * его, — гаснут, как при забывании: сидящий выходит, как по «Выйти», пропуск получает новый
   * случайный секрет, а облик Telegram — пометка и картинка — снят. Без этого создатель, вернувшись
   * из избранного, унаследовал бы от погашенной строки и то и другое ({@link #returnMember}).
   * Пропуск, выданный входу из Telegram, после снятия «Это я» организатором не возвращает. Сеанс
   * создателя в браузере несёт свой профиль устройства: он остаётся во встрече со своим пропуском и
   * теряет только пометку и картинку службы — они у него от звезды в аккаунт (шаг 6: её строка — та
   * же «Это я») или унаследованы от входа из Telegram. Правило общее с «Убрать из аккаунта» —
   * {@link #dropIdentity}. Запись встречи и объявление — у вызывающего.
   */
  private Unlinked unlinkCreator(RoomState room, String creatorId, String keep) {
    var dropped =
        rooms
            .jdbc()
            .sql(
                "SELECT identity_hash FROM room_identities WHERE room_id=? AND member_id=?"
                    + " ORDER BY identity_hash")
            .params(room.id, creatorId)
            .query(String.class)
            .list()
            .stream()
            .filter(hash -> !hash.equals(keep))
            .toList();
    boolean announce = false;
    boolean changed = false;
    for (var hash : dropped) {
      var one = dropIdentity(room, hash, room.members.get(creatorId), null);
      announce |= one.announce();
      changed |= one.changed();
      rooms
          .jdbc()
          .sql("DELETE FROM room_identities WHERE room_id=? AND identity_hash=?")
          .params(room.id, hash)
          .update();
    }
    return new Unlinked(announce, changed);
  }

  /**
   * Создатель, который сейчас во встрече, — для дверей службы с пропуском комнаты (шаг 4б). Порядок
   * и отказы — как у {@link #roomSettings}: пропуск, право, открытая встреча. Вышедший создатель
   * права не имеет ({@code 403}): пропуск остаётся у браузера и после выхода, а решать о привязке
   * должен тот, кто во встрече.
   */
  private RoomState.Member seatedCreator(RoomState room, String credential) {
    var member = authenticate(room, credential);
    if (!member.occupiesSeat()) throw Problem.forbidden();
    Permissions.require(room, member, Action.TELEGRAM_LINK);
    requireOpen(room);
    return member;
  }

  private static Problem hostUnavailable() {
    return Problem.conflict(
        "HOST_UNAVAILABLE",
        "Вход организатором из Telegram есть только у встречи Cord, привязанной к беседе");
  }

  /**
   * Название и режим входа встречи, которая уже идёт.
   *
   * <p>Ровно тот же порядок, что у настроек интеграций рядом: взять замок, узнать участника,
   * убедиться, что он ведущий и комната открыта, поменять, объявить. Объявление обязательно —
   * `room.changed` заставляет всех перечитать снимок, и без него новое название знал бы только тот,
   * кто его ввёл.
   */
  @Transactional
  public Snapshot roomSettings(String roomId, String credential, Contracts.RoomSettings settings) {
    var room = lockFor(roomId, credential);
    var member = authenticate(room, credential);
    Permissions.require(room, member, Action.ROOM_SETTINGS);
    requireOpen(room);
    // Проверка та же, что при создании: @NotBlank отсекает пустое и одни пробелы, @Size —
    // длину. Дублировать её здесь значило бы завести второе место, где она может разойтись.
    var title = Names.title(settings.title());
    // Встреча привязана к беседе — называется как беседа или тема, и переименовывает её только
    // служба (`telegramTitle`). То же название с другим режимом входа — не переименование.
    if (Boolean.TRUE.equals(room.placeLocked) && !title.equals(room.title))
      throw new Problem(409, "TITLE_LOCKED", "Название встречи задаёт беседа Telegram");
    room.title = title;
    room.approvalRequired = settings.approvalRequired();
    emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
    return snapshotFor(room, member);
  }

  @Transactional
  public Snapshot integrationSettings(String roomId, String credential, boolean enabled) {
    var room = lockFor(roomId, credential);
    var member = authenticate(room, credential);
    Permissions.require(room, member, Action.ROOM_INTEGRATIONS);
    requireOpen(room);
    room.integrationsAllowed = enabled;
    emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
    return snapshotFor(room, member);
  }

  /** Worker-only entry point; user authorization is checked before calling this internal API. */
  @Transactional
  public Admission addMusicService(String roomId, UUID commandId) {
    rooms.lockGlobal();
    var room = lock(roomId);
    requireOpen(room);
    return receipt(
        "service:" + roomId,
        commandId,
        "music",
        Admission.class,
        () -> {
          if (room.members.values().stream()
              .anyMatch(m -> "music".equals(m.service) && m.occupiesSeat()))
            throw Problem.conflict("SERVICE_EXISTS", "Музыкальный сервис уже подключён");
          // Та же граница с другой стороны: пока комната смотрит кино, музыке в ней места нет.
          stageBusy(room, Occupant.CINEMA);
          checkDoor(room, null);
          var member = newMember(room, "Музыка", false, commandId, Entrant.UNKNOWN);
          member.service = "music";
          member.approved = true;
          member.status = JOINING;
          member.recoveryDeadline = now() + config.joinSeconds() * 1000L;
          emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          return admission(room, member, commandId, null, Entrant.UNKNOWN);
        });
  }

  private RoomState.Member newMember(
      RoomState room, String name, boolean owner, UUID commandId, Entrant entrant) {
    var m = new RoomState.Member();
    m.id = UUID.randomUUID().toString();
    m.name = Names.person(name);
    m.owner = owner;
    m.joinedAt = now();
    m.status = (!owner && room.approvalRequired) ? WAITING : JOINING;
    m.approved = m.status == JOINING;
    m.recoveryDeadline = m.status == JOINING ? now() + config.joinSeconds() * 1000L : null;
    m.secretHash =
        Secrets.hash(secrets.derive("session:" + room.id + ":" + m.id + ":" + commandId));
    room.members.put(m.id, m);
    if (entrant.profileHash() != null) room.profiles.put(m.id, entrant.profileHash());
    return m;
  }

  /**
   * Одна активная встреча на профиль устройства (T52, П13).
   *
   * <p>Стоит в каждой двери во встречу — создать, по ссылке, по коду, вернуться, из избранного —
   * под общим замком ({@code lockGlobal}): две вкладки, входящие одновременно в две встречи,
   * проходят её по очереди, и вторая уже видит первую.
   *
   * <p>Живое участие этого профиля в другой открытой встрече ({@link RoomState#engages}) — отказ
   * {@code 409 ALREADY_IN_MEETING} с её названием. Повтор с {@code X-Cord-Leave}, называющим ровно
   * эту встречу, закрывает прежнее участие обычным выходом — остальные видят и слышат его как любой
   * другой — и пускает. Всё это одна транзакция: откажи дверь дальше, выход откатится вместе со
   * входом. Та же встреча во второй вкладке — не вторая встреча; боты и вход без профиля правила не
   * знают.
   */
  private void oneMeeting(String roomId, Entrant entrant) {
    var profile = entrant.profileHash();
    if (!config.meeting().oneActivePerProfile() || profile == null) return;
    long at = now();
    var elsewhere =
        rooms.all().stream()
            .filter(
                r ->
                    !r.id.equals(roomId)
                        && r.engages(profile, at, stored -> heartbeat.deadline(stored, at)))
            .toList();
    for (var other : elsewhere)
      if (!other.id.equals(entrant.leave()))
        throw new Problem(
            409,
            "ALREADY_IN_MEETING",
            "Вы уже во встрече «" + other.title + "»",
            Map.of("roomId", other.id, "title", other.title));
    for (var other : elsewhere) leaveFor(other.id, profile);
  }

  /** Выход профиля из встречи — тот же, что по кнопке «Выйти», для каждой его вкладки в ней. */
  private void leaveFor(String roomId, String profile) {
    var room = lock(roomId);
    for (var member : room.members.values())
      if (member.human() && member.occupiesSeat() && profile.equals(room.profiles.get(member.id)))
        depart(member);
    emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
    // Сокеты той встречи узнают о выходе сразу после фиксации, а не на следующем проходе.
    events.publishEvent(new RoomChanged(room.id));
  }

  /**
   * Служба Telegram: забыть личность — «Удалить мои данные» (spec §7.10, шаг 5).
   *
   * <p>По каждой встрече, где личность связана с участником: он, если занимает место, выходит, как
   * по кнопке «Выйти» ({@link #depart}) — остальные видят и слышат это как любой другой выход;
   * картинка участника снята, у гостя — и имя пригласившего (так служба отзывает гостевой пропуск,
   * шаг 4б); хэша личности в записи встречи больше нет — ни у участника ({@link
   * RoomState#profiles}, вместе с прежними сеансами той же личности), ни в «кто создал». В конце
   * строки личности удалены: для ядра она снова незнакомая — войдёт новым участником и только с
   * ручательством службы, создателем своей прежней встречи не станет.
   *
   * <p>Пропуски комнаты всех этих сеансов гаснут (шаг 4б, Р11): у каждого новый случайный секрет, и
   * прежний пропуск — {@code 403}, как чужой, в любой встрече и всегда: ни читать, ни вернуться — и
   * тогда, когда место со встречи сняли и вышедший по пропуску снова видит её и возвращается
   * ({@link #reader}, {@link #placeGate}), и у создателя, вошедшего из Telegram после «Это я»
   * ({@link #keepsOwnDoor}). Организатором такой создатель возвращается только из избранного.
   *
   * <p>Облика Telegram забытая личность не оставляет (шаг 6): пометка {@code via: "telegram"} и
   * картинка сняты у её сеансов и по всей цепочке сеансов, которые они сменили и которые сменили их
   * ({@link #bareChain}), — в записях, сделанных до шага 6, облик лежит и на сменённых строках.
   *
   * <p>Правило одно для встречи беседы и для обычной встречи, сохранённой в аккаунт (шаг 6, решение
   * 16): участник, связанный звездой со своего устройства, тоже выходит, и его пропуск гаснет. С
   * него снят и хэш профиля устройства; запись избранного устройства цела — по ней человек
   * возвращается тем же участником, без пометки, и профиль возврат ставит заново.
   *
   * <p>Что остаётся: строка участника — ушедшим, с именем, как у любого вышедшего; его сообщения
   * живут срок содержимого; расписки входов этой личностью доживают свой срок (срок сообщений).
   *
   * <p>Общий замок — первым, как у входа: вход берёт его, затем встречу, затем чужие встречи
   * ({@link #leaveFor}); без него забывание встало бы с входом крест-накрест. Под ним же новая
   * строка этой личности появиться не может — её пишут только двери под общим замком (вход и «Это
   * я»). Встречу, которую уборка удалила между списком и замком, забывание пропускает: забывать в
   * ней нечего, а отказ {@code 404} служба повторяла бы без конца. Повтор и незнакомая личность
   * ничего не делают: встречи не переписываются, события не идут. Завершённой встрече объявлять
   * нечего и некому — в записи только убирается лишнее, срок её уборки не сдвигается.
   */
  @Transactional
  public void forgetIdentity(String identityHash) {
    rooms.lockGlobal();
    for (var link : meetingsOf(identityHash)) {
      RoomState room;
      try {
        room = lock(link.roomId());
      } catch (Problem gone) {
        if (gone.status() != 404) throw gone;
        continue;
      }
      boolean announce = false;
      boolean dirty = false;
      // Участник строки и прежние сеансы той же личности: их строки несут её хэш.
      var sessions = new HashSet<String>();
      for (var member : room.members.values()) {
        if (!member.id.equals(link.memberId())
            && !identityHash.equals(room.profiles.get(member.id))) continue;
        sessions.add(member.id);
        if (member.human() && member.occupiesSeat()) {
          depart(member);
          announce = true;
        }
        // Пропуск сеанса — секрет, которого не знает никто: прежний больше ни с чем не сходится.
        member.secretHash = Secrets.hash(unknownSecret());
        member.avatar = null;
        // Пометка «Telegram» — тоже (шаг 6): вернувшись из избранного устройства, человек не
        // унаследует её от погашенной строки. Пометка гостя остаётся: это строка ушедшего гостя.
        if ("telegram".equals(member.via)) member.via = null;
        dirty = true;
        // Забытый гость: пропуск отозван или кончился — кто его приглашал, помнить незачем.
        member.invitedBy = null;
      }
      // И по всей цепочке «сеанс заменён» этих сеансов: облик, записанный до шага 6.
      var chained = bareChain(room, sessions, null);
      announce |= chained.announce();
      dirty |= chained.changed();
      if (room.profiles.remove(link.memberId()) != null) dirty = true;
      if (room.profiles.values().removeIf(identityHash::equals)) dirty = true;
      // Итог завершённой встречи читают сидевшие при закрытии (`reader`) — забытый больше не из
      // них. Сидел он один — список уходит из записи целиком, пустым не остаётся.
      if (room.closedWith != null && room.closedWith.stream().anyMatch(sessions::contains)) {
        var rest = room.closedWith.stream().filter(id -> !sessions.contains(id)).toList();
        room.closedWith = rest.isEmpty() ? null : rest;
        dirty = true;
      }
      if (identityHash.equals(room.createdBy)) {
        room.createdBy = null;
        dirty = true;
      }
      if (announce) emit(room, "room.changed", EventPayload.changed());
      if (announce || dirty) rooms.save(room, now());
      // Сокеты встречи узнают о выходе сразу после фиксации, а не на следующем проходе.
      if (announce) events.publishEvent(new RoomChanged(room.id));
    }
    rooms
        .jdbc()
        .sql("DELETE FROM room_identities WHERE identity_hash=?")
        .param(identityHash)
        .update();
  }

  /**
   * Все строки участников, связанные с {@code sessions} цепочкой «сеанс заменён» ({@link
   * RoomState.Member#replacedBy}) в любую сторону: те, кого они сменили, и те, кто сменил их. Это
   * строки одного человека — каждая замена в цепочке была его возвратом ({@link #returnMember}).
   */
  private static Set<String> chain(RoomState room, Set<String> sessions) {
    var chain = new HashSet<>(sessions);
    boolean grew = true;
    while (grew) {
      grew = false;
      for (var member : room.members.values()) {
        if (member.replacedBy == null) continue;
        boolean mine = chain.contains(member.id);
        if (mine == chain.contains(member.replacedBy)) continue;
        chain.add(mine ? member.replacedBy : member.id);
        grew = true;
      }
    }
    return chain;
  }

  /**
   * Снять облик с остальных строк цепочки «сеанс заменён» сеансов личности ({@link #chain}) — когда
   * личность уходит из встречи: забыта ({@link #forgetIdentity}) или снята с участника ({@link
   * #dropIdentity}). Сами сеансы личности — действующий и несущие её хэш — чистит вызывающий; здесь
   * то, чего он не видит.
   *
   * <p>Возврат по пропуску и из избранного переносит пометку и картинку на новый сеанс, а до шага 6
   * оставлял их и на сменённом. Такие записи встреч уже лежат в базе: сменённая строка со своим
   * профилем устройства хэша личности не несёт и участником строки не является, а путь фото
   * человека в ней есть. Сменённая строка остаётся без облика вовсе — как с шага 6 её оставляет сам
   * возврат ({@link #returnMember}). Действующая строка цепочки, которая сеансом личности не
   * считается, теряет только то, что дала служба; сидит — остальные узнают об этом. {@code keep} —
   * участник, к которому связь переходит: его не трогают.
   */
  private static Unlinked bareChain(RoomState room, Set<String> sessions, RoomState.Member keep) {
    boolean announce = false;
    boolean changed = false;
    var chain = chain(room, sessions);
    for (var member : room.members.values()) {
      if (member == keep || !chain.contains(member.id)) continue;
      boolean replaced = member.replacedBy != null;
      if (!replaced && sessions.contains(member.id)) continue;
      boolean stripped = false;
      if (member.avatar != null && (replaced || Look.fromService(member.avatar))) {
        member.avatar = null;
        stripped = true;
      }
      if (replaced ? member.via != null : "telegram".equals(member.via)) {
        member.via = null;
        stripped = true;
      }
      if (!stripped) continue;
      changed = true;
      if (member.occupiesSeat()) announce = true;
    }
    return new Unlinked(announce, changed);
  }

  /**
   * Человек ушёл сам: место свободно, показ и срок восстановления сняты, старые вызовы отсечены.
   */
  static void depart(RoomState.Member member) {
    member.status = LEFT;
    member.generation++;
    member.screen = false;
    member.recoveryDeadline = null;
  }

  /** 32 случайных байта, которых нет ни у кого: из них — секрет погашенного пропуска. */
  private String unknownSecret() {
    var bytes = new byte[32];
    codeRandom.nextBytes(bytes);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  /**
   * Ответ входа. Умение клиента {@code entrant} здесь сверяется ещё раз — растяжкой: новая дверь,
   * забывшая {@link #requireAble}, падает на первом же входе в шифрованную встречу, а не пускает в
   * неё клиента, который шифровать не умеет. Это ошибка программы, а не отказ человеку; служебный
   * участник умений не называет.
   */
  private Admission admission(
      RoomState room, RoomState.Member member, UUID commandId, String inviteUrl, Entrant entrant) {
    if (member.human() && !able(room, entrant))
      throw new IllegalStateException("дверь не спросила умение клиента");
    // Admission receipts must not duplicate older chat text beyond its own TTL.
    // The authenticated event channel sends the current message history immediately.
    var initial = snapshotFor(new RoomFrame(room, List::of, () -> tally(room)), member);
    return new Admission(
        room.id,
        member.id,
        member.id + "." + secrets.derive("session:" + room.id + ":" + member.id + ":" + commandId),
        inviteUrl,
        config.recoverySeconds(),
        initial);
  }

  private String invite(RoomState room) {
    return inviteUrl(room, newInvite(room));
  }

  /** Новое приглашение комнаты; возвращает его номер — по нему выводится ссылка. */
  private String newInvite(RoomState room) {
    if (room.invites.size() >= 100)
      room.invites.values().removeIf(i -> i.revoked() || i.expiresAt() <= now());
    if (room.invites.size() >= 100)
      throw new Problem(429, "INVITE_LIMIT", "Слишком много приглашений");
    var id = UUID.randomUUID().toString();
    var token = secrets.derive("invite:" + room.id + ":" + id);
    room.invites.put(
        id,
        new RoomState.Invite(
            id,
            Secrets.hash(token),
            now(),
            now() + config.retention().messages().toMillis(),
            false));
    return id;
  }

  private String inviteUrl(RoomState room, String inviteId) {
    return config.publicUrl()
        + "/join/"
        + room.id
        + "#invite="
        + secrets.derive("invite:" + room.id + ":" + inviteId);
  }

  public RoomState.Member authenticate(RoomState room, String credential) {
    return authenticate(room, credential, false);
  }

  private RoomState.Member authenticate(RoomState room, String credential, boolean allowReplaced) {
    if (credential == null) throw Problem.forbidden();
    var parts = credential.replaceFirst("^Bearer ", "").split("\\.", 2);
    var member = parts.length == 2 ? room.members.get(parts[0]) : null;
    if (member == null
        || !Secrets.equal(member.secretHash, Secrets.hash(parts[1]))
        || (!allowReplaced && member.replacedBy != null)
        || member.status == REMOVED) throw Problem.forbidden();
    if (room.closedAt != null
        && now() >= room.closedAt + config.retention().closedHistory().toMillis())
      throw new Problem(410, "HISTORY_EXPIRED", "История встречи удалена");
    return member;
  }

  /**
   * Свой вход создателя — исключение из закрытия местом (spec §4): создатель обычной встречи Cord,
   * которую привязали к месту, возвращается в неё и читает её по своему пропуску, как до привязки.
   * У встречи, созданной личностью Telegram ({@link RoomRepository#placeFounded}), исключения нет:
   * допуск её создателя — членство в беседе, и проверяет его служба (SEC-002).
   */
  boolean keepsOwnDoor(RoomState room, RoomState.Member member) {
    return member.owner && !rooms.placeFounded(room.id);
  }

  /**
   * Пропуск для дверей чтения — снимок, лента, сокет событий, «недавние», игры, вложения.
   *
   * <p>У обычной встречи это {@link #authenticate}: пропуск вышедшего и есть тот, с которым
   * возвращаются, и дверь ему отвечает — но видом из-за двери, без жизни встречи ({@link #inside}).
   * Встречу беседы ({@link RoomState#placeLocked}) читает только тот, кто в ней сидит (SEC-001):
   * пропуск остаётся у клиента и после выхода, а из беседы человека могли исключить — вернуться ему
   * не даст служба, и читать он тоже не должен. Кроме сидящих читают: те, кто сидел в момент
   * закрытия, — закрытую встречу, пока её не открыли заново ({@link RoomState#closedWith}): им
   * нужен итог «Встреча завершена»; и создатель со своим входом ({@link #keepsOwnDoor}). Остальным
   * — отказ закрытия местом ({@link #placeGate}), той же фразой, что у дверей входа.
   *
   * <p>Правило — про людей ({@link RoomState.Member#human}). Служебный участник — бот музыки —
   * читает как прежде: его пропуск лежит у внутренней службы, а не у человека, которого могли
   * исключить из беседы, и по снимку служба поднимает бота, чьё место истекло, пока она стояла.
   */
  public RoomState.Member reader(RoomState room, String credential) {
    return reader(room, credential, false);
  }

  private RoomState.Member reader(RoomState room, String credential, boolean allowReplaced) {
    var member = authenticate(room, credential, allowReplaced);
    if (Boolean.TRUE.equals(room.placeLocked)
        && member.human()
        && !member.occupiesSeat()
        && !(room.closedAt != null
            && room.closedWith != null
            && room.closedWith.contains(member.id))
        && !keepsOwnDoor(room, member)) placeGate(room);
    return member;
  }

  /**
   * Участник ещё во встрече: ему можно на связь, и срок входа или восстановления не вышел.
   *
   * <p>Срок — как он действует сейчас ({@link Heartbeat#deadline}), а не как записан (05.12.2026):
   * вышедший, пока ядро стояло, — не отказ. Клиент после простоя первым делом приходит за токеном и
   * на сигналинг и получал «вход закончился» на здоровой связи. Остальные причины отказа — как
   * были.
   */
  public void requireActive(RoomState room, RoomState.Member member) {
    requireOpen(room);
    long now = now();
    if (!member.mediaAllowed()
        || (member.recoveryDeadline != null
            && now >= heartbeat.deadline(member.recoveryDeadline, now))) throw sessionEnded();
  }

  private static Problem sessionEnded() {
    return new Problem(410, "SESSION_ENDED", "Вход во встречу закончился. Войдите снова");
  }

  /**
   * Кодеки, которые знает {@code media.decode}, — в порядке лестницы издателя ({@code
   * codec-policy.ts}).
   */
  static final List<String> DECODE_CODECS = List.of("av1", "h265", "vp9", "h264", "vp8");

  /**
   * Набор кодеков из {@code option} команды {@code media.decode}: слова через дефис, только из
   * {@link #DECODE_CODECS}, без повторов, по порядку лестницы. Пусто или незнакомое слово —
   * некорректная команда: в снимок кладётся только то, что издатель поймёт.
   */
  static List<String> decodes(String option) {
    if (option == null || option.isBlank())
      throw new Problem(
          400, "INVALID_COMMAND", "Это действие сейчас недоступно. Обновите страницу");
    var named = List.of(option.split("-"));
    if (!DECODE_CODECS.containsAll(named))
      throw new Problem(
          400, "INVALID_COMMAND", "Это действие сейчас недоступно. Обновите страницу");
    return DECODE_CODECS.stream().filter(named::contains).toList();
  }

  public void requireOpen(RoomState room) {
    if (room.closedAt != null) throw new Problem(410, "ROOM_CLOSED", "Встреча завершена");
  }

  public long expiry(long createdAt, RoomState room) {
    return Math.min(
        createdAt + config.retention().messages().toMillis(),
        room.closedAt == null
            ? Long.MAX_VALUE
            : room.closedAt + config.retention().closedHistory().toMillis());
  }

  public Snapshot snapshot(RoomState room) {
    return snapshot(frame(room), null);
  }

  /**
   * Снимок комнаты глазами конкретного участника.
   *
   * <p>Участник здесь нужен для двух вещей: карт и прав. Всё остальное в комнате — общее, и
   * показывать его по-разному незачем; карты же принадлежат тому, кому их раздали, а права — тому,
   * у кого они есть ({@code you}). Снимок «для всех» не содержит ни того, ни другого ({@code viewer
   * == null} — это взгляд постороннего).
   */
  private Snapshot snapshot(RoomFrame frame, RoomState.Member viewer) {
    var room = frame.room;
    return new Snapshot(
        room.id,
        room.title,
        room.code,
        room.createdAt,
        room.closedAt,
        room.sequence,
        room.approvalRequired,
        room.integrationsAllowed,
        frame.participants(),
        frame.messages(),
        now(),
        watch(room),
        room.poker == null ? null : room.poker.view(viewer == null ? null : viewer.id, now()),
        room.durak == null ? null : room.durak.view(viewer == null ? null : viewer.id, now()),
        lastGameAt(room),
        lastDurakAt(room),
        room.chess == null ? null : room.chess.view(viewer == null ? null : viewer.id, now()),
        room.gartic == null ? null : room.gartic.view(viewer == null ? null : viewer.id, now()),
        viewer == null
            ? null
            : new RoomYou(Permissions.granted(room, viewer), presenceBy(room, viewer)),
        room.startedAt,
        room.endsAt,
        room.cinemaTraffic,
        boardView(room),
        room.closedFor,
        nodes.resolve(room.mediaNode).id(),
        room.mediaMoves == null ? 0 : room.mediaMoves,
        Boolean.TRUE.equals(room.placeLocked) ? Boolean.TRUE : null,
        room.encrypted() ? room.mode() : null,
        frame.chat());
  }

  /** Комната, которую читающий держит один, — под своим замком или в своей транзакции. */
  private RoomFrame frame(RoomState room) {
    return new RoomFrame(
        room, () -> room.sealedChat() ? List.of() : messages(room), () -> tally(room));
  }

  /** Чтения комнат, которые сейчас идут: одновременно спросившим хватает одного на всех. */
  private final SharedReads<String, RoomFrame> frames = new SharedReads<>();

  /**
   * Комната для чтения — общая с теми, кто спросил её одновременно ({@link SharedReads}): в ней
   * всё, что зафиксировано до этого вызова. Внутри транзакции — своя: чужое чтение её правок не
   * видит.
   */
  private RoomFrame frame(String roomId) {
    if (org.springframework.transaction.support.TransactionSynchronizationManager
        .isActualTransactionActive()) return frame(read(roomId));
    return frames.get(roomId, () -> frame(read(roomId)));
  }

  /** Строки переписки, срок которых не вышел; место и время подставляет {@link #kept}. */
  private static final String KEPT =
      " FROM messages WHERE room_id=:room AND created_at>:since"
          + " AND (expires_at IS NULL OR expires_at>:now)";

  /**
   * Запрос к {@link #KEPT} этой комнаты. Срока завершённой встречи здесь нет: после него она не
   * отвечает никому ({@link #authenticate}).
   */
  private org.springframework.jdbc.core.simple.JdbcClient.StatementSpec kept(
      RoomState room, String sql) {
    long now = now();
    return rooms
        .jdbc()
        .sql(sql)
        .param("room", room.id)
        .param("since", now - config.retention().messages().toMillis())
        .param("now", now);
  }

  /** Сообщение из строки {@code messages}. */
  private RoomState.Message message(java.sql.ResultSet row, RoomState room)
      throws java.sql.SQLException {
    long createdAt = row.getLong("created_at");
    var expiresAt = (Number) row.getObject("expires_at");
    return new RoomState.Message(
        row.getString("id"),
        row.getString("participant_id"),
        row.getString("display_name"),
        row.getString("content"),
        createdAt,
        Math.min(
            expiry(createdAt, room), expiresAt == null ? Long.MAX_VALUE : expiresAt.longValue()));
  }

  /** Переписка комнаты, срок которой не вышел. */
  private List<RoomState.Message> messages(RoomState room) {
    return kept(room, "SELECT *" + KEPT + " ORDER BY created_at, id")
        .query((row, _) -> message(row, room))
        .list();
  }

  /** Счёт той же переписки — вместо неё самой (Р-202). */
  private RoomChat tally(RoomState room) {
    return kept(
            room,
            "SELECT id, COUNT(*) OVER () AS kept"
                + KEPT
                + " ORDER BY created_at DESC, id DESC LIMIT 1")
        .query((row, _) -> new RoomChat(row.getLong("kept"), row.getString("id")))
        .optional()
        .orElseGet(() -> new RoomChat(0, null));
  }

  /** Сколько сообщений на странице переписки самое большее. */
  public static final int PAGE_MESSAGES = 50;

  /** И сколько байт их содержимого: конверт длинный, и пятьдесят таких тянулись бы долго. */
  public static final int PAGE_BYTES = 128 * 1024;

  /** Страниц одному участнику в минуту: хватает пролистать всю историю без остановки. */
  private static final int PAGES_PER_MINUTE = 120;

  /**
   * Страница переписки: до {@code limit} сообщений старше {@code before} ({@link HistoryPosition}),
   * от новых к старым, — или самые новые. Читает её тот же, кто видит переписку в снимке, и тот же
   * отказ получает остальной ({@link #reader}, {@link #inside}): из-за двери страница пуста, как
   * пуст {@code messages} снимка.
   *
   * <p>Объём считает база, и лишних сообщений ядро не читает. Первое сообщение страницы не
   * проверяют ничем: будь оно и длиннее предела, без него дальше не пролистать.
   */
  public MessagePage messages(String roomId, String credential, String before, int limit) {
    var from = before == null ? null : HistoryPosition.parse(before);
    var room = frame(roomId).room;
    var member = reader(room, credential);
    limits.member("messages:" + member.id, PAGES_PER_MINUTE);
    if (!inside(room, member)) return new MessagePage(List.of(), null);
    var ahead =
        kept(
                room,
                "SELECT * FROM (SELECT page.*, COUNT(*) OVER () AS found,"
                    + " ROW_NUMBER() OVER (ORDER BY created_at DESC, id DESC) AS place,"
                    + " SUM(OCTET_LENGTH(content)) OVER (ORDER BY created_at DESC, id DESC"
                    + " ROWS UNBOUNDED PRECEDING) AS bytes FROM (SELECT *"
                    + KEPT
                    + (from == null ? "" : " AND (created_at, id) < (:at, :id)")
                    + " ORDER BY created_at DESC, id DESC LIMIT :rows) AS page) AS sized"
                    + " WHERE place=1 OR place<=:limit AND bytes<=:bytes"
                    + " ORDER BY created_at DESC, id DESC")
            .param("rows", limit + 1)
            .param("limit", limit)
            .param("bytes", PAGE_BYTES);
    if (from != null) ahead = ahead.param("at", from.at()).param("id", from.id());
    // Одна строка сверх страницы — чтобы знать, есть ли что-то старше, не спрашивая ещё раз.
    var found = new long[1];
    var page =
        ahead
            .query(
                (row, _) -> {
                  found[0] = row.getLong("found");
                  return message(row, room);
                })
            .list();
    return new MessagePage(
        page, found[0] > page.size() ? HistoryPosition.of(page.getLast()).cursor() : null);
  }

  /**
   * До какого момента человеку ответить на «Вы ещё здесь?», или null, если его не спрашивали (A2).
   * Срок — от последнего присутствия: {@code presence-check} молчания и {@code presence-answer} на
   * ответ.
   */
  private Long presenceBy(RoomState room, RoomState.Member viewer) {
    if (!room.presenceAsked.contains(viewer.id)) return null;
    var meeting = config.meeting();
    return room.presence.getOrDefault(viewer.id, viewer.joinedAt)
        + meeting.presenceCheck().toMillis()
        + meeting.presenceAnswer().toMillis();
  }

  /**
   * Когда в этой беседе последний раз доиграли.
   *
   * <p>ОДНО ЧИСЛО ВМЕСТО ИСТОРИИ. Сами итоги в снимок не ложатся — это килобайты таблиц на каждое
   * чужое повышение, — но знать, что история изменилась, браузеру необходимо: иначе он спрашивает
   * её в тот самый миг, когда игра кончилась, получает пустой список и больше не возвращается. Эта
   * метка меняется ровно в момент записи, чем бы игра ни кончилась, и по ней список перечитывается
   * сам.
   */
  private static long lastGameAt(RoomState room) {
    if (room.pokerGames == null || room.pokerGames.isEmpty()) return 0;
    return room.pokerGames.get(room.pokerGames.size() - 1).finishedAt();
  }

  /** То же самое для дурака: когда в этой беседе последний раз доиграли партию. */
  private static long lastDurakAt(RoomState room) {
    if (room.durakGames == null || room.durakGames.isEmpty()) return 0;
    return room.durakGames.get(room.durakGames.size() - 1).finishedAt();
  }

  private static Contracts.Watch watch(RoomState room) {
    var watch = room.watch;
    return watch == null
        ? null
        : new Contracts.Watch(
            watch.provider,
            watch.kind,
            watch.contentId,
            watch.title,
            watch.openedBy,
            watch.paused,
            watch.positionMs,
            watch.anchorAt,
            watch.revision);
  }

  /**
   * Что с недавними встречами человека (R148). Комнату, которой нет, или историю, которая уже
   * удалена, ядро называет {@code gone}; на чужой или отозванный пропуск не отвечает ничего — так
   * пачка пропусков не становится способом узнать о чужих встречах. Ушедший участник годится: его
   * пропуск и есть тот, с которым возвращаются ({@code rejoin}), — но не у встречи беседы: о ней
   * ушедшему не отвечают ничего, как на чужой пропуск ({@link #reader}).
   */
  public List<Contracts.Presence> presence(List<Contracts.PresenceRoom> query) {
    var answers = new ArrayList<Contracts.Presence>();
    for (var item : query) {
      var id = item.roomId().toString();
      try {
        var room = read(id);
        reader(room, item.credential(), true);
        var people =
            (int) room.members.values().stream().filter(m -> m.human() && onAir(m)).count();
        var state = room.closedAt != null ? "closed" : people > 0 ? "live" : "open";
        answers.add(new Contracts.Presence(id, state, people, room.title, room.code));
      } catch (Problem refused) {
        if (refused.status() == 404 || refused.status() == 410)
          answers.add(new Contracts.Presence(id, "gone", 0, null, null));
      }
    }
    return answers;
  }

  /** На связи: во встрече и слышен — или связь восстанавливается. Таких считают «люди на связи». */
  private static boolean onAir(RoomState.Member member) {
    return member.status == CONNECTED || member.status == RECOVERING;
  }

  /**
   * Служба Telegram: кто сидит во встречах мест — снимок для хаба Mini App (шаг 5).
   *
   * <p>По каждой названной встрече — состояние, как у {@link #presence}, число людей на связи и
   * хэши личностей: сидящих ({@code seated}) и вошедших, но ещё не подключившихся ({@code
   * joining}). Хэши берутся из строк «встреча + личность», а не из {@link RoomState#profiles}: хэш
   * профиля устройства службе не уходит, такой человек входит в число без лица. Ответ — в порядке
   * запроса; встречи, которой нет, — {@code gone}, у неё и у завершённой списки пусты.
   *
   * <p>Без замков и без пропуска: дверь открыта только ключу службы, и о каких встречах спрашивать,
   * знает она. Встреча и её строки читаются двумя запросами, не одним снимком: человек, который в
   * этот миг входит заново, может не попасть ни в один список — до следующего запроса службы.
   *
   * <p>Снимок, а не события: учёт по событиям «вошёл / вышел» расходится после перезапуска любой из
   * сторон. Цена — на каждый запрос ядро читает и разбирает запись каждой названной встречи (служба
   * держит ответ 5 с и шлёт не больше ста встреч за раз).
   */
  public List<Contracts.PlacePresence> identityPresence(List<String> roomIds) {
    var answers = new ArrayList<Contracts.PlacePresence>();
    for (var id : roomIds) {
      RoomState room;
      try {
        room = read(id);
      } catch (Problem refused) {
        if (refused.status() != 404) throw refused;
        answers.add(new Contracts.PlacePresence(id, "gone", 0, List.of(), List.of()));
        continue;
      }
      if (room.closedAt != null) {
        answers.add(new Contracts.PlacePresence(id, "closed", 0, List.of(), List.of()));
        continue;
      }
      var people = (int) room.members.values().stream().filter(m -> m.human() && onAir(m)).count();
      var seated = new ArrayList<String>();
      var joining = new ArrayList<String>();
      for (var link : identitiesIn(id)) {
        var member = room.members.get(link.memberId());
        if (member == null || !member.human()) continue;
        if (onAir(member)) seated.add(link.identityHash());
        else if (member.status == JOINING) joining.add(link.identityHash());
      }
      answers.add(
          new Contracts.PlacePresence(id, people > 0 ? "live" : "open", people, seated, joining));
    }
    return answers;
  }

  /**
   * Служба Telegram: что с встречами полки аккаунта (шаг 6) — по строке на каждую названную
   * встречу, в порядке запроса. Встречи, которой нет, и встречи, где личность не связана с
   * участником из записи встречи, — {@code gone}, без названия и кода: о встречах, в которых
   * человека нет, полка не рассказывает, и номера встреч наугад ничего не дают. Остальные — как у
   * {@link #identityPresence}: состояние и люди на связи, а ещё создатель ли связанный участник и
   * закрыта ли встреча местом ({@link ShelfRoom}).
   *
   * <p>Без замков и без пропуска: дверь открыта только ключу службы, а право — строка «встреча +
   * личность». Строки личности читаются одним запросом, запись встречи — только у связанных: чужие
   * и выдуманные номера разбора записей не стоят. Ничего не пишет: строку, по которой ядро ответило
   * {@code gone}, служба стирает у себя сама.
   */
  public List<ShelfRoom> shelf(String identityHash, List<String> roomIds) {
    var linked = new HashMap<String, String>();
    for (var link : meetingsOf(identityHash)) linked.put(link.roomId(), link.memberId());
    var answers = new ArrayList<ShelfRoom>();
    for (var id : roomIds) {
      var memberId = linked.get(id);
      RoomState room = null;
      if (memberId != null) {
        try {
          room = read(id);
        } catch (Problem refused) {
          if (refused.status() != 404) throw refused;
        }
      }
      var member = room == null ? null : room.members.get(memberId);
      answers.add(
          member == null
              ? new ShelfRoom(id, "gone", null, null, 0, false, false, false)
              : shelfRoom(room, member, false));
    }
    return answers;
  }

  public Snapshot snapshot(String roomId, String credential) {
    var frame = frame(roomId);
    return snapshotFor(frame, reader(frame.room, credential));
  }

  /**
   * Приняла ли встреча этого участника: создатель, допущенный или вошедший без допуска. Это право
   * на встречу — сохранить её в избранное, связать с личностью, — а не на её содержимое: читает его
   * тот, кто ещё и внутри ({@link #inside}).
   */
  public boolean historyAllowed(RoomState room, RoomState.Member member) {
    return member.owner
        || member.approved
        || (!member.codeRequest && !room.approvalRequired && member.status != WAITING);
  }

  /**
   * Видит ли участник жизнь встречи — переписку, людей, игры, кино, доску, вложения, превью
   * (Р-171).
   *
   * <p>Видит тот, кто сейчас в ней: входит, на связи или восстанавливает связь. Раньше хватало
   * допуска ({@link #historyAllowed}), и вышедший читал встречу дальше, хотя в списке людей его уже
   * не было. Теперь вышедший и тот, чьё восстановление истекло, видят её, как ожидающий у двери;
   * кто хочет читать — возвращается, и остальные это видят. Завершённую встречу читают те, кто был
   * в ней при завершении ({@link RoomState.Member#atClose}): закрытие само выводит всех.
   *
   * <p>Правило — про людей: бот музыки читает как прежде ({@link #reader}).
   */
  public boolean inside(RoomState room, RoomState.Member member) {
    if (!historyAllowed(room, member)) return false;
    if (!member.human()) return true;
    if (room.closedAt != null) return Boolean.TRUE.equals(member.atClose);
    return member.mediaAllowed();
  }

  /**
   * Видит ли жизнь встречи строка с этим номером — для того, что рассылается мимо ленты и снимка.
   * Сменённый и исключённый — не внутри: их пропуск встречу уже не читает ({@link #reader}).
   */
  private boolean insideNow(RoomState room, String participantId) {
    var member = room.members.get(participantId);
    return member != null
        && member.replacedBy == null
        && member.status != REMOVED
        && inside(room, member);
  }

  private Snapshot snapshotFor(RoomState room, RoomState.Member member) {
    return snapshotFor(frame(room), member);
  }

  private Snapshot snapshotFor(RoomFrame frame, RoomState.Member member) {
    var current = snapshot(frame, member);
    if (inside(frame.room, member)) return current;
    return new Snapshot(
        current.id(),
        current.title(),
        current.code(),
        current.createdAt(),
        current.closedAt(),
        current.sequence(),
        current.approvalRequired(),
        current.integrationsAllowed(),
        current.participants().stream().filter(p -> p.id().equals(member.id)).toList(),
        List.of(),
        current.serverTime(),
        // Ожидающий в дверях ещё не во встрече, а вышедший — уже: что комната смотрит и во что
        // играет — такая же её жизнь, как переписка, и видит её тот, кто внутри. Прошлые игры — тем
        // более: история беседы начинается после того, как в неё пустили.
        null,
        null,
        null,
        0,
        0,
        null,
        null,
        // Права — свои, как и у допущенного: у ожидающего их список пуст, и браузеру незачем
        // угадывать это по статусу.
        current.you(),
        // Сколько встреча идёт — не её жизнь, а её часы: их видно и из-за двери.
        current.startedAt(),
        current.endsAt(),
        current.cinemaTraffic(),
        // Доска — тоже жизнь встречи: из-за двери её не видно.
        null,
        // А почему встреча кончилась — видно: и у двери человек ждёт напрасно.
        current.endReason(),
        current.mediaNode(),
        current.mediaMoves(),
        // Чьё название — видно и из-за двери: оно само там видно.
        current.titleLocked(),
        // Режим встречи — тоже: по нему клиент и решает, может ли он в неё войти.
        current.e2ee(),
        // Сколько сказано — жизнь встречи, как и сама переписка: из-за двери не видно.
        null);
  }

  /** Причины остановки камеры, которые издатель может назвать командой {@code camera.hold}. */
  static final java.util.Set<String> CAMERA_HOLDS = java.util.Set.of("link", "device");

  @Transactional
  public Ack command(String roomId, String credential, Command command) {
    return command(roomId, credential, command, null);
  }

  /**
   * Команда участника; {@code address} — ключ пределов того, кто её прислал ({@code
   * ClientAddress}), или null у служб и тестов: по нему чат считается и на адрес (A6).
   */
  @Transactional
  public Ack command(String roomId, String credential, Command command, String address) {
    var post = command.type().equals("e2ee.post") ? posted(roomId, credential, command) : null;
    var room = lockFor(roomId, credential);
    var member = authenticate(room, credential);
    requireItsFields(room, command);
    if (command.type().equals("media.stall")) {
      // Подсказка ядру, а не состояние (R200 §5.3, Р-105): входящее молчание при живом по мнению
      // SDK соединении. Участник остаётся CONNECTED, снимок не меняется, события не идут, квитанция
      // не хранится — отметку получает только NodeHealth через LossReports, и живёт она недолго
      // (LossReports.STALL_MS), если за ней не придёт media.lost.
      requireActive(room, member);
      if (member.generation == command.generation() && member.status == CONNECTED)
        losses.stall(nodes.resolve(room.mediaNode).id(), member.id, now());
      return new Ack(command.commandId(), true, room.sequence, null);
    }
    if (post != null && !post.stored()) return relay(room, member, post, command);
    return receipt(
        "command:" + roomId + ":" + member.id,
        command.commandId(),
        command,
        Ack.class,
        () -> {
          String value = null;
          switch (command.type()) {
            case "leave" -> {
              // Уже вышел — повтор ничего не меняет: страница говорит «вышел» и по кнопке, и на
              // обрыв SFU. Раньше каждый повтор поднимал поколение и рассылал `room.changed` всем.
              if (member.status == LEFT)
                return new Ack(command.commandId(), true, room.sequence, null);
              depart(member);
              // Бот музыки уходит по слову службы: музыку выключил человек — запуск «убран».
              if ("music".equals(member.service) && !room.integrations().contains("music"))
                endRun(room, "music", "closed");
            }
            // Картинку ставит и ожидающий у двери — ведущий видит, кто стучится; вышедший — нет: на
            // плитке его больше нет, а остальным ушла бы перемена, которой не видно.
            case "profile.avatar" -> {
              requireOpen(room);
              if (!member.occupiesSeat()) throw sessionEnded();
              var picture = avatar(command.text());
              // Та же картинка — не изменение встречи: её шлёт каждая открывшаяся страница.
              if (Objects.equals(member.avatar, picture))
                return new Ack(command.commandId(), true, room.sequence, null);
              member.avatar = picture;
            }
            // «Звук встречи» (R156): человек выключил или включил у себя звук встречи. Ни прав,
            // ни правил — это его собственное состояние; остальные видят наушники на плитке.
            // Говорит его тот, кто занимает место, — и ожидающий у двери: кнопка есть и у него, а
            // отказ закрывал бы его сокет на каждое нажатие.
            case "self.deafen" -> {
              requireOpen(room);
              if (!member.occupiesSeat()) throw sessionEnded();
              var deafened = "true".equals(command.text()) ? Boolean.TRUE : null;
              if (Objects.equals(member.deafened, deafened))
                return new Ack(command.commandId(), true, room.sequence, null);
              member.deafened = deafened;
            }
            // Причина остановки своей камеры (К4): кодировщику не дали полосы (`link`) или камера
            // переподключается (`device`); любой другой текст пометку снимает. Собственное
            // состояние, как «звук встречи»: ни прав, ни правил. Поколение ставит ядро — пометка
            // не переживает переподключения (`Member.heldCamera`).
            //
            // Говорит её страница, а не человек, и отказ она повторяет с паузой, пока камера стоит.
            // Кончился вход или встреча — показывать причину некому: ответ «принято», а в записи и
            // у остальных не меняется ничего, и повторять странице нечего.
            case "camera.hold" -> {
              if (room.closedAt != null || !member.mediaAllowed())
                return new Ack(command.commandId(), true, room.sequence, null);
              // Без текста — снятие: `Set.of(...).contains(null)` бросает NPE, а сокет его не
              // ловит.
              var hold =
                  command.text() != null && CAMERA_HOLDS.contains(command.text())
                      ? command.text()
                      : null;
              member.cameraHold = hold;
              member.cameraHoldGeneration = hold == null ? null : member.generation;
            }
            case "close" -> {
              Permissions.require(room, member, Action.ROOM_CLOSE);
              close(room, "host");
            }
            /*
             «Я здесь» (A2): человек ответил на «Вы ещё здесь?» или браузер сам сказал, что за ним
             кто-то есть — говорил, двигал мышь, жал клавиши, держал камеру. Срок присутствия
             начинается заново, плашка гаснет.
            */
            case "presence.confirm" -> {
              requireActive(room, member);
              room.presence.put(member.id, now());
              room.presenceAsked.remove(member.id);
            }
            case "invite.create" -> {
              Permissions.require(room, member, Action.INVITE_MANAGE);
              requireOpen(room);
              value = invite(room);
            }
            case "invite.revoke" -> {
              Permissions.require(room, member, Action.INVITE_MANAGE);
              requireOpen(room);
              room.invites.replaceAll(
                  (id, i) ->
                      new RoomState.Invite(
                          i.id(), i.secretHash(), i.createdAt(), i.expiresAt(), true));
            }
            case "participant.remove", "participant.approve" -> {
              Permissions.require(
                  room,
                  member,
                  command.type().equals("participant.remove")
                      ? Action.PARTICIPANT_REMOVE
                      : Action.PARTICIPANT_APPROVE);
              requireOpen(room);
              var target = room.members.get(command.targetId());
              if (target == null || target.owner) throw Problem.forbidden();
              if (command.type().equals("participant.remove")) {
                target.status = REMOVED;
                target.screen = false;
                target.generation++;
                target.recoveryDeadline = null;
                for (var observer : observers)
                  observer.acted(room, member, "participant.removed", target, now());
              } else if (target.status == WAITING) {
                admitWaiting(room, target);
              }
            }
            /*
             Что декодирует браузер участника (R152): набор кодеков словом в option —
             «av1-h265-vp9-h264-vp8». Издатели по нему выбирают основной кодек, поэтому смена
             набора — изменение комнаты; тот же набор повторно (после переподключения) — тишина.
            */
            case "media.decode" -> {
              requireActive(room, member);
              var decodes = decodes(command.option());
              // Тот же набор (после переподключения) — не изменение комнаты: ни события, ни записи.
              if (decodes.equals(member.decodes))
                return new Ack(command.commandId(), true, room.sequence, null);
              member.decodes = decodes;
            }
            case "screen.preview" -> {
              requireActive(room, member);
              requirePlain(room);
              // Кадр шлёт только тот, кто сейчас показывает; чаще раза в две секунды — молча
              // отбрасывается (клиент шлёт раз в пять, предел — страховка от залпа).
              if (!member.screen) throw Problem.conflict("SCREEN_ENDED", "Демонстрация завершена");
              if (command.image() == null || command.image().isBlank())
                throw new Problem(
                    400, "INVALID_COMMAND", "Это действие сейчас недоступно. Обновите страницу");
              var key = room.id + ":" + member.id;
              var last = previewAt.get(key);
              if (last == null || now() - last >= PREVIEW_INTERVAL_MS) {
                previewAt.put(key, now());
                events.publishEvent(new ScreenPreview(room.id, member.id, command.image()));
              }
              return new Ack(command.commandId(), true, room.sequence, null);
            }
            case "screen.started" -> {
              requireActive(room, member);
              if (!member.screen || !Objects.equals(member.screenId, command.targetId()))
                throw Problem.conflict("SCREEN_ENDED", "Демонстрация завершена");
              if (!member.screenStarted) {
                member.screenStarted = true;
                emit(room, "screen.started", EventPayload.screen(member.screenId, member.id));
              }
            }
            case "view.open", "view.playing" -> {
              requireActive(room, member);
              var presenter =
                  room.members.values().stream()
                      .filter(
                          m ->
                              m.mediaAllowed()
                                  && m.screen
                                  && m.screenStarted
                                  && m.screenId != null
                                  && m.screenId.equals(command.targetId()))
                      .findFirst()
                      .orElseThrow(
                          () -> Problem.conflict("SCREEN_ENDED", "Демонстрация завершена"));
              if (command.type().equals("view.open")) member.viewingScreenId = presenter.screenId;
              else {
                if (!Objects.equals(member.viewingScreenId, presenter.screenId))
                  throw Problem.conflict("VIEW_CLOSED", "Просмотр закрыт");
                if (!member.id.equals(presenter.id) && !presenter.firstViewer) {
                  presenter.firstViewer = true;
                  emit(
                      room,
                      "screen.first_viewer",
                      EventPayload.screen(presenter.screenId, presenter.id));
                }
              }
            }
            case "view.close" -> {
              requireActive(room, member);
              if (Objects.equals(member.viewingScreenId, command.targetId()))
                member.viewingScreenId = null;
            }
            /*
             Совместный просмотр. Ролик открывается на паузе в начале: пока комната его
             загружает, играть нечему, а «включить» — отдельное решение, которое принимает
             человек и слышат все сразу. Живой эфир открывается играющим: у него нет позиции,
             которую можно было бы поделить, и каждый смотрит собственный край трансляции.
            */
            case "watch.open" -> {
              requireActive(room, member);
              requireOpen(room);
              Permissions.require(room, member, Action.WATCH_OPEN);
              // Активная интеграция в комнате одна. Музыка и кинозал спорят за одно и то же —
              // за уши участников, — и «добавились обе» означает два звука разом, из которых
              // не выключить ни один.
              stageBusy(
                  room,
                  Occupant.NEW_GAME,
                  Occupant.OTHER_SERVICE,
                  Occupant.POKER_TABLE,
                  Occupant.DURAK_TABLE,
                  Occupant.BOARD);
              if (command.provider() == null
                  || command.kind() == null
                  || command.contentId() == null
                  || command.contentId().isBlank())
                throw new Problem(400, "WATCH_INVALID", "Нечего открывать");
              // Эфир есть не у всех площадок: ivi отдаёт только запись, и «channel» для него —
              // не эфир без начала, а нечего открывать. Отказ тот же, что у пустых полей:
              // площадке, куда нечего заходить, не важно, чего именно не хватило.
              if (command.kind().equals("channel")
                  && !WATCH_LIVE_PROVIDERS.contains(command.provider()))
                throw new Problem(400, "WATCH_INVALID", "Нечего открывать");
              // Открыли другое на месте идущего — прежний запуск кончился заменой, новый получит
              // свой номер при объявлении перемены.
              if (room.watch != null) endRun(room, "watch", "replaced");
              var watch = new RoomState.Watch();
              watch.provider = command.provider();
              watch.kind = command.kind();
              watch.contentId = command.contentId();
              watch.title = label(command.text());
              watch.openedBy = member.id;
              watch.paused = watch.kind.equals("video");
              watch.positionMs = 0;
              watch.anchorAt = now();
              watch.revision = room.watch == null ? 1 : room.watch.revision + 1;
              room.watch = watch;
            }
            case "watch.play", "watch.pause", "watch.seek" -> {
              requireActive(room, member);
              requireOpen(room);
              var watch = room.watch;
              if (watch == null)
                throw Problem.conflict("WATCH_CLOSED", "Совместный просмотр закрыт");
              /*
               Пауза — общая, и это решение, а не упрощение.

               Раньше пульт принадлежал принёсшему видео: остальные смотрели, как чужая рука
               ставит паузу, и «отойду на минуту» означало просить об этом вслух. Смотрят
               вместе не десять незнакомцев, а свои — и «каждый может нажать паузу для всех»
               ближе к тому, как это происходит в одной комнате с одним телевизором. Право то
               же самое, что и на всё остальное постороннее в комнате: ведущему всегда,
               остальным — пока комната разрешает интеграции.

               Своим у каждого остаётся то, о чём договариваться не с кем: громкость и
               качество приёма. Их комната не хранит вовсе.
              */
              Permissions.require(room, member, Action.WATCH_CONTROL);
              if (!"video".equals(watch.kind))
                throw Problem.conflict(
                    "WATCH_LIVE", "Живой эфир нельзя останавливать и перематывать");
              if (command.positionMs() != null) watch.positionMs = command.positionMs();
              if (command.type().equals("watch.play")) watch.paused = false;
              if (command.type().equals("watch.pause")) watch.paused = true;
              watch.anchorAt = now();
              watch.revision++;
            }
            case "watch.close" -> {
              requireActive(room, member);
              Permissions.require(room, member, Action.WATCH_CLOSE);
              room.watch = null;
              endRun(room, "watch", "closed");
            }
            /*
             Покер. Сцена в комнате одна, и стол занимает её целиком — как кинозал. Поэтому
             открыть их вместе нельзя, и проверка стоит с обеих сторон. А вот музыка столу не
             мешает: она в ушах, он на экране, и играть под музыку — это ровно то, чего от
             домашней игры и ждут.

             ПРАВО ОТКРЫТЬ И ПРАВО ИГРАТЬ — РАЗНЫЕ. Принести стол во встречу, убрать его,
             раздать и поменять настройки может тот, кому комната разрешила интеграции. А сесть
             и сходить — любой участник: игра, в которую пускают одного ведущего, не игра.
            */
            case "poker.open" -> {
              requireActive(room, member);
              requireOpen(room);
              Permissions.require(room, member, Action.POKER_OPEN);
              stageBusy(
                  room, Occupant.NEW_GAME, Occupant.CINEMA, Occupant.DURAK_TABLE, Occupant.BOARD);
              if (room.poker != null) throw Problem.conflict("POKER_OPEN", "Стол уже открыт");
              room.poker =
                  dev.mikki.stream.game.Table.open(
                      member.id,
                      command.option(),
                      now(),
                      command.chips() == null ? 0 : command.chips());
            }
            case "poker.close" -> {
              requireActive(room, member);
              dealer(room, member);
              // Стол уносят вместе с фишками, а итог игры остаётся: иначе «убрать стол» означало
              // бы стереть то, что за ним происходило полчаса.
              archiveGame(room, "closed", now());
              room.poker = null;
              endRun(room, "poker", "closed");
            }
            case "poker.sit" ->
                table(room).sit(member.id, member.name, command.seat(), active(room, member));
            case "poker.stand" -> table(room).stand(member.id, active(room, member));
            case "poker.deal" -> {
              dealer(room, member);
              table(room).deal(active(room, member));
            }
            // «Продолжить»: вскрытие убирается со стола, а раздаёт по-прежнему человек.
            case "poker.next" -> {
              dealer(room, member);
              table(room).next(active(room, member));
            }
            case "poker.act" ->
                table(room)
                    .act(
                        member.id,
                        command.option(),
                        command.chips() == null ? 0 : command.chips(),
                        active(room, member));
            case "poker.settings" -> {
              dealer(room, member);
              table(room).configure(command.option(), command.chips(), active(room, member));
            }
            case "poker.rebuy" ->
                table(room)
                    .rebuy(
                        member.id,
                        command.chips() == null ? 0 : command.chips(),
                        active(room, member));
            case "poker.reveal" -> table(room).reveal(member.id, active(room, member));
            /*
             Дурак. Те же права и та же сцена, что у покера: принести стол, убрать и раздать
             может тот, кому комната разрешила интеграции, а сесть и сходить — любой участник.

             ЧЕГО ЗДЕСЬ НЕТ ПО СРАВНЕНИЮ С ПОКЕРОМ. Истории: партия кончается дураком, и всё,
             что от неё остаётся, — это разговор за столом. Писать в снимок комнаты таблицу с
             одной строкой «кто проиграл» значило бы завести архив ради факта, который все
             только что видели.
            */
            case "durak.open" -> {
              requireActive(room, member);
              requireOpen(room);
              Permissions.require(room, member, Action.DURAK_OPEN);
              stageBusy(
                  room, Occupant.NEW_GAME, Occupant.CINEMA, Occupant.POKER_TABLE, Occupant.BOARD);
              if (room.durak != null) throw Problem.conflict("DURAK_OPEN", "Стол уже открыт");
              room.durak =
                  dev.mikki.stream.game.Durak.open(
                      member.id,
                      command.option(),
                      now(),
                      command.chips() == null ? 36 : command.chips().intValue());
            }
            case "durak.close" -> {
              requireActive(room, member);
              fool(room, member);
              // Доигранная партия остаётся в истории, даже если стол унесли сразу после неё.
              archiveDurak(room, now());
              room.durak = null;
              endRun(room, "durak", "closed");
            }
            case "durak.sit" ->
                durak(room).sit(member.id, member.name, command.seat(), active(room, member));
            case "durak.stand" -> durak(room).stand(member.id, active(room, member));
            case "durak.react" ->
                durak(room).react(member.id, command.option(), active(room, member));
            case "durak.deal" -> {
              fool(room, member);
              durak(room).deal(active(room, member));
            }
            case "durak.act" ->
                durak(room)
                    .act(
                        member.id,
                        command.option(),
                        command.card(),
                        command.under(),
                        active(room, member));
            case "durak.settings" -> {
              fool(room, member);
              durak(room).configure(command.option(), command.chips(), active(room, member));
            }
            case "chess.open" -> {
              requireActive(room, member);
              Permissions.require(room, member, Action.CHESS_OPEN);
              gameStageAvailable(room);
              room.chess =
                  dev.mikki.stream.game.Chess.open(member.id, member.name, command.option(), now());
            }
            case "chess.close" -> {
              requireActive(room, member);
              chessHost(room, member);
              gameIdentity(chess(room).id, command.contentId());
              room.chess = null;
              endRun(room, "chess", "closed");
            }
            case "chess.sit" -> {
              requireActive(room, member);
              gameIdentity(chess(room).id, command.contentId());
              room.chess.sit(member.id, member.name, command.seat(), now());
            }
            case "chess.stand" -> {
              requireActive(room, member);
              gameIdentity(chess(room).id, command.contentId());
              room.chess.stand(member.id, now());
            }
            case "chess.start" -> {
              requireActive(room, member);
              chessHost(room, member);
              room.chess.start(command.contentId(), now());
            }
            case "chess.settings" -> {
              requireActive(room, member);
              chessHost(room, member);
              gameIdentity(room.chess.id, command.contentId());
              room.chess.configure(command.option(), now());
            }
            case "chess.move" -> {
              requireActive(room, member);
              chess(room)
                  .move(
                      member.id, command.contentId(), command.positionMs(), command.text(), now());
            }
            case "chess.act" -> {
              requireActive(room, member);
              chess(room)
                  .act(
                      member.id,
                      command.contentId(),
                      command.positionMs(),
                      command.option(),
                      command.text(),
                      now());
            }
            case "gartic.open" -> {
              requireActive(room, member);
              Permissions.require(room, member, Action.GARTIC_OPEN);
              gameStageAvailable(room);
              room.gartic =
                  dev.mikki.stream.game.Gartic.open(
                      member.id, member.name, command.option(), now());
            }
            case "gartic.close",
                "gartic.join",
                "gartic.leave",
                "gartic.settings",
                "gartic.start",
                "gartic.choose",
                "gartic.draw",
                "gartic.canvas",
                "gartic.guess",
                "gartic.submit",
                "gartic.reveal" -> {
              requireActive(room, member);
              var drawing = gartic(room);
              gameIdentity(drawing.gameId, command.contentId());
              switch (command.type()) {
                case "gartic.close" -> {
                  Permissions.require(room, member, Action.GARTIC_MANAGE);
                  room.gartic = null;
                  endRun(room, "gartic", "closed");
                }
                case "gartic.join" -> drawing.join(member.id, member.name, now());
                case "gartic.leave" -> drawing.leave(member.id, now());
                case "gartic.settings" -> {
                  Permissions.require(room, member, Action.GARTIC_MANAGE);
                  drawing.configure(command.option(), command.chips(), now());
                }
                case "gartic.start" -> {
                  Permissions.require(room, member, Action.GARTIC_MANAGE);
                  drawing.start(now());
                }
                case "gartic.choose" ->
                    drawing.choose(
                        member.id, gameNumber(command.chips()), gameTurn(command), now());
                case "gartic.draw" ->
                    drawing.draw(member.id, command.text(), gameTurn(command), now());
                case "gartic.canvas" ->
                    drawing.canvas(member.id, command.option(), gameTurn(command), now());
                case "gartic.guess" ->
                    drawing.guess(member.id, command.text(), gameTurn(command), now());
                case "gartic.submit" ->
                    drawing.submit(member.id, command.text(), gameTurn(command), now());
                case "gartic.reveal" -> {
                  Permissions.require(room, member, Action.GARTIC_MANAGE);
                  drawing.reveal(
                      gameNumber(command.chips()),
                      command.seat() == null ? 0 : command.seat(),
                      gameTurn(command),
                      now());
                }
                default -> throw new IllegalStateException("Unhandled drawing command");
              }
            }
            /*
             Доска (R159). Сцену занимает так же, как кинозал и столы: открыть её поверх них нельзя,
             и наоборот. Штрихи в комнату не идут — у них свой сокет (`events.BoardSocket`), мимо
             замка и записи комнаты; здесь только жизнь доски: открыть, закрыть, кому рисовать,
             очистить.
            */
            case "board.open" -> {
              requireActive(room, member);
              requirePlain(room);
              requireOpen(room);
              Permissions.require(room, member, Action.BOARD_OPEN);
              if (room.board != null) throw Problem.conflict("BOARD_OPEN", "Доска уже открыта");
              stageBusy(
                  room,
                  Occupant.NEW_GAME,
                  Occupant.CINEMA,
                  Occupant.POKER_TABLE,
                  Occupant.DURAK_TABLE);
              var board = new RoomState.Board();
              board.openedBy = member.id;
              board.openedAt = now();
              board.drawers = drawers(command.option(), RoomState.Board.ALL);
              room.board = board;
              events.publishEvent(new BoardChanged(room.id));
            }
            case "board.close" -> {
              requireActive(room, member);
              board(room);
              Permissions.require(room, member, Action.BOARD_CLOSE);
              room.board = null;
              endRun(room, "board", "closed");
              events.publishEvent(new BoardChanged(room.id));
            }
            case "board.settings" -> {
              requireActive(room, member);
              var board = board(room);
              // Право — по тому, что было до смены: при «рисует ведущий» участник не вернёт себе
              // перо той же командой.
              Permissions.require(room, member, Action.BOARD_SETTINGS);
              board.drawers = drawers(command.option(), null);
              events.publishEvent(new BoardChanged(room.id));
            }
            case "board.clear" -> {
              requireActive(room, member);
              board(room);
              Permissions.require(room, member, Action.BOARD_CLEAR);
              events.publishEvent(new BoardCleared(room.id, member.id));
            }
            case "e2ee.post" -> {
              if (!keep(room, member, post, command.data()))
                return new Ack(command.commandId(), true, room.sequence, null);
            }
            case "message.send" -> {
              requireActive(room, member);
              var content = said(room, command);
              if (member.human()) chatAllowed(room, member, content, address);
              if (room.encrypted()) makeRoomFor(room, content);
              else {
                // Кольцо, а не стена (A6): сверх потолка уходят старейшие. Раньше на тысячном
                // сообщении сервер отказывал всем, и один участник мог заглушить чат на сутки.
                long stored =
                    rooms
                        .jdbc()
                        .sql("SELECT COUNT(*) FROM messages WHERE room_id=?")
                        .param(room.id)
                        .query(Long.class)
                        .single();
                int cap = config.chat().roomHistory();
                if (stored >= cap)
                  rooms
                      .jdbc()
                      .sql(
                          "DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE room_id=?"
                              + " ORDER BY created_at, id LIMIT ?)")
                      .params(room.id, stored - cap + 1)
                      .update();
              }
              var msg =
                  new RoomState.Message(
                      UUID.randomUUID().toString(),
                      member.id,
                      member.name,
                      content,
                      now(),
                      expiry(now(), room));
              rooms
                  .jdbc()
                  .sql(
                      "INSERT INTO messages(id,room_id,participant_id,display_name,content,created_at) VALUES(?,?,?,?,?,?)")
                  .params(msg.id(), room.id, member.id, member.name, msg.text(), msg.createdAt())
                  .update();
              emit(room, "message.created", new EventPayload(msg));
            }
            case "media.lost" -> {
              requireActive(room, member);
              if (member.generation == command.generation() && member.status == CONNECTED) {
                member.status = RECOVERING;
                member.clientReportedLoss = true;
                member.recoveryDeadline = now() + config.recoverySeconds() * 1000L;
                // Второй признак отказа узла (Р-105): кто и с какого момента без медиа.
                losses.lost(nodes.resolve(room.mediaNode).id(), member.id, now());
              }
            }
            case "media.restored" -> {
              requireActive(room, member);
              // Жизнь пути вернулась — снять отметку беды и у того, кто лишь предупреждал
              // (`media.stall`) и остался CONNECTED: иначе короткое замирание хоста считалось бы
              // потерей 20 с (правило C).
              if (member.generation == command.generation()) losses.restored(member.id);
              if (member.generation == command.generation()
                  && (member.status == RECOVERING || member.status == JOINING)) {
                member.status = CONNECTED;
                member.clientReportedLoss = false;
                member.recoveryDeadline = null;
                member.generation++;
                room.everConnected = true;
                room.markStarted(now());
              }
            }
            default ->
                throw new Problem(
                    400, "UNKNOWN_COMMAND", "Сервер не знает этого действия. Обновите страницу");
          }
          // Сообщение о себе уже сказало (`message.created`), и больше в комнате ничего не
          // изменилось: второе событие заставляло каждого перечитать снимок ещё раз (22.12.2026).
          // Карточка шифрованной встречи (`e2ee.card`, `e2ee.profile`) — так же.
          if (!command.type().equals("message.send") && post == null)
            emit(room, "room.changed", EventPayload.changed());
          rooms.save(room, now());
          // Стол мог назначить себе срок — конец хода, паузу перед следующей раздачей. Часы
          // узнают об этом сразу, а не через секунду, когда до комнаты дойдёт общий проход.
          games.schedule(room.id, gameDeadline(room));
          return new Ack(command.commandId(), true, room.sequence, value);
        });
  }

  /**
   * Вид сообщения шифрования — после проверки формы и до замка комнаты: негодное сообщение не стоит
   * в очереди перед людьми встречи и ничего не читает, кроме пропуска ({@link #verify}).
   */
  private E2eePost posted(String roomId, String credential, Command command) {
    verify(roomId, credential);
    var kind = E2eePost.of(command.option());
    if (kind == null) throw E2eePost.invalid();
    kind.check(command);
    var memberId = credential.replaceFirst("^Bearer ", "").split("\\.", 2)[0];
    if (kind == E2eePost.CARD && !E2eePost.cardOf(command.data(), memberId))
      throw E2eePost.invalid();
    return kind;
  }

  /**
   * Сообщения и поля шифрования — только в шифрованной встрече: в открытой такая команда — ошибка
   * клиента, и следа она не оставляет.
   */
  private static void requireItsFields(RoomState room, Command command) {
    if (!room.encrypted() && (command.type().equals("e2ee.post") || E2eePost.marked(command)))
      throw E2eePost.invalid();
  }

  /**
   * Переслать сообщение шифрования тем, кто сейчас во встрече. Ядро — почтальон: решает, кому, — и
   * забывает. Ни квитанции, ни события в журнале встречи, ни записи комнаты: сохранить нечего, а
   * отложить некуда.
   *
   * <p>Квитанции нет — и повтор команды с тем же номером уходит ещё раз. Получатели повтор
   * переносят: так устроен протокол, а потерянный ответ для отправителя неотличим от потерянной
   * команды.
   *
   * <p>ПОРЯДОК. Событие публикуется под замком комнаты и в потоке команды: что от одного
   * отправителя принято раньше, то раньше и встанет в очереди получателей ({@code RoomSocket}).
   */
  private Ack relay(RoomState room, RoomState.Member member, E2eePost kind, Command command) {
    requireActive(room, member);
    if (!member.human() || !inside(room, member)) throw sessionEnded();
    var named =
        switch (kind) {
          case NEED, ASK, HIST -> command.to();
          case KEY ->
              Boolean.TRUE.equals(command.only())
                  ? command.boxes().keySet()
                  : room.members.keySet();
          default -> room.members.keySet();
        };
    var to = new LinkedHashSet<String>();
    for (var id : named)
      if (!id.equals(member.id) && insideNow(room, id) && room.members.get(id).human()) to.add(id);
    if (!to.isEmpty()) {
      var boxes = new HashMap<String, String>();
      if (command.boxes() != null) boxes.putAll(command.boxes());
      boxes.keySet().retainAll(to);
      events.publishEvent(new E2eeCast(room.id, member.id, kind.word, command.data(), boxes, to));
    }
    return new Ack(command.commandId(), true, room.sequence, null);
  }

  /**
   * Сохранить карточку участника или запись о его картинке ({@link E2eePost#stored}) и сказать о
   * ней встрече; под замком комнаты. Присылает её человек, который занимает место, — и ожидающий у
   * двери: срока восстановления у него нет.
   *
   * <p>Карточка у строки одна, первая записанная: по ней остальные уже зашифровали ключи, и замена
   * оставила бы их без адресата. Та же ещё раз — не ошибка и не событие.
   *
   * @return изменилось ли что-то
   */
  private boolean keep(RoomState room, RoomState.Member member, E2eePost kind, String data) {
    requireOpen(room);
    if (!member.human() || !member.occupiesSeat()) throw sessionEnded();
    if (member.status != WAITING) requireActive(room, member);
    var known =
        rooms
            .jdbc()
            .sql("SELECT card, profile FROM e2ee_cards WHERE room_id=? AND member_id=?")
            .params(room.id, member.id)
            .query((row, _) -> new E2eeCard(member.id, row.getString(1), row.getString(2)))
            .optional();
    if (kind == E2eePost.PROFILE) {
      if (known.isEmpty()) throw E2eePost.invalid();
      if (data.equals(known.get().profile())) return false;
      rooms
          .jdbc()
          .sql("UPDATE e2ee_cards SET profile=? WHERE room_id=? AND member_id=?")
          .params(data, room.id, member.id)
          .update();
      emit(room, "e2ee.profile", EventPayload.e2ee(member.id, data));
      return true;
    }
    if (known.isPresent()) {
      if (data.equals(known.get().card())) return false;
      throw Problem.conflict(
          "E2EE_CARD_TAKEN", "Встреча уже открыта в другом окне. Войдите заново");
    }
    rooms
        .jdbc()
        .sql("INSERT INTO e2ee_cards(room_id,member_id,card,created_at) VALUES(?,?,?,?)")
        .params(room.id, member.id, data, now())
        .update();
    emit(room, "e2ee.card", EventPayload.e2ee(member.id, data));
    return true;
  }

  /**
   * Что сказано сообщением чата: у открытой встречи — текст, у шифрованной — конверт. Конверт ядро
   * хранит и отдаёт как есть: прочесть его могут только участники. Во встрече без чата не берёт и
   * его: читать его там некому (Р-202).
   */
  private String said(RoomState room, Command command) {
    if (room.encrypted() && command.envelope() != null) {
      if (command.text() != null) throw E2eePost.invalid();
      if (!room.sealedChat()) requirePlain(room);
      return command.envelope();
    }
    if (command.text() == null || command.text().isBlank())
      throw new Problem(400, "EMPTY_MESSAGE", "Введите сообщение");
    requirePlain(room);
    return command.text().strip();
  }

  /**
   * Место в истории шифрованной встречи для этого конверта. Кольцо то же, что у открытой, — сверх
   * потолка уходят старейшие, — но потолков два: число и объём. Длины текста ядро не видит, а
   * конверт бывает в восемь раз длиннее открытого сообщения. Шифрование не делает встречу тяжелее
   * открытой.
   *
   * <p>Счёт идёт от новых к старым: остаются те, что помещаются вместе с новым, — уходят только
   * старейшие, подряд и ни одним больше. {@code OCTET_LENGTH} — потому что его Postgres отдаёт, не
   * разворачивая длинную строку; конверт — ASCII, и байты в нём те же знаки.
   */
  private void makeRoomFor(RoomState room, String envelope) {
    int count = config.chat().roomHistory();
    long bytes = config.chat().roomHistoryBytes() - envelope.length();
    boolean fits =
        rooms
            .jdbc()
            .sql(
                "SELECT COUNT(*), COALESCE(SUM(OCTET_LENGTH(content)), 0) FROM messages"
                    + " WHERE room_id=?")
            .param(room.id)
            .query((row, _) -> row.getLong(1) < count && row.getLong(2) <= bytes)
            .single();
    if (fits) return;
    rooms
        .jdbc()
        .sql(
            "DELETE FROM messages WHERE id IN (SELECT id FROM (SELECT id,"
                + " ROW_NUMBER() OVER (ORDER BY created_at DESC, id DESC) AS place,"
                + " SUM(OCTET_LENGTH(content)) OVER (ORDER BY created_at DESC, id DESC"
                + " ROWS UNBOUNDED PRECEDING) AS bytes"
                + " FROM messages WHERE room_id=?) AS ring WHERE place>=? OR bytes>?)")
        .params(room.id, count, bytes)
        .update();
  }

  /**
   * Карточки шифрованной встречи — тому, кто в ней ({@link #inside}). Без {@code ids} — тех, кто
   * занимает место сейчас, и у двери тоже; с {@code ids} — названных строк в любом состоянии: по
   * карточке вышедшего читают то, что он прислал. У завершённой встречи карточек нет ({@link
   * #forgetSealed}).
   *
   * <p>ПОРЯДОК ОТВЕТА — по номеру строки как байтам без знака: клиенты разбирают карточки в одном
   * порядке. Номера — строки в нижнем регистре, и порядок таких строк и есть порядок байтов. Не
   * {@code UUID.compareTo} — он сравнивает половины номера как числа со знаком — и не порядок базы:
   * правила сравнения текста у каждой свои.
   */
  public E2eeCards cards(String roomId, String credential, List<String> ids) {
    var room = read(roomId);
    var member = authenticate(room, credential);
    if (!room.encrypted()) throw E2eePost.invalid();
    if (!inside(room, member)) throw Problem.forbidden();
    limits.member("e2ee-cards:" + member.id, 60);
    var rows =
        ids != null
            ? ids
            : room.members.values().stream()
                .filter(RoomState.Member::occupiesSeat)
                .map(one -> one.id)
                .toList();
    if (rows.isEmpty()) return new E2eeCards(List.of());
    return new E2eeCards(
        rooms
            .jdbc()
            .sql(
                "SELECT member_id, card, profile FROM e2ee_cards"
                    + " WHERE room_id=:room AND member_id IN (:rows)")
            .param("room", room.id)
            .param("rows", rows)
            .query((row, _) -> new E2eeCard(row.getString(1), row.getString(2), row.getString(3)))
            .list()
            .stream()
            .sorted(Comparator.comparing(E2eeCard::participantId))
            .toList());
  }

  /** The room lock and receipt also serialize concurrent host requests and retries. */
  @Transactional
  public Ack muteMicrophone(String roomId, String credential, Command command, Runnable mute) {
    var room = lockFor(roomId, credential);
    var member = authenticate(room, credential);
    requireItsFields(room, command);
    Permissions.require(room, member, Action.PARTICIPANT_MUTE);
    requireActive(room, member);
    var target = room.members.get(command.targetId());
    if (target == null || !target.mediaAllowed()) throw Problem.forbidden();
    return receipt(
        "command:" + roomId + ":" + member.id,
        command.commandId(),
        command,
        Ack.class,
        () -> {
          mute.run();
          return new Ack(command.commandId(), true, room.sequence, null);
        });
  }

  /**
   * Сложить игру в историю беседы.
   *
   * <p>ОДНА ДВЕРЬ НА ВСЕ КОНЦЫ ИГРЫ, и это главное про этот метод. Игра кончается по-разному — за
   * столом остался один, стол убрали руками, за столом десять минут никого не было, встречу
   * завершили, — и записать её нужно ровно один раз в любом из этих случаев. Отметка стоит на самом
   * столе ({@code archived}), поэтому второй вызов ничего не делает, сколько бы концов ни совпало.
   *
   * <p>Игра без единой раздачи в историю не идёт: стол, который принесли и убрали, — это не «игра с
   * нулевой статистикой», а отсутствие игры.
   */
  static void archiveGame(RoomState room, String ending, long now) {
    var table = room.poker;
    if (table == null || table.archived || table.handNumber == 0) return;
    table.archived = true;
    if (room.pokerGames == null) room.pokerGames = new java.util.ArrayList<>();
    room.pokerGames.add(dev.mikki.stream.game.Standings.of(table, ending, now));
    while (room.pokerGames.size() > RoomState.POKER_HISTORY) room.pokerGames.remove(0);
  }

  /**
   * Сложить сыгранную партию дурака в историю беседы.
   *
   * <p>КОНЕЦ ЗДЕСЬ ОДИН, И ЭТИМ ДУРАК ПРОЩЕ ПОКЕРА. У покера их четыре — победитель, убранный стол,
   * пустой стол, конец встречи, — потому что фишки надо записать в любом случае. Партия дурака
   * записывается, только если она доиграна до дурака: прерванная партия — это не «игра с
   * неизвестным результатом», а отсутствие результата. Поэтому единственное условие — {@code phase
   * == over}, а отметка на столе не даёт записать её дважды.
   */
  static void archiveDurak(RoomState room, long now) {
    var table = room.durak;
    if (table == null || table.archived || !"over".equals(table.phase)) return;
    table.archived = true;
    if (room.durakGames == null) room.durakGames = new java.util.ArrayList<>();
    room.durakGames.add(dev.mikki.stream.game.DurakStandings.of(table, now));
    while (room.durakGames.size() > RoomState.DURAK_HISTORY) room.durakGames.remove(0);
  }

  /** Партии дурака этой беседы — отдельной ручкой, по той же причине, что и покерные игры. */
  public List<dev.mikki.stream.game.DurakSummary> durakGames(String roomId, String credential) {
    var room = read(roomId);
    if (!inside(room, reader(room, credential))) return List.of();
    return room.durakGames == null ? List.of() : List.copyOf(room.durakGames);
  }

  /**
   * История игр беседы.
   *
   * <p>Отдельная ручка, а не поле снимка: итоги десяти игр — это килобайты таблиц, которые
   * пересылать на каждое чужое повышение незачем. Их спрашивают тогда, когда открывают историю.
   * Правило у ручки то же, что у снимка ({@link #inside}): тому, кто не во встрече, — пусто.
   */
  public List<dev.mikki.stream.game.GameSummary> games(String roomId, String credential) {
    var room = read(roomId);
    if (!inside(room, reader(room, credential))) return List.of();
    return room.pokerGames == null ? List.of() : List.copyOf(room.pokerGames);
  }

  /**
   * Ближайший срок, который назначила себе игра комнаты.
   *
   * <p>Сцена одна, и стол на ней тоже один, — но брать из двух полей ближайшее дешевле, чем помнить
   * об этом в каждом месте, где срок ставится. Ноль означает «будить незачем».
   */
  static long gameDeadline(RoomState room) {
    return java.util.stream.LongStream.of(
            room.poker == null ? 0 : room.poker.deadline,
            room.durak == null ? 0 : room.durak.deadline,
            room.chess == null ? 0 : room.chess.deadline,
            room.gartic == null ? 0 : room.gartic.deadline)
        .filter(value -> value > 0)
        .min()
        .orElse(0);
  }

  /**
   * Кто в комнате занимает то место, которое не делят вдвоём.
   *
   * <p>Кинозал, покерный стол, стол дурака и новая игра (шахматы или рисовалки) — это одна и та же
   * «сцена» комнаты: она одна, и они конкурируют за неё все со всеми. Музыка на сцену не выходит,
   * зато вместе с кинозалом спорит за отдельный ресурс — «уши»: звук иначе звучал бы дважды разом,
   * и ни один было бы не выключить.
   *
   * <p>Раньше у каждой пары был свой рукописный {@code if}, и один и тот же текст ошибки
   * копировался в них заново — «кинозал» трижды, «покерный стол» и «стол дурака» по два раза. Здесь
   * у каждого занятого места один код и один текст, а «открыть» лишь перечисляет, с кем оно делит
   * сцену или уши.
   */
  private enum Occupant {
    CINEMA(r -> r.watch != null, "Во встрече открыт кинозал. Сначала закройте его"),
    POKER_TABLE(r -> r.poker != null, "Во встрече открыт покерный стол. Сначала закройте его"),
    DURAK_TABLE(r -> r.durak != null, "Во встрече открыт стол дурака. Сначала закройте его"),
    NEW_GAME(
        r -> r.chess != null || r.gartic != null,
        "Во встрече уже открыта игра. Сначала закройте её"),
    OTHER_SERVICE(
        r -> r.members.values().stream().anyMatch(m -> m.service != null && m.occupiesSeat()),
        "Во встрече уже есть другая интеграция. Сначала уберите её"),
    BOARD(r -> r.board != null, "Во встрече открыта доска. Сначала закройте её");

    private final Predicate<RoomState> present;
    private final String message;

    Occupant(Predicate<RoomState> present, String message) {
      this.present = present;
      this.message = message;
    }
  }

  /** Бросает {@code INTEGRATION_BUSY} на первом занятом месте из перечисленных — в этом порядке. */
  private static void stageBusy(RoomState room, Occupant... occupants) {
    for (var occupant : occupants)
      if (occupant.present.test(room)) throw Problem.conflict("INTEGRATION_BUSY", occupant.message);
  }

  private static void gameStageAvailable(RoomState room) {
    stageBusy(room, Occupant.NEW_GAME, Occupant.BOARD);
    if (room.watch != null || room.poker != null || room.durak != null)
      throw Problem.conflict("INTEGRATION_BUSY", "Сначала закройте текущую игру или кинозал");
  }

  /**
   * Распоряжаться доской может её ведущий и создатель встречи ({@link Permissions}); доска при этом
   * должна быть — команда без неё отвечает {@code CHESS_CLOSED}, как и раньше, до проверки права.
   */
  private static void chessHost(RoomState room, RoomState.Member member) {
    chess(room);
    Permissions.require(room, member, Action.CHESS_MANAGE);
  }

  private static void gameIdentity(String actual, String expected) {
    if (!Objects.equals(actual, expected))
      throw Problem.conflict("GAME_STALE", "Игра уже изменилась. Дождитесь обновления");
  }

  private static long gameTurn(Command command) {
    if (command.positionMs() == null)
      throw new Problem(400, "GAME_TURN_REQUIRED", "Игра уже изменилась. Дождитесь обновления");
    return command.positionMs();
  }

  private static int gameNumber(Long value) {
    if (value == null || value < 0 || value > Integer.MAX_VALUE)
      throw new Problem(400, "GAME_OPTION_REQUIRED", "Выберите вариант игры");
    return value.intValue();
  }

  private static dev.mikki.stream.game.Chess chess(RoomState room) {
    if (room.chess == null) throw Problem.conflict("CHESS_CLOSED", "Шахматная доска уже закрыта");
    return room.chess;
  }

  /** Доска, которая точно открыта. Команда без неё — опоздание, а не ошибка. */
  private static RoomState.Board board(RoomState room) {
    if (room.board == null) throw Problem.conflict("BOARD_CLOSED", "Доска уже закрыта");
    return room.board;
  }

  /** Кто рисует: {@code all} или {@code host}; пусто — {@code fallback}, а без него — отказ. */
  private static String drawers(String option, String fallback) {
    if ((option == null || option.isBlank()) && fallback != null) return fallback;
    if (RoomState.Board.ALL.equals(option) || RoomState.Board.HOST.equals(option)) return option;
    throw new Problem(400, "BOARD_DRAWERS", "Выберите, кто рисует на доске");
  }

  private static Contracts.BoardView boardView(RoomState room) {
    var board = room.board;
    return board == null
        ? null
        : new Contracts.BoardView(board.openedBy, board.openedAt, board.drawers);
  }

  private static dev.mikki.stream.game.Gartic gartic(RoomState room) {
    if (room.gartic == null)
      throw Problem.conflict("GARTIC_CLOSED", "Игра в рисование уже закрыта");
    return room.gartic;
  }

  /** Стол, который точно есть. Команда игре без стола — это не ошибка правил, а опоздание. */
  private static dev.mikki.stream.game.Table table(RoomState room) {
    if (room.poker == null) throw Problem.conflict("POKER_CLOSED", "Стол уже убрали из встречи");
    return room.poker;
  }

  /**
   * Кто распоряжается столом: тот, кто его принёс, и ведущий встречи ({@link Permissions}).
   *
   * <p>Ведущий здесь не «начальник», а запасной выход: принёсший стол мог закрыть вкладку, и без
   * этого правила игра осталась бы без того, кто раздаёт, до конца встречи.
   */
  private void dealer(RoomState room, RoomState.Member member) {
    requireActive(room, member);
    table(room);
    Permissions.require(room, member, Action.POKER_MANAGE);
  }

  /** Стол дурака, который точно есть. */
  private static dev.mikki.stream.game.Durak durak(RoomState room) {
    if (room.durak == null) throw Problem.conflict("DURAK_CLOSED", "Стол уже убрали из встречи");
    return room.durak;
  }

  /** Кто распоряжается столом дурака: принёсший его и ведущий встречи. То же, что у покера. */
  private void fool(RoomState room, RoomState.Member member) {
    requireActive(room, member);
    durak(room);
    Permissions.require(room, member, Action.DURAK_MANAGE);
  }

  /** Участник во встрече и вправе действовать; возвращает время, которым это и произошло. */
  private long active(RoomState room, RoomState.Member member) {
    requireActive(room, member);
    return now();
  }

  /** Подпись к открытому ролику: без управляющих символов и не длиннее строки заголовка. */
  private static String label(String value) {
    if (value == null) return null;
    var text = value.replaceAll("\\p{Cntrl}", " ").strip();
    return text.isEmpty() ? null : text.substring(0, Math.min(120, text.length()));
  }

  /**
   * Сколько места картинка профиля занимает в снимке комнаты.
   *
   * <p>Это же число знает браузер ({@code web/src/core/avatar.ts}): он подбирает размер и качество
   * так, чтобы уложиться ровно в него. Оно одно на обе стороны — и должно таким оставаться.
   */
  private static final int AVATAR_URI = 3500;

  /**
   * Тот же предел, но в байтах самой картинки.
   *
   * <p>Считается из {@link #AVATAR_URI}, а не назначается отдельно, и это починка: раньше здесь
   * стояло 2400 байт — меньше, чем помещается в 3500 символов base64. Больше половины картинок
   * проходили проверку у себя и отвергались здесь, а отказ никому не показывался: человек видел
   * свою картинку в настройках и не видел её в комнате. Два предела на одно и то же — это всегда
   * одна такая щель.
   */
  private static final int AVATAR_BYTES = AVATAR_URI * 3 / 4;

  /**
   * An avatar is shown to everyone in the room, so what arrives is checked rather than trusted.
   * Only a base64 data URI of a known image type is accepted, the payload must actually decode, and
   * the size is bounded so a picture can never become a way to push bulk data through the snapshot.
   * An empty value clears the picture.
   */
  private static String avatar(String value) {
    if (value == null || value.isBlank()) return null;
    var text = value.strip();
    var comma = text.indexOf(',');
    if (comma < 0 || text.length() > AVATAR_URI)
      throw new Problem(400, "INVALID_AVATAR", "Не удалось прочитать картинку");
    var header = text.substring(0, comma);
    if (!header.equals("data:image/webp;base64")
        && !header.equals("data:image/png;base64")
        && !header.equals("data:image/jpeg;base64"))
      throw new Problem(400, "INVALID_AVATAR", "Не удалось прочитать картинку");
    try {
      var bytes = java.util.Base64.getDecoder().decode(text.substring(comma + 1));
      if (bytes.length == 0 || bytes.length > AVATAR_BYTES)
        throw new Problem(400, "INVALID_AVATAR", "Не удалось прочитать картинку");
    } catch (IllegalArgumentException e) {
      throw new Problem(400, "INVALID_AVATAR", "Не удалось прочитать картинку");
    }
    return text;
  }

  /**
   * Завершить встречу. {@code reason} — почему: {@code host} (ведущий), {@code empty} (все ушли),
   * {@code unused} (никто не вышел на связь), {@code ceiling} (потолок длительности), {@code
   * server} (владелец сервера), {@link #MAINTENANCE} (технические работы). Причину видят статистика
   * и журнал; участникам — только технические работы: у них своя страница ({@link
   * RoomState#closedFor}).
   */
  public void close(RoomState room, String reason) {
    if (room.closedAt != null) return;
    room.closedAt = now();
    room.closedFor = MAINTENANCE.equals(reason) ? MAINTENANCE : null;
    room.maintenanceWarned = null;
    // Смотреть и играть вместе больше некому: закрытая комната не должна открывать ни плеер,
    // ни стол тому, кто зайдёт в неё за историей переписки.
    room.watch = null;
    archiveGame(room, "meeting", room.closedAt);
    room.poker = null;
    archiveDurak(room, room.closedAt);
    room.durak = null;
    room.chess = null;
    room.gartic = null;
    // Доска закрывается, а её сцена остаётся в `room_boards`: у сохранённой встречи она ждёт
    // возвращения, у несохранённой уходит вместе с комнатой.
    room.board = null;
    games.forget(room.id);
    forgetSealed(room);
    freezeHistory(room, room.closedAt);
    // Встреча беседы: кто сидел сейчас, прочтёт итог и после того, как закрытие вывело его из
    // встречи (`reader`). Остальным встречам дверь открыта и так, а что за ней видно, решает
    // пометка участника `atClose` — она ниже, у всех встреч.
    var seated =
        room.members.values().stream()
            .filter(RoomState.Member::occupiesSeat)
            .map(m -> m.id)
            .toList();
    room.closedWith = Boolean.TRUE.equals(room.placeLocked) && !seated.isEmpty() ? seated : null;
    room.members
        .values()
        .forEach(
            m -> {
              if (m.mediaAllowed()) m.atClose = Boolean.TRUE;
              if (m.occupiesSeat()) m.status = LEFT;
              m.generation++;
              m.screen = false;
              m.recoveryDeadline = null;
            });
    room.presence.clear();
    room.presenceAsked.clear();
    room.idleSince = null;
    // Запуски интеграций кончаются вместе со встречей — и до неё: наблюдатели узнают о них раньше,
    // чем о конце самой встречи.
    syncRuns(room);
    for (var observer : observers) observer.closed(room, reason, room.closedAt);
  }

  /**
   * Владелец сервера завершает встречу со страницы «Активность» (E10-B): то же, что «Завершить для
   * всех» у ведущего, — гаснут кино, музыка и столы, все выходят.
   */
  @Transactional
  /**
   * Завершить встречу рычагом владельца сервера. {@code hold} — на сколько её не открыть из
   * избранного ({@link RoomState#closedByServer}); ставится и у уже завершённой встречи.
   */
  public RoomState closeByServer(String roomId, java.time.Duration hold) {
    var room = lock(roomId);
    room.closedByServer = now() + hold.toMillis();
    if (room.closedAt != null) {
      rooms.save(room, now());
      return room;
    }
    close(room, "server");
    emit(room, "room.changed", EventPayload.changed());
    rooms.save(room, now());
    events.publishEvent(new RoomChanged(room.id));
    return room;
  }

  /**
   * Конверты, карточки и журнал шифрованной встречи её не переживают (Р-202): ключи к ним были
   * только в памяти страниц, и хранить то, чего уже не прочесть, незачем. Комната живёт дольше
   * встречи — сохранённую и закреплённую за беседой открывают заново, — и всё это копилось бы в
   * ней.
   *
   * <p>Журнал — потому что в его событиях лежат те же конверты и карточки. Зовут до последнего
   * события, и оно в журнале остаётся: кто всё получил, узнаёт о конце событием, а кто отстал —
   * снимком завершённой встречи. Сообщение, сказанное перед самым концом, до отставшего может не
   * дойти.
   */
  private void forgetSealed(RoomState room) {
    if (!room.encrypted()) return;
    erase(room, "messages", "message");
    erase(room, "e2ee_cards", "e2ee_card");
    erase(room, "room_events", "room_event");
  }

  private void erase(RoomState room, String table, String kind) {
    retention.deleted(
        kind,
        rooms.jdbc().sql("DELETE FROM " + table + " WHERE room_id=?").param(room.id).update());
  }

  private void freezeHistory(RoomState room, long endedAt) {
    for (String table : List.of("messages", "attachments"))
      rooms
          .jdbc()
          .sql(
              "UPDATE "
                  + table
                  + " SET expires_at=LEAST(COALESCE(expires_at,created_at+?),?) WHERE room_id=? AND created_at<=?")
          .params(
              config.retention().messages().toMillis(),
              endedAt + config.retention().closedHistory().toMillis(),
              room.id,
              endedAt)
          .update();
  }

  /**
   * Номера запусков интеграций — по тому, что во встрече идёт сейчас (R239, {@link
   * RoomState#runs}).
   *
   * <p>ОДНО МЕСТО НА ВСЕ НАЧАЛА И КОНЦЫ. Интеграция появляется во встрече командой, а исчезает
   * десятком путей: её убрали, встреча кончилась, зал опустел, вышел срок пустого стола, содержимое
   * ушло по сроку, бот музыки потерял связь. Всё это кончается объявлением перемены ({@link
   * #emit}), и здесь, перед ним, карта номеров сверяется с комнатой: появилось — запуск получает
   * номер и наблюдатели узнают о начале; исчезло — номер снимается с причиной «кончилось» ({@code
   * ended}). Кто знает причину точнее — человек убрал, открыли другое, — снимает номер сам ({@link
   * #endRun}) до объявления, и сюда такой запуск уже не доходит.
   *
   * <p>Бот музыки, пропавший без прощания (связь потеряна и не восстановилась, так и не вышел на
   * связь), — отказ интеграции: наблюдатели узнают и об ошибке, и о конце запуска с причиной {@code
   * error}.
   */
  private void syncRuns(RoomState room) {
    var live = room.integrations();
    if (room.runs.isEmpty() && live.isEmpty()) return;
    for (var kind : List.copyOf(room.runs.keySet())) {
      if (live.contains(kind)) continue;
      // Бот именно этого запуска — последний вошедший: прежние, давно ушедшие, не в счёт.
      boolean lost =
          room.closedAt == null
              && "music".equals(kind)
              && room.members.values().stream()
                  .filter(m -> "music".equals(m.service))
                  .reduce((earlier, later) -> later.joinedAt >= earlier.joinedAt ? later : earlier)
                  .map(m -> m.status == EXPIRED)
                  .orElse(false);
      if (lost)
        for (var observer : observers)
          observer.integrationFailed(room, kind, room.runs.get(kind), "MUSIC_BOT_LOST", now());
      endRun(room, kind, lost ? "error" : "ended");
    }
    for (var kind : live) {
      if (room.runs.containsKey(kind)) continue;
      var run = UUID.randomUUID().toString();
      room.runs.put(kind, run);
      for (var observer : observers) observer.integrationOpened(room, kind, run, now());
    }
  }

  /** Запуск интеграции {@code kind} кончился: номер снят, наблюдатели знают причину. */
  private void endRun(RoomState room, String kind, String reason) {
    var run = room.runs.remove(kind);
    if (run == null) return;
    for (var observer : observers) observer.integrationClosed(room, kind, run, reason, now());
  }

  /**
   * Встреча переехала на другой медиаузел ({@code MediaService}): наблюдатели узнают откуда, куда и
   * почему — {@code dead} или {@code manual}.
   */
  public void moved(RoomState room, String from, String to, String reason) {
    for (var observer : observers) observer.moved(room, from, to, reason, now());
  }

  public void emit(RoomState room, String type, EventPayload payload) {
    // Keep persisted view state valid after leave, timeout, removal or screen stop.
    for (var member : room.members.values()) {
      if (!member.screen || !member.mediaAllowed()) {
        member.screenId = null;
        member.screenStarted = false;
        member.firstViewer = false;
      }
      if (!member.mediaAllowed()
          || room.members.values().stream()
              .noneMatch(
                  p ->
                      p.screen
                          && p.mediaAllowed()
                          && p.screenId != null
                          && p.screenId.equals(member.viewingScreenId)))
        member.viewingScreenId = null;
    }
    syncRuns(room);
    var event = new Event(1, UUID.randomUUID().toString(), ++room.sequence, type, payload, now());
    rooms
        .jdbc()
        .sql("INSERT INTO room_events(room_id,sequence,body,expires_at) VALUES(?,?,?,?)")
        .params(room.id, event.sequence(), Json.write(event), now() + 3600000L)
        .update();
    for (var observer : observers) observer.changed(room, type, event.occurredAt());
    rooms
        .jdbc()
        .sql("DELETE FROM room_events WHERE room_id=? AND sequence<=?")
        .params(room.id, room.sequence - config.eventHistoryLimit())
        .update();
    published(room.id, event.sequence(), room.closedAt != null);
  }

  /**
   * Запомнить номер события, когда он станет виден в базе: после фиксации транзакции, а без неё —
   * сразу. Номер из откатившейся транзакции не запоминается — иначе сокеты комнаты каждую секунду
   * искали бы событие, которого нет.
   *
   * <p>У завершённой встречи ({@code closed}) запоминать нечего: её последнее событие сокеты
   * получают рассылкой ({@link RoomEventsPublished}), а отставший догонит редким проходом по базе
   * ({@link #stored}). Поэтому с концом встречи её записи из памяти уходят — номер события и
   * отметки кадров превью.
   */
  private void published(String roomId, long sequence, boolean closed) {
    Runnable remember =
        () -> {
          if (closed) forget(roomId);
          else sequences.merge(roomId, sequence, Math::max);
          events.publishEvent(new RoomEventsPublished(roomId));
        };
    if (org.springframework.transaction.support.TransactionSynchronizationManager
        .isSynchronizationActive())
      org.springframework.transaction.support.TransactionSynchronizationManager
          .registerSynchronization(
              new org.springframework.transaction.support.TransactionSynchronization() {
                @Override
                public void afterCommit() {
                  remember.run();
                }
              });
    else remember.run();
  }

  /** Встреча кончилась: что ядро держало о ней в памяти, больше не нужно. */
  private void forget(String roomId) {
    sequences.remove(roomId);
    var prefix = roomId + ":";
    previewAt.keySet().removeIf(key -> key.startsWith(prefix));
    verified.keySet().removeIf(key -> key.startsWith(prefix));
  }

  /** Сколько комнат ядро помнит в памяти: номера событий и отметки кадров превью. */
  public int remembered() {
    return sequences.size() + previewAt.size();
  }

  /**
   * Последний зафиксированный номер события комнаты, известный этому процессу, или -1. Сокет с
   * номером не меньше этого догонять нечего — базу можно не спрашивать.
   */
  public long latest(String roomId) {
    return sequences.getOrDefault(roomId, -1L);
  }

  /**
   * Последние номера событий названных комнат по журналу в базе — одним запросом на пачку, а не
   * чтением каждой комнаты. Нужен редкому проходу сокетов: событие мог записать другой экземпляр
   * ядра, и памяти этого процесса ({@link #latest}) о нём неоткуда знать. Комнаты, у которой в
   * журнале ничего нет (тишина дольше часа), в ответе нет: догонять ей нечего.
   */
  public Map<String, Long> stored(Collection<String> roomIds) {
    var latest = new HashMap<String, Long>();
    var ids = List.copyOf(roomIds);
    for (int from = 0; from < ids.size(); from += 500)
      rooms
          .jdbc()
          .sql(
              "SELECT room_id, MAX(sequence) FROM room_events WHERE room_id IN (:ids)"
                  + " GROUP BY room_id")
          .param("ids", ids.subList(from, Math.min(ids.size(), from + 500)))
          .query(
              (rs, n) -> {
                latest.put(rs.getString(1), rs.getLong(2));
                return null;
              })
          .list();
    return latest;
  }

  /**
   * Лента встречи после события {@code after} — или снимок, если досылать не с чего. Дверь чтения
   * ({@link #reader}): через неё идут {@code GET /rooms/{id}/events}, {@code resume} и каждая
   * досылка сокета событий — вышедшему из встречи беседы она не уходит, и сокет закрывается.
   */
  public Replay replay(String roomId, String credential, long after) {
    return pass(roomId).replay(credential, after);
  }

  /** Проход рассылки по встрече: комната и лента читаются один раз на все её сокеты. */
  public Pass pass(String roomId) {
    return new Pass(frame(roomId));
  }

  /**
   * Одна прочитанная комната, из которой досылают многим. Права проверяются у каждого заново
   * ({@link #reader}), и снимок, если он нужен, собирается на каждого свой; общие — только события:
   * они у всех, кого во встречу пустили, одни и те же.
   *
   * <p>Один проход — один поток.
   */
  public final class Pass {
    private final RoomFrame frame;

    /** Лента после номера: сокеты встречи почти всегда стоят на одном и том же. */
    private final Map<Long, List<Event>> feeds = new HashMap<>();

    private Pass(RoomFrame frame) {
      this.frame = frame;
    }

    /** Номер последнего события комнаты, какой она прочитана. */
    public long sequence() {
      return frame.room.sequence;
    }

    /**
     * Видит ли участник сокета жизнь встречи — для того, что рассылается мимо ленты и снимка (кадр
     * превью). Правило то же, что у них ({@link RoomService#inside}).
     */
    public boolean inside(String participantId) {
      return insideNow(frame.room, participantId);
    }

    public Replay replay(String credential, long after) {
      var room = frame.room;
      var member = reader(room, credential);
      if (!RoomService.this.inside(room, member))
        return new Replay(true, snapshotFor(frame, member), List.of());
      // Досылать нечего: события новее этой комнаты разошлёт проход, который за ними и придёт.
      if (after == room.sequence) return new Replay(false, null, List.of());
      if (after >= 0 && after < room.sequence) {
        var events = feeds.computeIfAbsent(after, this::feed);
        if (!events.isEmpty() && events.getFirst().sequence() == after + 1)
          return new Replay(false, null, events);
      }
      // Снимок собирается на того, кто его просит: общий пересылать нельзя — в нём были бы
      // чужие карты.
      return new Replay(true, snapshotFor(frame, member), List.of());
    }

    /**
     * Лента после номера — ровно до этой комнаты. Журнал читается позже комнаты, и в нём бывают
     * события новее неё: их разошлёт проход, который за ними и придёт. Иначе сокет обгонял бы
     * комнату, по которой ему отвечают.
     *
     * <p>Длинной ленты в шифрованной встрече нет ({@link #outgrown}): пустой ответ значит «досылать
     * не с чего», и вернувшийся получает снимок, как после обрезки журнала.
     */
    private List<Event> feed(long after) {
      if (frame.room.encrypted() && outgrown(after)) return List.of();
      return rooms
          .jdbc()
          .sql(
              "SELECT body FROM room_events WHERE room_id=? AND sequence>? AND sequence<=? AND"
                  + " expires_at>? ORDER BY sequence")
          .params(frame.room.id, after, frame.room.sequence, now())
          .query(String.class)
          .list()
          .stream()
          .map(e -> Json.read(e, Event.class))
          .toList();
    }

    /**
     * Весит ли лента шифрованной встречи после номера больше, чем вернувшемуся стоит слать. У
     * встречи с чатом это {@link RoomService#RETURN_BYTES}: снимок там без переписки, и последнюю
     * её страницу взять быстрее, чем длинную ленту. У встречи без чата — объём истории ({@link
     * RoomService#makeRoomFor}). Считает база — самих событий ради отказа ядро не читает.
     */
    private boolean outgrown(long after) {
      return rooms
              .jdbc()
              .sql(
                  "SELECT COALESCE(SUM(OCTET_LENGTH(body)), 0) FROM room_events WHERE room_id=?"
                      + " AND sequence>? AND sequence<=? AND expires_at>?")
              .params(frame.room.id, after, frame.room.sequence, now())
              .query(Long.class)
              .single()
          > (frame.room.sealedChat() ? RETURN_BYTES : config.chat().roomHistoryBytes());
    }
  }

  /** Сколько байт ленты получает вернувшийся во встречу с чатом конвертами; больше — снимок. */
  private static final int RETURN_BYTES = 256 * 1024;

  /** Есть ли уже расписка этого действия — повтор принятого запроса, а не новый. */
  private boolean receipted(String scope, UUID commandId) {
    return rooms
            .jdbc()
            .sql(
                "SELECT COUNT(*) FROM command_receipts WHERE scope=? AND command_id=? AND"
                    + " expires_at>?")
            .params(scope, commandId.toString(), now())
            .query(Long.class)
            .single()
        > 0;
  }

  /**
   * Действие с распиской: первый раз выполняется и записывает ответ, повтор с тем же номером и
   * телом получает тот же ответ, с другим телом — отказ.
   *
   * <p>В ответе входа лежат пропуск и ссылка-приглашение, в отпечатке чата — его текст: с флагом
   * {@code stream.receipts-sealed} (Р-172) ответ запечатан ключом сервера и привязан к своей
   * строке, а отпечаток берётся с ключом. Раньше ответ лежал открыто, а отпечаток был простым
   * хэшем. Читаются оба вида при любом флаге: расписка живёт до суток, а выкатка идёт в две фазы.
   */
  public <T> T receipt(
      String scope, UUID commandId, Object request, Class<T> type, Supplier<T> action) {
    var body = Json.write(request);
    var plain = Secrets.hash(body);
    var keyed = secrets.derive("receipt:" + body);
    var row = scope + ":" + commandId;
    var prior =
        rooms
            .jdbc()
            .sql(
                "SELECT fingerprint,response FROM command_receipts WHERE scope=? AND command_id=? AND expires_at>?")
            .params(scope, commandId.toString(), now())
            .query((rs, n) -> new String[] {rs.getString(1), rs.getString(2)})
            .optional();
    if (prior.isPresent()) {
      var fingerprint = prior.get()[0];
      if (!Secrets.equal(fingerprint, plain) && !Secrets.equal(fingerprint, keyed))
        throw Problem.conflict("COMMAND_REUSED", "Это действие уже выполнено");
      var saved = prior.get()[1];
      return Json.read(Secrets.sealed(saved) ? secrets.open("receipt", row, saved) : saved, type);
    }
    var response = action.get();
    var answer = Json.write(response);
    boolean seal = config.receiptsSealed();
    String roomId =
        response instanceof Admission admission
            ? admission.roomId()
            : Arrays.stream(scope.split(":"))
                .filter(s -> s.matches("[0-9a-f-]{36}"))
                .findFirst()
                .orElse(null);
    rooms
        .jdbc()
        .sql(
            "INSERT INTO command_receipts(scope,command_id,fingerprint,response,expires_at,room_id) VALUES(?,?,?,?,?,?)")
        .params(
            scope,
            commandId.toString(),
            seal ? keyed : plain,
            seal ? secrets.seal("receipt", row, answer) : answer,
            now() + config.retention().messages().toMillis(),
            roomId)
        .update();
    return response;
  }
}
