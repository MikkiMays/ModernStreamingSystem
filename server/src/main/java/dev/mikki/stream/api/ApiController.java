package dev.mikki.stream.api;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.Identity;
import dev.mikki.stream.access.ProofOfWork;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.access.ServerAccess;
import dev.mikki.stream.application.CommandDispatcher;
import dev.mikki.stream.attachment.AttachmentService;
import dev.mikki.stream.config.Level;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.*;
import dev.mikki.stream.room.*;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/v1")
public class ApiController {
  /** Задач «не бот» с одного адреса в минуту. */
  static final int PROOFS_PER_ADDRESS = 60;

  public record Capabilities(
      int maxParticipants,
      int maxScreens,
      int recoverySeconds,
      long fileMaxBytes,
      long roomMaxBytes,
      List<Integer> resolutions,
      List<Integer> frameRates,
      boolean admissionOpen,
      String region,
      // What the connect screen needs before it may ask for anything: how this server calls
      // itself, and whether it will want a password.
      String name,
      boolean passwordRequired,
      // Правила качества видео: сервер задаёт, клиент исполняет (П2). `resolutions` и
      // `frameRates` выше — список допустимого, выведенный из потолка; здесь — умолчание, сам
      // потолок и окно разгона.
      QualityRules quality,
      // Сколько встреч профиль устройства хранит в избранном (T06, П3): интерфейс пишет «N из
      // этого числа», не зашивая его. Сколько людей во встрече — `maxParticipants` выше, без ботов.
      int favoritesMax,
      // Сервер обновляется (дренаж перед выкаткой, W1b): `admissionOpen` при этом тоже false, а
      // главная говорит почему — «попробуйте через 2 минуты», не «недоступно на этом сервере».
      boolean maintenance,
      // Окно технических работ (R194): идёт — клиент показывает страницу работ; заранее — только
      // данные, пока нигде не показаны. Окна нет — поля нет.
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          MaintenanceWindows.MaintenanceNotice maintenanceWindow,
      // Медиаузлы, принимающие встречи (R195), узел управления — первым: клиент меряет путь до
      // каждого
      // (`probeUrl/api/v1/ping`, STUN к `stun`) и присылает лучший в `preferredNode`. Один узел —
      // мерить нечего.
      List<MediaNodeInfo> nodes,
      // Шифрованные встречи (Р-176): `off`, `optin`, `default` или `required` — предлагать ли их
      // при создании. Режим самой встречи — в её снимке.
      String e2ee,
      // Будет ли у новой шифрованной встречи чат (Р-202) — для слов на экране создания.
      boolean e2eeChat,
      // Принимает ли сервер файлы в чате шифрованной встречи (Р-208).
      boolean e2eeFiles,
      // Что делать с файлом, который может запустить программу: `warn`, `block` или `allow`. В
      // шифрованной встрече имени файла ядро не знает, и решает страница.
      String executableAttachments) {}

  public record MediaNodeInfo(
      String id,
      Map<String, String> title,
      String rtcUrl,
      String probeUrl,
      String stun,
      boolean control,
      /** Страна узла (ISO 3166-1 alpha-2) для флага; реестр без страны — поля нет. */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String country) {}

  public record QualityRules(
      @com.fasterxml.jackson.annotation.JsonProperty("default") Level initial,
      Level ceiling,
      long settleMs,
      /**
       * Устарело (R08): камера показу больше не уступает, клиент поле игнорирует — всегда false.
       */
      boolean cameraYieldsToScreen,
      /**
       * Чья камера публикуется слоями (медиа-волна 2): {@code chromium}, {@code safari}, {@code
       * firefox}, {@code mobile}, {@code telegram}; {@code windows} — VP9/AV1 по rid клиенту
       * Windows (его H.264 слоями всегда, Р-36).
       */
      List<String> cameraLayers) {}

  public record Screen(@NotNull UUID commandId, boolean enabled) {}

  private final RoomService rooms;
  private final MediaService media;
  private final CommandDispatcher commands;
  private final AttachmentService files;
  private final StreamProperties config;
  private final RateLimits limits;
  private final ServerAccess access;
  private final Secrets secrets;
  private final ClientAddress address;
  private final Identity identity;
  private final ProofOfWork proofs;
  private final Entries entries;
  private final dev.mikki.stream.activity.Audit audit;
  private final dev.mikki.stream.access.UploadQuota uploads;
  private final dev.mikki.stream.activity.ClientQuality quality;
  private final dev.mikki.stream.room.Maintenance maintenance;
  private final dev.mikki.stream.nodes.MediaNodes nodes;

  /** Итог звонка — один на вход во встречу: второй с того же входа — отказ «слишком часто». */
  private static final dev.mikki.stream.config.Rate ONE_REPORT =
      new dev.mikki.stream.config.Rate(1, java.time.Duration.ofDays(1));

  public ApiController(
      RoomService rooms,
      MediaService media,
      CommandDispatcher commands,
      AttachmentService files,
      StreamProperties config,
      RateLimits limits,
      ServerAccess access,
      Secrets secrets,
      ClientAddress address,
      Identity identity,
      ProofOfWork proofs,
      Entries entries,
      dev.mikki.stream.activity.Audit audit,
      dev.mikki.stream.access.UploadQuota uploads,
      dev.mikki.stream.activity.ClientQuality quality,
      dev.mikki.stream.room.Maintenance maintenance,
      dev.mikki.stream.nodes.MediaNodes nodes) {
    this.nodes = nodes;
    this.maintenance = maintenance;
    this.rooms = rooms;
    this.media = media;
    this.commands = commands;
    this.files = files;
    this.config = config;
    this.limits = limits;
    this.access = access;
    this.secrets = secrets;
    this.address = address;
    this.identity = identity;
    this.proofs = proofs;
    this.entries = entries;
    this.audit = audit;
    this.uploads = uploads;
    this.quality = quality;
  }

  @GetMapping("/ping")
  public Map<String, Long> ping() {
    return Map.of("serverTime", System.currentTimeMillis());
  }

  @GetMapping("/capabilities")
  public Capabilities capabilities() {
    var quality = config.media().quality();
    return new Capabilities(
        config.maxParticipants(),
        config.maxScreens(),
        config.recoverySeconds(),
        config.fileMaxBytes(),
        config.roomMaxBytes(),
        Level.RESOLUTIONS.stream().filter(r -> r <= quality.ceiling().resolution()).toList(),
        Level.FRAME_RATES.stream().filter(f -> f <= quality.ceiling().fps()).toList(),
        // На время обслуживания (дренаж перед выкаткой) главная не предлагает создать встречу.
        config.admissionOpen() && !maintenance.on(),
        "Europe",
        access.name(),
        access.required(),
        new QualityRules(
            quality.initial(),
            quality.ceiling(),
            quality.settle().toMillis(),
            quality.cameraYieldsToScreen(),
            quality.cameraLayersOrNone()),
        config.favorites().maxSaved(),
        maintenance.on(),
        maintenance.notice(),
        nodes.available().stream()
            .map(
                n ->
                    new MediaNodeInfo(
                        n.id(),
                        n.title(),
                        n.rtcUrl(),
                        n.probeUrl(),
                        n.stun(),
                        n.control(),
                        n.country()))
            .toList(),
        config.e2ee().wire(),
        config.e2eeChat() == StreamProperties.E2eeChat.ON,
        config.sealedFiles(),
        config.chat().executableAttachments().name().toLowerCase(java.util.Locale.ROOT));
  }

  /*
   Четыре двери во встречу ниже (и пятая — `/favorites/{id}/join`) передают ядру, кто входит:
   профиль устройства из `X-Cord-Profile`, встречу из `X-Cord-Leave`, если человек согласился её
   покинуть (T52), ключ адреса для пределов антибота (E11) и умения клиента из `X-Cord-Caps`
   (Р-176). Тела запросов от этого не меняются.
  */

  /**
   * Задача «не бот» на действие {@code create}, {@code code} (E11-B, {@link ProofOfWork}) или
   * {@code support} — форма «Помощи» (E13).
   *
   * <p>Браузер просит её, как только открыта форма, и решает в фоне — к нажатию ответ готов. Задача
   * дорожает вчетверо, если адрес уже выбрал половину своего предела, и ввосьмеро, пока включён
   * «щит». При {@code human-check: off} ответ пустой ({@code 204}), и браузер ничего не решает.
   */
  @GetMapping("/proof")
  public ResponseEntity<ProofOfWork.Challenge> proof(
      @RequestParam("for") String action, HttpServletRequest http) {
    if (!action.equals("create") && !action.equals("code") && !action.equals("support"))
      throw new IllegalArgumentException("Unknown proof action");
    var abuse = config.abuse();
    if (abuse.humanCheck() == StreamProperties.Abuse.HumanCheck.OFF)
      return ResponseEntity.noContent().build();
    var key = address.of(http);
    limits.address("proof-issue:" + key, PROOFS_PER_ADDRESS);
    var pressure =
        switch (action) {
          case "create" ->
              limits.count("rooms:ip:" + key, abuse.perIp().roomsCreated()) * 2
                  >= abuse.perIp().roomsCreated().count();
          case "code" ->
              limits.count("code-miss:" + key, abuse.perIp().codeMisses()) * 2
                  >= abuse.perIp().codeMisses().count();
          default -> false;
        };
    long cost = (long) abuse.proofCost() * (rooms.shielded() ? 8 : 1) * (pressure ? 4 : 1);
    return ResponseEntity.ok(proofs.issue(action, key, cost));
  }

  /** Кто входит — с ключом адреса; людская проверка «не бот» — для всех, кроме наших служб. */
  private Entrant entrant(HttpServletRequest http, String proofFor) {
    var key = address.of(http);
    var abuse = config.abuse().perIp();
    var service = address.service(http);
    if (proofFor != null) {
      limits.address(
          (proofFor.equals("code") ? "code-admission:" : "admission:") + key,
          proofFor.equals("code") ? abuse.codeJoins() : abuse.admissions());
      if (!service && config.abuse().humanCheck() != StreamProperties.Abuse.HumanCheck.OFF)
        proofs.verify(http.getHeader(ProofOfWork.HEADER), proofFor, key);
    } else limits.address("admission:" + key, abuse.admissions());
    return identity.entrant(http).from(address.entrant(http)).able(ClientCaps.of(http));
  }

  @PostMapping("/rooms")
  public Contracts.Admission create(
      @Valid @RequestBody Contracts.Create request, HttpServletRequest http) {
    return entries.admit("create", http, () -> rooms.create(request, entrant(http, "create")));
  }

  @PostMapping("/rooms/{id}/join")
  public Contracts.Admission join(
      @PathVariable UUID id, @Valid @RequestBody Contracts.Join request, HttpServletRequest http) {
    return entries.admit(
        "link", http, id, () -> rooms.join(id.toString(), request, entrant(http, null)));
  }

  @GetMapping("/rooms/{id}")
  public Contracts.Snapshot snapshot(
      @PathVariable UUID id, @RequestHeader("Authorization") String credential) {
    return rooms.snapshot(id.toString(), credential);
  }

  /**
   * История игр этой беседы: чем кончилась каждая.
   *
   * <p>Отдельная ручка, а не поле снимка: итоги десяти игр — это килобайты таблиц, и пересылать их
   * на каждое чужое повышение незачем. Спрашивают их тогда, когда открывают историю.
   */
  @GetMapping("/rooms/{id}/games")
  public List<dev.mikki.stream.game.GameSummary> games(
      @PathVariable UUID id, @RequestHeader("Authorization") String credential) {
    return rooms.games(id.toString(), credential);
  }

  /** То же самое для дурака: итоги партий этой беседы вместе со счётом вечера. */
  @GetMapping("/rooms/{id}/durak-games")
  public List<dev.mikki.stream.game.DurakSummary> durakGames(
      @PathVariable UUID id, @RequestHeader("Authorization") String credential) {
    return rooms.durakGames(id.toString(), credential);
  }

  /**
   * Переписка встречи страницами, от новых к старым (Р-202). {@code before} — указатель {@code
   * older} прежней страницы; без него — самые новые. На странице не больше {@code limit} сообщений
   * и не больше {@link RoomService#PAGE_BYTES} содержимого, но хотя бы одно.
   */
  @GetMapping("/rooms/{id}/messages")
  public Contracts.MessagePage messages(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @RequestParam(required = false) String before,
      @RequestParam(defaultValue = "" + RoomService.PAGE_MESSAGES) int limit) {
    if (limit < 1 || limit > RoomService.PAGE_MESSAGES) throw new IllegalArgumentException("limit");
    return rooms.messages(id.toString(), credential, before, limit);
  }

  @PostMapping("/rooms/join-by-code")
  public Contracts.Admission joinCode(
      @Valid @RequestBody Contracts.JoinCode request, HttpServletRequest http) {
    return entries.admit("code", http, () -> rooms.joinCode(request, entrant(http, "code")));
  }

  /**
   * Недавние встречи главной (R148): идут ли они и сколько в них людей — не больше двадцати за раз
   * и тридцати запросов в минуту с адреса. Главная спрашивает при открытии и раз в 30 с.
   */
  @PostMapping("/rooms/presence")
  public List<Contracts.Presence> presence(
      @Valid @RequestBody Contracts.PresenceQuery query, HttpServletRequest http) {
    limits.address("presence:" + address.of(http), 30);
    return rooms.presence(query.rooms());
  }

  @PostMapping("/rooms/{id}/rejoin")
  public Contracts.Admission rejoin(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody Contracts.Rejoin request,
      HttpServletRequest http) {
    return entries.admit(
        "rejoin",
        http,
        id,
        () -> rooms.rejoin(id.toString(), credential, request, entrant(http, null)));
  }

  @GetMapping("/rooms/{id}/events")
  public Contracts.Replay replay(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @RequestParam(defaultValue = "-1") long after) {
    return rooms.replay(id.toString(), credential, after);
  }

  @PostMapping("/rooms/{id}/resume")
  public Contracts.Replay resume(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody Contracts.Resume request) {
    var room = rooms.read(id.toString());
    var member = rooms.authenticate(room, credential);
    rooms.requireActive(room, member);
    return rooms.replay(room.id, credential, request.after());
  }

  /**
   * Карточки участников шифрованной встречи: тех, кто сейчас в ней и у двери, или названных {@code
   * ids} — от одного до 64 номеров строк через запятую.
   */
  @GetMapping("/rooms/{id}/e2ee/cards")
  public Contracts.E2eeCards cards(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @RequestParam(required = false) List<String> ids) {
    if (ids != null
        && (ids.isEmpty()
            || ids.size() > 64
            || !ids.stream().allMatch(one -> one.matches(Contracts.MEMBER_ID))))
      throw new IllegalArgumentException("ids");
    return rooms.cards(id.toString(), credential, ids);
  }

  @PostMapping("/rooms/{id}/commands")
  public Contracts.Ack command(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody Contracts.Command command,
      HttpServletRequest http) {
    limits.command(credential, command.type(), command.option(), command.only());
    return commands.execute(id.toString(), credential, command, address.entrant(http));
  }

  /**
   * Итог звонка от браузера ({@code docs/observability.md} §15): оборот, потери, джиттер, битрейт
   * приёма, замирания, путь и кодек — числами и словами из перечислений, в строку встречи. Пропуск
   * — участника, как у остальных дверей комнаты; годится и после выхода (итог шлют, уходя). Один
   * итог на вход и не больше тридцати в минуту с адреса.
   */
  @PostMapping("/rooms/{id}/client-report")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  public void clientReport(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody dev.mikki.stream.activity.ClientQuality.Report report,
      HttpServletRequest http) {
    limits.address("client-report-ip:" + address.of(http), 30);
    var room = rooms.read(id.toString());
    var member = rooms.authenticate(room, credential);
    limits.member("client-report:" + room.id + ":" + member.id, ONE_REPORT);
    quality.record(room, member, report, dev.mikki.stream.activity.ClientKind.of(http).client());
  }

  @PostMapping("/rooms/{id}/media/token")
  public Contracts.MediaToken token(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      HttpServletRequest http) {
    limits.member("token:" + Secrets.hash(credential), 60);
    return media.token(id.toString(), credential, ClientCaps.of(http));
  }

  /** Перевести встречу на другой узел — создатель, из «Настройки → Сервер» (R200 §3.5). */
  @PostMapping("/rooms/{id}/media/move")
  public Contracts.Ack moveMedia(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody Contracts.MediaMove move) {
    return media.move(id.toString(), credential, move.commandId(), move.to());
  }

  @PostMapping("/rooms/{id}/media/screen")
  public Contracts.Ack screen(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody Screen screen) {
    return media.screen(id.toString(), credential, screen.commandId(), screen.enabled());
  }

  @GetMapping("/rooms/{id}/attachments")
  public List<AttachmentService.Attachment> files(
      @PathVariable UUID id, @RequestHeader("Authorization") String credential) {
    return files.list(id.toString(), credential);
  }

  /** Крупнее этого резерв файла пишется в журнал: размер и класс, без имени (A10). */
  private static final long LARGE_UPLOAD = 10L * 1024 * 1024;

  /**
   * Резерв файла. Сверх пределов на файл, встречу и сервер — квота на адрес за срок (A10): один
   * адрес не держит больше {@code per-ip.uploads} и больше пятой части {@code total-max-bytes}.
   * Сверка до резерва, засчитывание — после удачи: отказ квоту не тратит. Наши службы квоты не
   * знают.
   */
  @PostMapping("/rooms/{id}/attachments")
  public AttachmentService.Attachment reserve(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      @Valid @RequestBody AttachmentService.Reserve request,
      HttpServletRequest http) {
    var key = address.entrant(http);
    if (key != null) limits.address("file-ip:" + key, 60);
    limits.member("file:" + Secrets.hash(credential), 30);
    uploads.check(key, request.size());
    var reserved = files.reserve(id.toString(), credential, request);
    uploads.count(key, request.size());
    if (request.size() >= LARGE_UPLOAD)
      audit.record(
          dev.mikki.stream.activity.Audit.Entry.of("attachment.reserved")
              .room(reserved.roomId(), null)
              .actor("participant", reserved.ownerId(), null)
              .target(reserved.id())
              .from(secrets.address(key), null)
              .ip(address.ip(http))
              .detail("bytes", request.size())
              .detail("executable", reserved.executable() ? true : null));
    return reserved;
  }

  /** Отмена загрузки — под теми же пределами, что её резерв: адрес, затем пропуск. */
  @DeleteMapping("/attachments/{id}")
  public void cancel(
      @PathVariable UUID id,
      @RequestHeader("Authorization") String credential,
      HttpServletRequest http) {
    var key = address.entrant(http);
    if (key != null) limits.address("file-ip:" + key, 60);
    limits.member("file:" + Secrets.hash(credential), 30);
    files.cancel(id.toString(), credential);
  }

  @GetMapping("/attachments/{id}/content")
  public ResponseEntity<FileSystemResource> download(
      @PathVariable UUID id, @RequestHeader("Authorization") String credential) {
    var file = files.download(id.toString(), credential);
    var disposition = ContentDisposition.attachment();
    // Файл шифрованной встречи безымянный: имя страница берёт из сообщения чата (Р-208).
    if (!file.name().isEmpty()) disposition.filename(file.name(), StandardCharsets.UTF_8);
    return ResponseEntity.ok()
        .contentType(MediaType.APPLICATION_OCTET_STREAM)
        .contentLength(file.size())
        .header(HttpHeaders.CONTENT_DISPOSITION, disposition.build().toString())
        .header("X-Content-Type-Options", "nosniff")
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .body(new FileSystemResource(files.path(id.toString())));
  }
}
