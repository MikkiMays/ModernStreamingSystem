package dev.mikki.stream.api;

import dev.mikki.stream.access.Blocks;
import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.Identity;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.room.Contracts;
import dev.mikki.stream.room.RoomService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

/**
 * Служба Telegram: встречи бесед (spec §10). Наружу не публикуется: {@link RequestGuard} пускает на
 * {@code /internal/telegram/*} только ключ службы. Секрет шлюза, который открывает соседний {@link
 * ServiceController}, здесь не в счёт (SEC-005): шлюз ставит его на каждый запрос браузера, а за
 * этими дверями — вход любой личностью.
 *
 * <p>ГОСТЬ (шаг 4б). Человек не из беседы входит по пропуску, который выдал её участник: пропуск
 * хранит и проверяет служба, а ядру называет личность, заведённую этому пропуску, — дальше всё, как
 * у входа личностью, только пометка участника — «гость», а организатором он не становится никогда.
 *
 * <p>ВХОД ЛИЧНОСТЬЮ. Личность — постоянный случайный номер человека для Cord, который заводит и
 * хранит служба (spec §5); ядро держит только её хэш и по нему помнит участника каждой встречи. Хэш
 * стоит на месте профиля устройства ({@code Entrant.profileHash}): одна встреча на личность (T52),
 * пределы и «кто создал» работают по нему, как по профилю. Адрес человека служба передаёт в {@code
 * X-Real-IP} — с ключом службы ядро ему верит ({@link ClientAddress}), и пределы и блоки адреса
 * стоят у этой двери, как у остальных. Сама личность и пропуск в журнал не попадают.
 *
 * <p>ПОЛКА АККАУНТА (шаг 6). Человек вошёл на сайте через Telegram — вход проверяет служба, ядро о
 * нём не знает. Ей оно отвечает четырьмя дверями: связать личность с участником по его пропуску
 * комнаты (звезда), снять связь («Убрать из аккаунта»), перенести избранное профиля устройства и
 * сказать, что с встречами полки. Право войти во встречу с полки — та же строка «встреча + личность
 * → участник», по которой входят люди беседы.
 */
@RestController
@RequestMapping("/internal/telegram")
public class TelegramController {
  /**
   * Флаги встречи беседы. Оба обязательны: пропущенный «закреплена» не должен молча снять закреп —
   * откреплённую встречу уборка удаляет по обычному сроку.
   */
  public record RoomFlags(@NotNull Boolean placeLocked, @NotNull Boolean pinned) {}

  /**
   * Название встречи беседы — название беседы или темы, к которой она привязана: ≤ 80 знаков, как
   * при создании. Служба сама приводит имя места к этому виду.
   */
  public record RoomTitle(@NotBlank @Size(max = 80) String title) {
    /** Без названия: это имя беседы или темы, а запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "RoomTitle[]";
    }
  }

  /** Личность: 32 случайных байта службы в base64url без дополнения. */
  static final String IDENTITY = "[A-Za-z0-9_-]{43}";

  /**
   * Аватарка человека Telegram: путь картинки, которую служба скопировала и отдаёт со своего
   * домена, — ключ в 22 знака base64url. Только этот образец, целиком: аватарку видят все во
   * встрече, и адрес, куда пойдут их браузеры, не может быть чужим — ни схемы, ни хоста, ни выхода
   * из каталога, ни строки запроса. Картинку data URI здесь не принимают: её ставит сам участник
   * командой {@code profile.avatar}.
   */
  static final String AVATAR = RoomService.Look.SERVICE_AVATAR;

  /**
   * Создать встречу беседы (§7.3): название ≤ 80 знаков, имя админа ≤ 40. {@code leave} — встреча,
   * из которой человек согласился выйти ({@code 409 ALREADY_IN_MEETING}), как {@code X-Cord-Leave}.
   * {@code avatar} — путь фото человека ({@link #AVATAR}); нет поля — фото нет.
   */
  public record IdentityCreate(
      @NotNull UUID commandId,
      @NotNull @Pattern(regexp = IDENTITY) String identity,
      @NotBlank @Size(max = 80) String title,
      @NotBlank @Size(max = 40) String name,
      UUID leave,
      @Pattern(regexp = AVATAR) String avatar) {
    /** Без личности и без пути картинки: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "IdentityCreate[commandId=" + commandId + "]";
    }
  }

  /**
   * Войти во встречу личностью (§7.2). {@code admit} — служба ручается членством в беседе места:
   * незнакомая личность входит новым участником сразу, без лобби; без него — только та, что уже
   * связана с участником этой встречи (вход с полки аккаунта, шаг 6), и только в обычную встречу:
   * встречу, закрытую местом, без ручательства не открывает и связанная — {@code 403
   * TELEGRAM_ONLY}. {@code avatar} — путь фото человека ({@link #AVATAR}) на этот вход: нет поля —
   * фото нет, и прежняя картинка участника снимается.
   */
  public record IdentityEnter(
      @NotNull UUID commandId,
      @NotNull @Pattern(regexp = IDENTITY) String identity,
      @NotBlank @Size(max = 40) String name,
      UUID leave,
      boolean admit,
      @Pattern(regexp = AVATAR) String avatar) {
    @Override
    public String toString() {
      return "IdentityEnter[commandId=" + commandId + ", admit=" + admit + "]";
    }
  }

  /**
   * Встречи мест, о которых спрашивает хаб Mini App: не больше ста за раз — служба режет свой
   * список на такие пачки. Сто первая — отказ, а не молчаливый обрез: ответ идёт в порядке запроса.
   */
  public record PresenceAsk(@NotNull @Size(max = 100) List<@NotNull UUID> rooms) {}

  /** «Удалить мои данные»: личность, которую ядру пора забыть. */
  public record IdentityForget(@NotNull @Pattern(regexp = IDENTITY) String identity) {
    /** Без личности: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "IdentityForget[]";
    }
  }

  /**
   * Вопрос службы о встрече пропуском комнаты (шаг 4б): {@code credential} — пропуск, который
   * человек предъявил панели «Подключить Telegram»; {@code identity} — личность привязавшего, если
   * служба её знает: ответ скажет, входит ли она организатором. Тем же телом приходит и обратное
   * «Это я» — ему личность не нужна.
   */
  public record OwnerAsk(
      @NotBlank @Size(max = 512) String credential, @Pattern(regexp = IDENTITY) String identity) {
    /** Без пропуска и личности: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "OwnerAsk[]";
    }
  }

  /** «Это я» (шаг 4б): пропуск комнаты создателя и личность привязавшего — обе обязательны. */
  public record HostLink(
      @NotBlank @Size(max = 512) String credential,
      @NotNull @Pattern(regexp = IDENTITY) String identity) {
    /** Без пропуска и личности: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "HostLink[]";
    }
  }

  /**
   * Гость входит по пропуску (шаг 4б): {@code identity} — личность, которую служба завела этому
   * пропуску (по ней гость возвращается и по ней его отзывают, {@link IdentityForget}); {@code
   * name} — как гость назвался, ≤ 40 знаков; {@code invitedBy} — имя выдавшего пропуск, ≤ 40
   * знаков, или нет поля — подписи «кто пригласил» нет; {@code leave} — встреча, из которой гость
   * согласился выйти; {@code enteredAt} — мс первого удачного входа по этому пропуску (его помнит
   * служба), нет поля — это первый вход.
   */
  public record GuestEnter(
      @NotNull UUID commandId,
      @NotNull @Pattern(regexp = IDENTITY) String identity,
      @NotBlank @Size(max = 40) String name,
      @Size(max = 40) String invitedBy,
      UUID leave,
      @PositiveOrZero Long enteredAt) {
    /** Без личности и без имён: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "GuestEnter[commandId=" + commandId + ", returning=" + (enteredAt != null) + "]";
    }
  }

  /** Секрет профиля устройства — как в {@code X-Cord-Profile}: 43 знака base64url. */
  static final String PROFILE = "[A-Za-z0-9_-]{43}";

  /** Записей полки аккаунта с одного адреса в минуту — как у избранного: за NAT бывает офис. */
  static final int SHELF_PER_ADDRESS = 120;

  /** Записей полки аккаунта одной личности в минуту — как у избранного на профиль. */
  static final int SHELF_PER_IDENTITY = 60;

  /**
   * Звезда вошедшего в аккаунт (шаг 6): {@code identity} — личность человека, {@code credential} —
   * пропуск комнаты, с которым он сидит во встрече (его прислал браузер, служба передаёт и не
   * хранит); {@code avatar} — путь его фото ({@link #AVATAR}), нет поля — фото нет.
   */
  public record IdentityLink(
      @NotNull @Pattern(regexp = IDENTITY) String identity,
      @NotBlank @Size(max = 512) String credential,
      @Pattern(regexp = AVATAR) String avatar) {
    /** Без личности, пропуска и пути картинки: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "IdentityLink[]";
    }
  }

  /** «Убрать из аккаунта» (шаг 6): личность, которую пора отвязать от участника встречи. */
  public record IdentityUnlink(@NotNull @Pattern(regexp = IDENTITY) String identity) {
    /** Без личности: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "IdentityUnlink[]";
    }
  }

  /**
   * Перенос полки устройства в аккаунт (шаг 6): {@code identity} — личность человека, {@code
   * profile} — секрет профиля устройства ({@link #PROFILE}), который он предъявил службе (служба
   * передаёт и не хранит); {@code avatar} — путь его фото, как у {@link IdentityLink}.
   */
  public record IdentityImport(
      @NotNull @Pattern(regexp = IDENTITY) String identity,
      @NotNull @Pattern(regexp = PROFILE) String profile,
      @Pattern(regexp = AVATAR) String avatar) {
    /** Без личности, секрета профиля и пути картинки: запись могут напечатать журнал. */
    @Override
    public String toString() {
      return "IdentityImport[]";
    }
  }

  /**
   * Встречи полки аккаунта, о которых спрашивает служба (шаг 6): не больше ста за раз, как у {@link
   * PresenceAsk}, — сто первая — отказ, а не молчаливый обрез: ответ идёт в порядке запроса.
   */
  public record ShelfAsk(
      @NotNull @Pattern(regexp = IDENTITY) String identity,
      @NotNull @Size(max = 100) List<@NotNull UUID> rooms) {
    /** Без личности и номеров встреч: запись могут напечатать журнал или отладка. */
    @Override
    public String toString() {
      return "ShelfAsk[rooms=" + (rooms == null ? 0 : rooms.size()) + "]";
    }
  }

  private final RoomService rooms;
  private final Entries entries;
  private final ClientAddress address;
  private final RateLimits limits;
  private final Blocks blocks;
  private final StreamProperties config;

  public TelegramController(
      RoomService rooms,
      Entries entries,
      ClientAddress address,
      RateLimits limits,
      Blocks blocks,
      StreamProperties config) {
    this.rooms = rooms;
    this.entries = entries;
    this.address = address;
    this.limits = limits;
    this.blocks = blocks;
    this.config = config;
  }

  /** «Закрыта местом» и «закреплена»: служба ставит их при привязке места и снимает при отвязке. */
  @PutMapping("/rooms/{roomId}/flags")
  public ResponseEntity<Void> flags(
      @PathVariable UUID roomId, @Valid @RequestBody RoomFlags flags) {
    rooms.telegramFlags(roomId.toString(), flags.placeLocked(), flags.pinned());
    return ResponseEntity.noContent().build();
  }

  /**
   * Название встречи беседы задаёт место: служба присылает имя беседы или темы, когда встречу
   * открывают из неё, — и больше название не меняет никто ({@code 409 TITLE_LOCKED} у {@code PUT
   * /api/v1/rooms/{id}/settings}). Повтор того же названия ничего не делает; завершённая встреча от
   * нового названия не открывается.
   */
  @PutMapping("/rooms/{roomId}/title")
  public ResponseEntity<Void> title(
      @PathVariable UUID roomId, @Valid @RequestBody RoomTitle title) {
    rooms.telegramTitle(roomId.toString(), title.title());
    return ResponseEntity.noContent().build();
  }

  /**
   * Админ создаёт встречу места: без лобби, закрытую местом и закреплённую, с личностью админа как
   * создателем. Ответ — как у {@code POST /api/v1/rooms}. Имена ручек — свои: springdoc делает из
   * них {@code operationId} и на совпадение с соседними переименовал бы и открытые ({@code
   * create}).
   */
  @PostMapping("/rooms")
  public Contracts.Admission createForPlace(
      @Valid @RequestBody IdentityCreate request, HttpServletRequest http) {
    var identity = identityHash(request.identity());
    return entries.admit(
        "create",
        http,
        identity,
        () ->
            rooms.createByIdentity(
                new Contracts.Create(request.commandId(), request.title(), request.name(), false),
                new RoomService.Look("telegram", request.avatar()),
                entrant(
                    http,
                    identity,
                    request.leave(),
                    rooms.identityCreated(identity, request.commandId()))));
  }

  /** Человек беседы входит во встречу места — тем же участником, что раньше, или новым. */
  @PostMapping("/rooms/{roomId}/enter")
  public Contracts.Admission enterByIdentity(
      @PathVariable UUID roomId,
      @Valid @RequestBody IdentityEnter request,
      HttpServletRequest http) {
    var identity = identityHash(request.identity());
    return entries.admit(
        "telegram",
        http,
        identity,
        roomId,
        () ->
            rooms.enterByIdentity(
                roomId.toString(),
                new Contracts.Rejoin(request.commandId(), request.name()),
                request.admit(),
                new RoomService.Look("telegram", request.avatar()),
                entrant(
                    http,
                    identity,
                    request.leave(),
                    rooms.identityEntered(roomId.toString(), identity, request.commandId()))));
  }

  /**
   * Гость беседы входит во встречу места по пропуску (шаг 4б): пропуск выдала и проверила служба,
   * ядру она называет личность гостя, его имя, кто пригласил и когда он впервые вошёл. Вход —
   * сразу, без лобби, с пометкой гостя; своя дверь в журнале участников и в статистике — {@code
   * guest}. Отказы пропуска: {@code 409 GUEST_MEETING_CLOSED} — встреча завершена, гость её не
   * открывает (пропуск цел); {@code 410 GUEST_PASS_ENDED} — пропуск погас: место сняли, встречу, в
   * которую гость вошёл, закрыли или гостя исключил ведущий. Гость входит из браузера — клиента
   * ({@code X-Cord-Client}) служба называет его, а не {@code telegram}.
   */
  @PostMapping("/rooms/{roomId}/guest")
  public Contracts.Admission enterAsGuest(
      @PathVariable UUID roomId, @Valid @RequestBody GuestEnter request, HttpServletRequest http) {
    var identity = identityHash(request.identity());
    return entries.admit(
        "guest",
        http,
        identity,
        roomId,
        () ->
            rooms.enterGuest(
                roomId.toString(),
                new Contracts.Rejoin(request.commandId(), request.name()),
                request.invitedBy(),
                request.enteredAt(),
                entrant(
                    http,
                    identity,
                    request.leave(),
                    rooms.identityEntered(roomId.toString(), identity, request.commandId()))));
  }

  /**
   * Кто сидит во встречах мест — снимком по запросу службы: хаб Mini App показывает «Сейчас идут» и
   * лица сидящих. Событий «вошёл / вышел» ядро службе не шлёт: она спрашивает, когда хаб смотрят.
   * Ответ — по строке на каждую названную встречу, в порядке запроса; встречи, которой нет, —
   * {@code gone}.
   */
  @PostMapping("/presence")
  public List<Contracts.PlacePresence> placePresence(@Valid @RequestBody PresenceAsk ask) {
    return rooms.identityPresence(ask.rooms().stream().map(UUID::toString).toList());
  }

  /**
   * «Удалить мои данные» (spec §7.10): ядро забывает личность — человек выходит из встреч, где
   * сидит, и больше ни в одной не связан с прежним участником; так же — в обычной встрече,
   * сохранённой в аккаунт (шаг 6): пропуск гаснет, пометки и картинки Telegram не остаётся, а
   * запись избранного устройства цела. Ответ {@code 204} и тогда, когда забывать нечего: служба
   * повторяет запрос, пока не получит именно его.
   */
  @PostMapping("/identities/forget")
  public ResponseEntity<Void> forgetIdentity(@Valid @RequestBody IdentityForget request) {
    rooms.forgetIdentity(identityHash(request.identity()));
    return ResponseEntity.noContent().build();
  }

  /**
   * Кто спрашивает о встрече — её создатель во встрече? (шаг 4б). Служба зовёт дверь перед кодом
   * привязки и для панели «Подключить Telegram»: пропуск комнаты — от браузера человека, а решение
   * — ядра (право {@code telegram.link}). Ответ — {@link Contracts.PlaceOwner}; отказы — как у
   * настроек встречи; встречу дверь не меняет.
   */
  @PostMapping("/rooms/{roomId}/owner")
  public Contracts.PlaceOwner roomOwner(
      @PathVariable UUID roomId, @Valid @RequestBody OwnerAsk ask) {
    return rooms.telegramOwner(
        roomId.toString(),
        ask.credential(),
        ask.identity() == null ? null : identityHash(ask.identity()));
  }

  /**
   * Кто спрашивает о встрече — сидящий в ней человек? Служба зовёт дверь перед тем, как позвать
   * беседу от его имени («Пригласить друзей»). Личность в теле не нужна; встречу дверь не меняет.
   */
  @PostMapping("/rooms/{roomId}/seat")
  public Contracts.PlaceSeat roomSeat(@PathVariable UUID roomId, @Valid @RequestBody OwnerAsk ask) {
    return rooms.telegramSeat(roomId.toString(), ask.credential());
  }

  /**
   * «Это я» (шаг 4б, Р10): создатель встречи Cord, привязанной к беседе, связывает с собой личность
   * привязавшего — дальше дверь беседы этой личностью возвращает его организатором. У встречи без
   * места и у созданной личностью — {@code 409 HOST_UNAVAILABLE}.
   */
  @PostMapping("/rooms/{roomId}/host")
  public ResponseEntity<Void> hostByIdentity(
      @PathVariable UUID roomId, @Valid @RequestBody HostLink link) {
    rooms.telegramHost(roomId.toString(), link.credential(), identityHash(link.identity()));
    return ResponseEntity.noContent().build();
  }

  /**
   * Обратное «Это я»: из Telegram организатором больше не входят. Тело — как у {@link #roomOwner}
   * (личность не нужна); снимать нечего — тоже {@code 204}.
   */
  @PostMapping("/rooms/{roomId}/unhost")
  public ResponseEntity<Void> unhostIdentity(
      @PathVariable UUID roomId, @Valid @RequestBody OwnerAsk ask) {
    rooms.telegramUnhost(roomId.toString(), ask.credential());
    return ResponseEntity.noContent().build();
  }

  /**
   * Звезда вошедшего в аккаунт (шаг 6): личность связана с участником, чей пропуск комнаты человек
   * предъявил, — дальше {@link #enterByIdentity} без ручательства возвращает его с любого
   * устройства, пока встречу не закрыли местом: личность без ручательства во встречу, закрытую
   * местом, не входит — {@code 403 TELEGRAM_ONLY} (решение 15). Ответ — встреча для полки ({@link
   * Contracts.ShelfRoom}) и завёл ли связь этот вызов ({@code created}). Отказы: чужой пропуск,
   * сменённый сеанс, ждущий в лобби, бот, гость — {@code 403}; участник уже связан с другой
   * личностью — {@code 403 LINKED_ELSEWHERE}; встреча беседы — {@code 403 TELEGRAM_ONLY}; встречи
   * нет — {@code 404}.
   */
  @PostMapping("/rooms/{roomId}/link")
  public Contracts.ShelfRoom linkIdentity(
      @PathVariable UUID roomId, @Valid @RequestBody IdentityLink link, HttpServletRequest http) {
    var identity = identityHash(link.identity());
    shelfCaller(http, identity);
    return rooms.linkByPass(
        roomId.toString(),
        identity,
        link.credential(),
        new RoomService.Look("telegram", link.avatar()));
  }

  /**
   * «Убрать из аккаунта» (шаг 6): связи личности с участником обычной встречи больше нет. Ответ
   * {@code 204} и тогда, когда снимать нечего — связи или самой встречи нет — и когда встреча
   * закрыта местом (её строки — дверь беседы): служба зовёт дверь и для отмены своей записи.
   */
  @PostMapping("/rooms/{roomId}/unlink")
  public ResponseEntity<Void> unlinkIdentity(
      @PathVariable UUID roomId, @Valid @RequestBody IdentityUnlink request) {
    rooms.unlinkIdentity(roomId.toString(), identityHash(request.identity()));
    return ResponseEntity.noContent().build();
  }

  /**
   * Перенос полки устройства в аккаунт (шаг 6): личность связывается с участником каждой записи
   * избранного профиля — по правилам звезды; что звезда не приняла бы, пропускается. Ответ —
   * встречи, в которых личность теперь связана. Избранное устройства не меняется.
   */
  @PostMapping("/identities/import")
  public List<Contracts.ShelfRoom> importShelf(
      @Valid @RequestBody IdentityImport request, HttpServletRequest http) {
    var identity = identityHash(request.identity());
    shelfCaller(http, identity);
    return rooms.importFavorites(
        identity,
        Identity.profileHash(request.profile()),
        new RoomService.Look("telegram", request.avatar()));
  }

  /**
   * Что с встречами полки аккаунта (шаг 6): по строке на каждую названную встречу, в порядке
   * запроса; встречи нет или личность в ней не связана — {@code gone}, без названия.
   */
  @PostMapping("/shelf")
  public List<Contracts.ShelfRoom> accountShelf(@Valid @RequestBody ShelfAsk ask) {
    return rooms.shelf(
        identityHash(ask.identity()), ask.rooms().stream().map(UUID::toString).toList());
  }

  /**
   * Пределы звезды и переноса — как у записей избранного ({@code FavoriteController.caller}): адрес
   * человека, если служба его назвала, затем сама личность. Обе двери идут под общим замком
   * системы, и частить ими не должен ни один адрес и ни один человек; у запроса службы без адреса
   * человека людского предела адреса нет.
   */
  private void shelfCaller(HttpServletRequest http, String identity) {
    var from = address.entrant(http);
    if (from != null) limits.address("shelf-ip:" + from, SHELF_PER_ADDRESS);
    limits.member("shelf:" + identity, SHELF_PER_IDENTITY);
  }

  /**
   * Кто входит: личность на месте профиля, адрес человека из {@code X-Real-IP} службы. Блок
   * владельца по адресу ставит {@link BlockGuard}; блок профиля — здесь: профиль этой двери в теле,
   * а не в {@code X-Cord-Profile}. Без адреса человека людского предела входов нет — иначе все люди
   * Telegram делили бы одну корзину адреса службы. Повтор уже принятого запроса ({@code repeat}: та
   * же расписка) идёт мимо блока и предела — их прошла первая попытка, а ответ ему прежний. Умения
   * — клиента человека: служба передаёт его {@code X-Cord-Caps}.
   */
  private Entrant entrant(HttpServletRequest http, String identity, UUID leave, boolean repeat) {
    var key = address.entrant(http);
    if (!repeat) {
      blocks.check(null, identity);
      if (key != null) limits.address("admission:" + key, config.abuse().perIp().admissions());
    }
    return new Entrant(identity, leave == null ? null : leave.toString(), key)
        .able(ClientCaps.of(http));
  }

  /**
   * Ядро хранит не личность, а её хэш — как хэш профиля устройства. Ту же формулу считает у себя
   * служба: по хэшам из ответа «кто сидит» ({@link #placePresence}) она находит своих людей.
   */
  public static String identityHash(String identity) {
    return Secrets.hash("identity:" + identity);
  }
}
