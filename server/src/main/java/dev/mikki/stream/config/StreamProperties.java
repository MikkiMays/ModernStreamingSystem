package dev.mikki.stream.config;

import dev.mikki.stream.room.E2eePost;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;
import org.springframework.boot.context.properties.bind.Name;
import org.springframework.validation.annotation.Validated;

@Validated
@ConfigurationProperties("stream")
public record StreamProperties(
    @NotBlank String publicUrl,
    @NotBlank String livekitUrl,
    @NotBlank String livekitInternalUrl,
    // Имя этого узла медиа (R195): узел управления и узел комнат без `mediaNode`. Реестр узлов —
    // `nodes-file`; файла нет — один неявный узел с этим именем из `livekit-url`.
    @NotBlank @Pattern(regexp = "[a-z][a-z0-9-]{0,15}") String nodeId,
    @NotBlank String nodesFile,
    @NotBlank String tusdInternalUrl,
    @NotBlank String livekitKey,
    @NotBlank @Size(min = 32) String livekitSecret,
    @NotBlank @Size(min = 32) String sessionSecret,
    @NotBlank @Size(min = 32) String internalSecret,
    @NotNull Path filesRoot,
    // Blank leaves the server open, which is what every installation did before the gate
    // existed. A value here is asked for once per visit, before any room is reachable.
    @Size(max = 200) String accessPassword,
    // Пароль владельца сервера — страница «Активность» и рычаги (E10-B, {@code AdminAccess}). Пусто
    // — страница выключена: ни входа, ни ответа о том, что она есть.
    @Size(max = 200) String adminPassword,
    // Ключ пульта флота (R207, Р-115): токен {@code fleet.<ключ>} в {@code X-Cord-Admin} открывает
    // админ-API так же, как сессия владельца, — для службы {@code fleet} на A по туннелю или
    // магистрали. Пусто — пульта нет.
    @Size(max = 200) String fleetKey,
    // Запечатывать ли расписки команд ключом сервера (Р-172). Читаются оба вида при любом значении.
    boolean receiptsSealed,
    // Шифрованные встречи (Р-176): что ядро отвечает на просьбу о ней и чем считает создание без
    // просьбы. Уже созданных встреч не касается: режим встречи не меняется.
    @NotNull(message = "stream.e2ee: expected one of off, optin, default, required") E2ee e2ee,
    // Чат в новых шифрованных встречах (Р-202). Уже созданных не касается: режим встречи не
    // меняется.
    @NotNull(message = "stream.e2ee-chat: expected on or off") E2eeChat e2eeChat,
    // Файлы в чате шифрованных встреч (Р-208): новые места под них. Без чата не значит ничего.
    @NotNull(message = "stream.e2ee-files: expected on or off") E2eeFiles e2eeFiles,
    @Size(max = 60) String serverName,
    boolean redisEnabled,
    // Сколько людей во встрече; боты (музыка) не считаются (T06, П3). По умолчанию 30
    // (владелец, R228, Р-135). Выше пятидесяти не пускаем: снимок читает каждый участник на каждое
    // изменение, а бюджет 24 КиБ держится на тридцати (`RoomServiceTest`). Предела числа встреч
    // нет.
    @Min(1) @Max(50) int maxParticipants,
    @Min(1) @Max(2) int maxScreens,
    @Min(5) @Max(60) int recoverySeconds,
    @Min(20) @Max(300) int joinSeconds,
    @Min(20) int emptyRoomSeconds,
    @Min(60) int unusedRoomSeconds,
    @NotNull @Valid Retention retention,
    @Min(60) @Max(3600) int uploadTimeoutSeconds,
    @Min(1) long fileMaxBytes,
    @Min(1) long roomMaxBytes,
    @Min(1) long totalMaxBytes,
    @Min(10) @Max(10000) int eventHistoryLimit,
    boolean admissionOpen,
    @NotNull @Valid Media media,
    @NotNull @Valid Favorites favorites,
    @NotNull @Valid Meeting meeting,
    @NotNull @Valid Chat chat,
    @NotNull @Valid Capacity capacity,
    @NotNull @Valid @DefaultValue Socket socket,
    @NotNull @Valid Abuse abuse) {
  /**
   * Шифрованные встречи на этом сервере (Р-176).
   *
   * <p>{@code off} — их нет: просьба создать такую получает отказ. {@code optin} — по просьбе
   * клиента. {@code default} — без просьбы шифрованную создаёт клиент, который умеет шифровать, а
   * остальные — открытую. {@code required} — открытых новых встреч нет. Неизвестное слово
   * останавливает запуск: молча выключенное шифрование хуже сервера, который не поднялся.
   */
  public enum E2ee {
    OFF,
    OPTIN,
    DEFAULT,
    REQUIRED;

    /** Слово настройки — оно же в ответе {@code GET /api/v1/capabilities}. */
    public String wire() {
      return name().toLowerCase(java.util.Locale.ROOT);
    }
  }

  /**
   * Создавать ли шифрованные встречи с чатом (Р-202): {@code on} — тому, чья страница умеет его
   * запечатывать. Неизвестное слово останавливает запуск, как у {@link E2ee}.
   */
  public enum E2eeChat {
    OFF,
    ON
  }

  /**
   * Принимать ли файлы в чате шифрованной встречи (Р-208) — шифртекстом, без имени. Неизвестное
   * слово останавливает запуск, как у {@link E2ee}.
   */
  public enum E2eeFiles {
    OFF,
    ON
  }

  /** Даёт ли сервер новые места под файлы шифрованных встреч: о файле говорит сообщение чата. */
  public boolean sealedFiles() {
    return e2eeChat() == E2eeChat.ON && e2eeFiles() == E2eeFiles.ON;
  }

  /**
   * Очередь отправки одного сокета встречи (Р-177, {@code events/RoomSocket.java}): сколько ядро
   * держит за человека, у которого встала сеть, и сколько его ждёт.
   *
   * @param outboxBytes сколько надёжного (ответы, события, снимки) копится у одного сокета; больше
   *     — сокет закрывается и, вернувшись, берёт пропущенное. Здесь и ниже — в знаках: в памяти
   *     знак занимает до двух байт
   * @param backlogBytes порог досылки: у кого ждёт больше, тому проход рассылки нового не кладёт —
   *     догонит, когда очередь разберётся
   * @param sendTimeoutMs сколько может стоять одна отправка, прежде чем сокет счесть мёртвым:
   *     длинное сообщение уходит частями, и срок — на часть (Р-188); и сколько самое большее длится
   *     прощание с сокетом, который ядро отпустило, — на всю очередь
   * @param relaySenderBytes сколько пересылаемых сообщений шифрования ждёт у сокета от одного
   *     отправителя (Р-187); что не помещается, теряется, и сокет из-за этого не закрывается
   * @param relayBytes сколько их ждёт от всех отправителей вместе; переполнилось — теряет тот, от
   *     кого ждёт больше всех. В {@code outboxBytes} и {@code backlogBytes} они не входят
   */
  public record Socket(
      @DefaultValue("16777216") @Min(65536) long outboxBytes,
      @DefaultValue("262144") @Min(8192) long backlogBytes,
      @DefaultValue("10000") @Min(1000) long sendTimeoutMs,
      @DefaultValue("131072") long relaySenderBytes,
      @DefaultValue("1179648") long relayBytes) {}

  /**
   * Отказ двери, когда серверы заняты (Р-167, {@code server-selection.md} §3.4) — только по
   * измеренной нагрузке медиаузлов и никогда по числу встреч.
   *
   * <p>{@code refuse} — отказывать ли вообще. {@code newMeetings} — проценты ЦП или отдачи узла, с
   * которых он не берёт новую встречу: отказ — когда таковы все доступные узлы. {@code entries} — с
   * каких процентов узел не берёт новых людей и в идущие встречи; не ниже первого: встреча, куда
   * вошла половина людей, хуже неначатой.
   */
  public record Capacity(
      boolean refuse, @Min(1) @Max(100) int newMeetings, @Min(1) @Max(100) int entries) {
    @AssertTrue(message = "stream.capacity: new-meetings must not exceed entries")
    public boolean isOrdered() {
      return newMeetings <= entries;
    }
  }

  /**
   * Избранное профиля устройства (T06, П3): до {@code max-saved} сохранённых комнат на профиль — во
   * всех группах вместе. Сохранённое сверх предела раньше не удаляется, но новое не добавляется.
   */
  public record Favorites(@Min(1) @Max(1000) int maxSaved) {}

  /**
   * Правила встречи для человека.
   *
   * <p>{@code oneActivePerProfile} — у профиля устройства активна одна встреча (T52, П13): вход во
   * вторую отвечает {@code 409 ALREADY_IN_MEETING}, пока человек не согласится выйти из первой.
   *
   * <p>{@code maxDuration} — потолок длительности одной встречи (A2 модели угроз): страница с ботом
   * музыки или забытая вкладка не держат встречу вечно. За {@code warnBefore} до конца всем
   * приходит событие {@code meeting.warning}, потом встреча завершается как обычно. {@code never} —
   * без потолка. Вернуться из избранного можно — это новая встреча и действие человека.
   */
  public record Meeting(
      boolean oneActivePerProfile,
      @NotNull Duration maxDuration,
      @NotNull Duration warnBefore,
      // «Вы ещё здесь?» (A2): сколько человек может молчать — ни голоса, ни ввода, ни щелчка, —
      // прежде чем его спросят, и сколько ждать ответа до обычного выхода. `never` — не спрашивать.
      @NotNull Duration presenceCheck,
      @NotNull Duration presenceAnswer,
      // Кино и музыка гаснут, если столько времени ни один человек не на связи (A2): места заняты,
      // а слушать некому — вкладка, держащая встречу без медиа, или скрипт.
      @NotNull Duration idleIntegrations,
      // Сколько человек ждут допуска у двери встречи (A5). Ожидающие мест не занимают: десяток
      // заявок не держит встречу полной, — но и очередь у двери не бесконечна.
      @Min(1) @Max(100) int waiting) {
    @AssertTrue(message = "stream.meeting.warn-before must be shorter than max-duration")
    public boolean isWarningInsideMeeting() {
      return maxDuration != null && warnBefore != null && warnBefore.compareTo(maxDuration) < 0;
    }
  }

  /**
   * Переписка встречи (A6, A7 модели угроз).
   *
   * <p>{@code roomHistory} — сколько сообщений комната держит: сверх него уходят старейшие
   * (кольцо). Раньше на тысячном сообщении сервер отказывал всем, и один участник мог заглушить чат
   * на сутки.
   *
   * <p>{@code roomHistoryBytes} — сколько байт истории держит шифрованная встреча: длины текста
   * ядро не видит, и одного числа сообщений там мало. Открытой встречи не касается.
   *
   * <p>{@code executableAttachments} — что делать с файлом, который может запустить программу:
   * {@code warn} — пометить и предупредить при скачивании, {@code block} — не принимать, {@code
   * allow} — как любой другой.
   */
  public record Chat(
      @Min(50) @Max(10000) int roomHistory,
      @Min(1_048_576) @Max(16_777_216) long roomHistoryBytes,
      @NotNull Executables executableAttachments) {
    public enum Executables {
      WARN,
      BLOCK,
      ALLOW
    }
  }

  /**
   * Пределы антибота словами (E11, {@code docs/abuse-model.md} §4).
   *
   * <p>Ключи: IPv4 — адрес, IPv6 — сеть /64 ({@code ClientAddress}); профиль — хэш секрета {@code
   * X-Cord-Profile}; участник — его ключ во встрече; бот — {@code X-Cord-Actor}. Пределы на адрес
   * щедрее, чем на профиль: за мобильным CGNAT и офисным NAT много людей. Боты в людских пределах
   * не участвуют, а службы с верным {@code X-Service-Secret} проверку «не бот» не проходят — у них
   * свои пределы по актору.
   *
   * <p>{@code humanCheck} — невидимая проверка «не бот» на создании встречи и входе по коду:
   * proof-of-work по протоколу ALTCHA (решение 15 архитектуры). {@code proofCost} — сколько чисел
   * перебирает браузер в худшем случае (в среднем — половину).
   */
  public record Abuse(
      @NotNull HumanCheck humanCheck,
      @Min(1000) @Max(10_000_000) int proofCost,
      @NotNull @Valid PerIp perIp,
      @NotNull @Valid PerProfile perProfile,
      @NotNull @Valid PerMember perMember,
      @NotNull @Valid Server server,
      @NotNull @Valid Blocks blocks) {
    public enum HumanCheck {
      PROOF_OF_WORK,
      OFF
    }

    public record PerIp(
        @NotNull Rate roomsCreated,
        @Min(1) int openRooms,
        @NotNull Rate admissions,
        @NotNull Rate codeJoins,
        @NotNull Rate codeMisses,
        @Min(1) int sockets,
        @NotNull Rate socketOpens,
        @NotNull Rate passwordMisses,
        @NotNull Rate signaling,
        // Сколько байт адрес загружает за срок (A10); не больше пятой части `total-max-bytes`.
        @NotNull Allowance uploads,
        // Сколько заявок с адреса ждут допуска у двери одной встречи (A5).
        @Min(1) int waitingPerRoom,
        // Сообщения чата со всех участников адреса вместе (A6): вкладки одного скрипта не пишут
        // вдесятеро больше одного человека. Щедрее предела участника — за NAT офис.
        @NotNull Rate chatMessages,
        // Темп входов с адреса прямо в одну шифрованную встречу (Р-189) — когда запас на час уже
        // потрачен.
        @NotNull Rate e2eeEntries) {}

    public record PerProfile(@NotNull Rate roomsCreated, @Min(1) int openRooms) {}

    /**
     * {@code chatRepeat} — одно и то же сообщение подряд не чаще, чем раз в этот срок; {@code
     * sockets} — сколько сокетов событий держит один участник (лишний закрывает самый старый).
     */
    public record PerMember(
        @NotNull Rate chatMessages, @NotNull Duration chatRepeat, @Min(1) int sockets) {}

    /** {@code codeMisses} — промахи кодом по всему серверу; выше — «щит» (A3). */
    public record Server(@NotNull Rate codeMisses) {}

    /**
     * Блокировки владельца сервера ({@code docs/abuse-model.md} §5, V10).
     *
     * <p>{@code defaultTerm} — срок блока, когда владелец его не выбрал. {@code autoBlock} —
     * сколько отказов 429 за окно получает адрес, прежде чем сервер закроет его сам на {@code
     * autoBlockTerm} ({@code off} — сам не закрывает). Считаются только отказы, которые про адрес,
     * а не про встречу или человека: «слишком много входов в эту встречу» и частота чата одного
     * человека офис за NAT не закрывают.
     */
    public record Blocks(
        @NotNull Duration defaultTerm, @NotNull Rate autoBlock, @NotNull Duration autoBlockTerm) {}
  }

  /**
   * Правила медиа, которые сервер отдаёт каждому входящему ({@code capabilities.quality}).
   *
   * <p>Сервер задаёт, клиент исполняет (П2, решение 3 целевой архитектуры): умолчание и потолок
   * качества живут здесь, а не в четырёх файлах веба, и переопределяются переменными окружения, как
   * сроки хранения.
   */
  public record Media(@NotNull @Valid Quality quality) {
    public record Quality(
        // Что публикуется, пока человек не выбрал иначе. `default` — слово Java, поэтому в коде
        // компонент зовётся иначе, а ключ в yml и в `capabilities` остаётся `default`.
        @Name("default") @NotNull Level initial,
        // Выше этого выбрать нельзя; список разрешений и частот в `capabilities` выводится отсюда.
        @NotNull Level ceiling,
        // Окно разгона полосы после публикации: столько жалобы кодировщика не считаются, столько
        // отправитель ждёт кадра целевого размера, прежде чем открыть показ зрителям (T48), и
        // столько
        // реконсайлер не открывает показ сам.
        @NotNull Duration settle,
        // Ужимать ли камеру до одного маленького слоя на время демонстрации экрана. По П2 —
        // нет, если человек не выбрал иначе; переключатель в настройках — E03.
        /**
         * Устарело (R08): камера показу больше не уступает, клиент поле игнорирует — всегда false.
         */
        boolean cameraYieldsToScreen,
        // Чья камера публикуется слоями (simulcast, у VP9/AV1 — по rid из L1T3), медиа-волна 2:
        // классы клиентов из CAMERA_LAYER_CLASSES. `windows` — клиенту Windows VP9/AV1 по rid (его
        // H.264 слоями всегда, Р-36). Пусто — как до волны.
        List<String> cameraLayers) {
      /** Классы клиентов, которые знает веб ({@code media/capabilities.ts → LAYER_CLASSES}). */
      public static final List<String> CAMERA_LAYER_CLASSES =
          List.of("chromium", "safari", "firefox", "mobile", "telegram", "windows");

      /** Флаг, как его отдают клиентам: без пробелов и регистра, без значения — пусто. */
      public List<String> cameraLayersOrNone() {
        if (cameraLayers == null) return List.of();
        return cameraLayers.stream()
            .map(value -> value == null ? "" : value.trim().toLowerCase(java.util.Locale.ROOT))
            .filter(value -> !value.isEmpty())
            .distinct()
            .toList();
      }

      /** Опечатка во флаге — отказ при старте, а не молча «слоёв нет» у тех, кому их включали. */
      @AssertTrue(
          message =
              "stream.media.quality.camera-layers: only chromium, safari, firefox, mobile, telegram,"
                  + " windows")
      public boolean isCameraLayersKnown() {
        return CAMERA_LAYER_CLASSES.containsAll(cameraLayersOrNone());
      }

      @AssertTrue(
          message =
              "stream.media.quality: default must not exceed ceiling in resolution or frame rate")
      public boolean isDefaultWithinCeiling() {
        return initial != null && ceiling != null && initial.within(ceiling);
      }

      /**
       * Минута ожидания — это уже не разгон, а зависший показ, и такую опечатку лучше не принять.
       */
      @AssertTrue(message = "stream.media.quality.settle must be between 0 and 60 seconds")
      public boolean isSettleSane() {
        return settle != null
            && !settle.isNegative()
            && settle.compareTo(Duration.ofSeconds(60)) <= 0;
      }
    }
  }

  /**
   * Сколько что живёт после того, как разговор кончился.
   *
   * <p>Сроки здесь пишутся словами — {@code 7 days}, {@code 3 months}, {@code never}, {@code
   * immediately}, — и разбирает их {@link Term}. Это единственные настройки хранения на весь
   * сервер: менять их приходится тому, кто ставит Cord себе, и менять по-человечески — в {@code
   * application.yml} или переменной окружения, а не в интерфейсе. Встреча — не переписка, и решение
   * «сколько её держать» принимает хозяин сервера, а не участник.
   */
  public record Retention(
      // Сколько живёт сохранённая встреча без единого входа. Отсчёт идёт от последнего входа
      // человека, а не от создания: пока в неё заходят, она остаётся, сколько бы месяцев ей
      // ни было.
      @NotNull Duration savedRoom,
      // Сколько живёт завершённая встреча, которую никто не сохранил себе. По умолчанию
      // `immediately`: разговор кончился, вернуться в него некому, и держать его не для кого.
      // Этот же срок — окно на «я случайно вышел»: пока оно не истекло, встреча открывается
      // по прежней ссылке из списка недавних.
      @NotNull Duration unsavedRoom,
      // Сколько после завершения хранится переписка и события встречи.
      @NotNull Duration closedHistory,
      // Сколько живут сообщения, события, расписки, приглашения и вложения идущей встречи.
      @NotNull Duration messages,
      // Журнал аудита: кто что сделал во встрече и на сервере (E10-B).
      @NotNull Duration audit,
      // Строки встреч для «Активности» за период: длительность, пик, человеко-минуты.
      @NotNull Duration meetingStats,
      // Итоги дня — только числа, без людей.
      @NotNull Duration activityDaily,
      // Содержимое (Р-134): чат, вложения, доска и её картинки, кино и музыка встречи, итоги игр —
      // не дольше этого от добавления. Жёсткий потолок — сутки ({@link #CONTENT_CEILING}): больше
      // поставить нельзя, меньше — можно.
      @NotNull Duration content,
      // Метаданные (Р-134): журнал участников, аудит, итоги встреч, аналитика, обращения без
      // текста — год.
      @NotNull Duration metadata) {}

  /** Дольше суток содержимое не живёт ни при какой настройке (Р-134). */
  public static final Duration CONTENT_CEILING = Duration.ofHours(24);

  /**
   * Содержимое не переживает сутки (Р-134): ни потолок {@code content}, ни сроки, что под ним, —
   * сообщения, события и вложения идущей встречи ({@code messages}) и переписка после конца ({@code
   * closed-history}) — не ставятся больше. Сервер с такой настройкой не поднимается: молча хранить
   * дольше обещанного хуже, чем не запуститься.
   */
  @AssertTrue(
      message =
          "stream.retention: content must not exceed 24 hours, and messages and closed-history must"
              + " not exceed content (Р-134)")
  public boolean isContentCeilingValid() {
    var keep = retention();
    return keep != null
        && keep.content().compareTo(CONTENT_CEILING) <= 0
        && !keep.content().isNegative()
        && keep.messages().compareTo(keep.content()) <= 0
        && keep.closedHistory().compareTo(keep.content()) <= 0;
  }

  /**
   * История шифрованной встречи помещается в очередь сокета с запасом. Этот образ в снимок её не
   * кладёт (Р-202), а прежний, на который можно откатиться, — кладёт целиком: история длиннее, и
   * сокет там закрывался бы у каждого входящего. При выключенном флаге шифрованных встреч сервер не
   * создаёт, и спрашивать не о чем.
   */
  @AssertTrue(
      message =
          "stream.chat.room-history-bytes must not exceed half of stream.socket.outbox-bytes while"
              + " stream.e2ee is not off")
  public boolean isEncryptedHistoryFittingTheSocket() {
    return e2ee == null
        || e2ee == E2ee.OFF
        || chat == null
        || socket == null
        || chat.roomHistoryBytes() <= socket.outboxBytes() / 2;
  }

  /**
   * Полоса пересылаемого (Р-187) обязана вместить самое длинное сообщение отправителя, а вся полоса
   * — и разрешённое одному, и по самому длинному от каждого, кто может быть во встрече: иначе такое
   * сообщение терялось бы всегда. Проверка — и при выключенном флаге: встреча, которую зашифровали
   * раньше, пересылает и после него.
   */
  @AssertTrue(
      message =
          "stream.socket.relay-sender-bytes must hold the longest relayed message, and"
              + " stream.socket.relay-bytes must be neither less than it nor less than the longest"
              + " message of each of stream.max-participants")
  public boolean isRelayLaneFittingItsMessages() {
    return socket == null
        || socket.relaySenderBytes() >= E2eePost.longestPacket()
            && socket.relayBytes() >= socket.relaySenderBytes()
            && socket.relayBytes() >= (long) maxParticipants * E2eePost.longestPacket();
  }

  @AssertTrue(message = "File quota must not exceed room quota, which must not exceed total quota")
  public boolean isQuotaOrderValid() {
    return fileMaxBytes <= roomMaxBytes && roomMaxBytes <= totalMaxBytes;
  }

  /**
   * История не может пережить саму встречу, а срок сохранённой — быть короче несохранённой.
   *
   * <p>Оба порядка проверяются при старте, а не наблюдаются потом: перепутанные местами сроки
   * выглядят как работающий сервер, который молча удаляет не то и не тогда.
   */
  @AssertTrue(
      message =
          "stream.retention: closed-history must not exceed saved-room, and unsaved-room must not"
              + " exceed saved-room")
  public boolean isRetentionOrderValid() {
    return retention != null
        && retention.closedHistory().compareTo(retention.savedRoom()) <= 0
        && retention.unsavedRoom().compareTo(retention.savedRoom()) <= 0;
  }
}
