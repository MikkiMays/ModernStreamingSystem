package dev.mikki.stream.room;

import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

public final class Contracts {
  private Contracts() {}

  public record Create(
      @NotNull UUID commandId,
      @NotBlank @Size(max = 80) String title,
      @NotBlank @Size(max = 40) String name,
      boolean approvalRequired,
      Boolean integrationsAllowed,
      /**
       * Узел медиа, до которого устройство создателя измерило лучший путь (R195, {@code
       * web/src/media/node-probe.ts}); null — не мерили, ядро возьмёт узел управления. Ядро
       * проверяет узел по реестру и живости и может выбрать другой.
       */
      @Pattern(regexp = "[a-z][a-z0-9-]{0,15}") String preferredNode,
      /** Что намерил создатель — для журнала и метрик, на выбор не влияет. */
      @Size(max = 20) List<@Valid NodeMeasure> measurements,
      /**
       * {@code preferredNode} выбран человеком в настройках, а не замером (R200, Р-101): ядро всё
       * равно проверяет узел, а если взяло другой — говорит об этом в {@code
       * Admission.nodeFallback}.
       */
      Boolean manual,
      /**
       * Шифрованная ли встреча (Р-176): {@code true} — просьба, которую ядро либо выполнит, либо
       * отклонит, {@code false} — открытая, {@code null} — решают флаг сервера и умение клиента. Не
       * названо — поля нет и в отпечатке расписки: повтор создания, начатого до этого поля, — тот
       * же запрос.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Boolean e2ee) {
    public Create(UUID commandId, String title, String name, boolean approvalRequired) {
      this(commandId, title, name, approvalRequired, null, null, null, null, null);
    }

    public Create(
        UUID commandId,
        String title,
        String name,
        boolean approvalRequired,
        Boolean integrationsAllowed) {
      this(commandId, title, name, approvalRequired, integrationsAllowed, null, null, null, null);
    }

    public Create(
        UUID commandId,
        String title,
        String name,
        boolean approvalRequired,
        Boolean integrationsAllowed,
        String preferredNode,
        List<NodeMeasure> measurements) {
      this(
          commandId,
          title,
          name,
          approvalRequired,
          integrationsAllowed,
          preferredNode,
          measurements,
          null,
          null);
    }
  }

  /**
   * Перевести идущую встречу на узел {@code to} (R200 §3.5). Пока — через переназначение комнаты с
   * восстановлением у всех (разрыв в пару секунд); тёплый переезд без разрыва — §4 проекта.
   */
  public record MediaMove(
      @NotNull UUID commandId, @NotBlank @Pattern(regexp = "[a-z][a-z0-9-]{0,15}") String to) {}

  /**
   * Замер пути до одного узла с устройства: TCP по {@code /api/v1/ping}, UDP — STUN к TURN узла.
   */
  public record NodeMeasure(
      @NotBlank @Pattern(regexp = "[a-z][a-z0-9-]{0,15}") String node,
      @Min(0) @Max(60000) Integer tcpMs,
      @Min(0) @Max(60000) Integer udpMs,
      Boolean udpOpen) {}

  public record Join(
      @NotNull UUID commandId,
      @NotBlank @Size(max = 150) String invite,
      @NotBlank @Size(max = 40) String name) {}

  public record JoinCode(
      @NotNull UUID commandId,
      @NotNull @Pattern(regexp = "[0-9]{9}") String code,
      @NotBlank @Size(max = 40) String name) {}

  public record Rejoin(@NotNull UUID commandId, @NotBlank @Size(max = 40) String name) {}

  /**
   * Недавние встречи главной (R148): что с ними сейчас — одним запросом на весь список.
   *
   * <p>Список живёт на устройстве, и у каждой строки свой пропуск — тот, с которым человек был во
   * встрече. По нему ядро и отвечает: чужой пропуск не даёт о комнате ни слова, а имён участников в
   * ответе нет вовсе — только «идёт или нет» и сколько людей на связи.
   */
  public record PresenceQuery(@NotNull @Size(max = 20) List<@Valid PresenceRoom> rooms) {}

  public record PresenceRoom(@NotNull UUID roomId, @NotBlank @Size(max = 300) String credential) {}

  /**
   * {@code state}: {@code live} — на связи есть люди, {@code open} — встреча открыта, но пуста,
   * {@code closed} — завершена (сохранённую можно открыть заново из избранного), {@code gone} —
   * встречи больше нет. У {@code gone} нет ни названия, ни кода.
   */
  public record Presence(String roomId, String state, int people, String title, String code) {}

  /**
   * Встреча места для хаба Mini App — ответ службе Telegram ({@code POST
   * /internal/telegram/presence}): идёт ли она, сколько людей на связи и кто из них пришёл дверью
   * беседы.
   *
   * <p>{@code state} — как у {@link Presence}. {@code people} — люди на связи, все: и те, у кого
   * личности нет. {@code seated} — хэши личностей тех, кто на связи, {@code joining} — тех, кто
   * вошёл и ещё подключается; у {@code gone} и {@code closed} оба списка пусты. Хэши — только из
   * строк «встреча + личность»: хэш профиля устройства службе не уходит, такой человек входит в
   * число без лица. Гость по пропуску (шаг 4б) — тоже личность службы: его хэш здесь есть, а лицо
   * ему служба не рисует. Наружу, за службу, хэши не выходят: по ним она находит своих людей.
   */
  public record PlacePresence(
      String roomId, String state, int people, List<String> seated, List<String> joining) {}

  /**
   * Встреча полки аккаунта — ответ службе Telegram (шаг 6): на звезду вошедшего ({@code POST
   * /internal/telegram/rooms/{id}/link}), на перенос полки устройства ({@code POST
   * /internal/telegram/identities/import}) и на вопрос о встречах полки ({@code POST
   * /internal/telegram/shelf}).
   *
   * <p>{@code state}: {@code gone} — встречи нет или личность в ней не связана с участником из
   * записи встречи; тогда прочие поля пусты ({@code null}, {@code 0}, {@code false}) — название
   * чужой встречи не раскрывается. {@code closed}, {@code live}, {@code open} — как у {@link
   * PlacePresence}. {@code title} и {@code code} — как встречу зовут сейчас и её код: служба помнит
   * их, чтобы главная жила и без ядра. {@code people} — люди на связи, все; {@code owner} —
   * связанный с личностью участник — создатель; {@code bound} — встреча закрыта местом (привязана к
   * беседе): без ручательства службы личность в неё не входит. {@code created} — строку «встреча +
   * личность» завёл именно этот вызов (звезда, перенос): её и только её служба снимает, если не
   * запишет у себя строку полки. Повтор, связь, оставшаяся за прежним участником или перешедшая к
   * создателю, связь, пришедшая дверью беседы, и ответ полки — {@code false}.
   */
  public record ShelfRoom(
      String roomId,
      String state,
      String title,
      String code,
      int people,
      boolean owner,
      boolean bound,
      boolean created) {}

  /**
   * Встреча глазами её создателя — ответ службе Telegram ({@code POST
   * /internal/telegram/rooms/{id}/owner}, шаг 4б): пропуск, с которым спросили, — создателя, и он
   * во встрече. По этому ответу служба выдаёт код привязки и показывает панель «Подключить
   * Telegram».
   *
   * <p>{@code title} — как встречу зовут сейчас; {@code placeLocked} — закрыта местом (привязана к
   * беседе); {@code placeFounded} — создана личностью Telegram (у такой «Это я» нет: её создатель и
   * так входит из беседы); {@code hosted} — названная в запросе личность связана с создателем и
   * входит из Telegram организатором («Это я»), без личности в запросе — {@code false}.
   */
  public record PlaceOwner(
      String title, boolean placeLocked, boolean placeFounded, boolean hosted) {}

  /**
   * Кто спрашивает пропуском комнаты — ответ службе Telegram ({@code POST
   * /internal/telegram/rooms/{id}/seat}): участник, который сейчас сидит во встрече. По нему служба
   * публикует приглашение в беседу: {@code name} — кто зовёт, {@code guest} — гость по пропуску (он
   * беседе чужой, и звать от её имени ему нельзя), {@code people} — сколько людей на связи.
   */
  public record PlaceSeat(String name, boolean guest, int people) {}

  /**
   * Что ведущий может поменять во встрече, которая уже идёт.
   *
   * <p>Название и режим входа записывались ровно один раз, при создании, и поменять их потом было
   * нечем: опечатку в названии комната несла до конца, а решение «пускаю всех» или «пускаю по
   * одному» приходилось принимать до того, как стало понятно, кто придёт.
   *
   * <p>Ограничения те же, что при создании: одно и то же поле не может быть длиннее в одном месте и
   * короче в другом.
   */
  public record RoomSettings(@NotBlank @Size(max = 80) String title, boolean approvalRequired) {}

  /**
   * Все типы команд, какие комната принимает, — одной строкой.
   *
   * <p>ОДИН СПИСОК, А НЕ ДВА. Раньше их было именно два: эта регулярка и перечисление в {@code
   * OpenApiConfig}, из которого рождается тип для браузера. Добавить команду в одно место и забыть
   * про второе — значит получить кнопку, которая собирается, проходит все тесты и отвечает
   * «Проверьте данные запроса» в первом же живом нажатии. Теперь схема читает этот же список.
   *
   * <p>Точки экранированы, потому что это выражение: {@link #commandTypes()} возвращает его уже
   * разобранным на имена.
   */
  public static final String COMMAND_TYPES =
      "leave|close|invite\\.create|invite\\.revoke|participant\\.remove|participant\\.approve|message\\.send|media\\.lost|media\\.restored|media\\.stall|screen\\.started|screen\\.preview|view\\.open|view\\.close|view\\.playing|microphone\\.mute|media\\.decode|profile\\.avatar|watch\\.open|watch\\.play|watch\\.pause|watch\\.seek|watch\\.close|poker\\.open|poker\\.close|poker\\.sit|poker\\.stand|poker\\.deal|poker\\.next|poker\\.act|poker\\.settings|poker\\.rebuy|poker\\.reveal|durak\\.open|durak\\.close|durak\\.sit|durak\\.stand|durak\\.deal|durak\\.act|durak\\.settings|durak\\.react|chess\\.open|chess\\.close|chess\\.sit|chess\\.stand|chess\\.start|chess\\.settings|chess\\.move|chess\\.act|gartic\\.open|gartic\\.close|gartic\\.join|gartic\\.leave|gartic\\.settings|gartic\\.start|gartic\\.choose|gartic\\.draw|gartic\\.canvas|gartic\\.guess|gartic\\.submit|gartic\\.reveal|presence\\.confirm|self\\.deafen|camera\\.hold|board\\.open|board\\.close|board\\.settings|board\\.clear|e2ee\\.post";

  /** Те же типы списком имён — для схемы и для проверок. Разбирается один раз. */
  private static final List<String> TYPES = List.of(COMMAND_TYPES.replace("\\.", ".").split("\\|"));

  public static List<String> commandTypes() {
    return TYPES;
  }

  /** Номер строки участника, как его пишет ядро: UUID в нижнем регистре. */
  public static final String MEMBER_ID =
      "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

  /**
   * Какие площадки понимает совместный просмотр — одной строкой, для {@code @Pattern} у {@link
   * Command#provider()}.
   *
   * <p>Список живёт здесь и нигде больше. Служба просмотра ({@code cinema/registry.py}) знает те же
   * шесть площадок под своей схемой {@code GET providers} — ядру же содержимое площадки не важно,
   * ему важно лишь пропустить команду или отказать ей до того, как она дойдёт до службы. Имени,
   * которого нет в реестре службы, здесь нет тоже: комната, открывшая такую площадку, получала бы
   * только отказ плеера у каждого зрителя.
   */
  public static final String WATCH_PROVIDERS = "youtube|twitch|vk|rutube|ivi|link";

  /**
   * У кого из площадок {@code watch.open} с {@code kind=channel} означает настоящий прямой эфир.
   *
   * <p>ivi отдаёт только запись — канала с живым краем у него нет. Открыть для него {@code channel}
   * — не «эфир без начала», а нечего открывать, и {@code RoomService} отвечает на это тем же
   * отказом, что и на пустые поля.
   */
  public static final Set<String> WATCH_LIVE_PROVIDERS =
      Set.of("youtube", "twitch", "vk", "rutube", "link");

  /**
   * Команда участника комнате.
   *
   * <p>Поля совместного просмотра пришли последними и необязательны: у команды одна форма на все
   * типы, и добавление ещё одного типа не должно заводить второй конверт. Прежний конструктор из
   * пяти полей оставлен, потому что им пользуется всё, что просмотра не касается.
   *
   * <p>Поля шифрованной встречи ({@code data}, {@code boxes}, {@code only}, {@code to}, {@code
   * envelope}) ядро не разбирает: вид сообщения — в {@code option}, форму под него сверяет {@link
   * E2eePost}. Не названы — их нет и в отпечатке расписки ({@code NON_NULL}): повтор команды,
   * начатой до этих полей, — та же команда. Напечатанная команда содержимого не показывает ({@link
   * #toString}).
   */
  public record Command(
      @NotNull UUID commandId,
      @NotBlank @Size(max = 30) @Pattern(regexp = COMMAND_TYPES) String type,
      @Size(max = 4000) String text,
      @Size(max = 36) String targetId,
      long generation,
      @Pattern(regexp = WATCH_PROVIDERS) String provider,
      @Pattern(regexp = "video|channel") String kind,
      @Size(max = 64) @Pattern(regexp = "[A-Za-z0-9_-]*") String contentId,
      @Min(0) @Max(86400000) Long positionMs,
      /**
       * Одно слово, уточняющее команду: режим стола, действие в раздаче, имя настройки. Игра пришла
       * последней и ведёт себя так же, как просмотр до неё, — одним конвертом на все типы.
       */
      @Size(max = 24) @Pattern(regexp = "[a-z0-9-]*") String option,
      @Min(0) @Max(9) Integer seat,
      /** Фишки: до чего повышать. Верхний предел — больше, чем может быть на любом столе. */
      @Min(0) @Max(100000000) Long chips,
      /**
       * Карта, которой ходят: {@code As}, {@code Td}, {@code 7h}.
       *
       * <p>Пришла вместе с дураком, где ход — это карта, а не сумма. Записана так же, как карты
       * приезжают обратно в снимке, — иначе провод говорил бы о картах на двух языках.
       */
      @Size(max = 2) @Pattern(regexp = "[23456789TJQKA][shdc]|") String card,
      /**
       * Какую карту бьём.
       *
       * <p>Второе поле, а не догадка «бьём первую неотбитую»: когда на столе две неотбитые карты,
       * «чем» без «что» неоднозначно, и сервер выбрал бы за человека не ту.
       */
      @Size(max = 2) @Pattern(regexp = "[23456789TJQKA][shdc]|") String under,
      /**
       * Кадр превью показа (R07/R80): JPEG в base64, не больше 14 КБ картинки. Идёт в команде
       * {@code screen.preview} и живёт только в сокетах комнаты — в снимок и журнал событий не
       * попадает.
       */
      @Size(max = 20000) @Pattern(regexp = "[A-Za-z0-9+/=]*") String image,
      /** Сообщение шифрования ({@code e2ee.post}): base64url без дополнения. */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          @Size(max = 21846)
          @Pattern(regexp = "[A-Za-z0-9_-]*")
          String data,
      /** Пакеты вида {@code key}: номер строки — её пакет. Каждая строка получает только свой. */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          @Size(max = 64)
          Map<
                  @Pattern(regexp = MEMBER_ID) String,
                  @Size(min = 1, max = 342) @Pattern(regexp = "[A-Za-z0-9_-]*") String>
              boxes,
      /** Вид {@code key}: доставить только строкам из {@code boxes}, а не всем во встрече. */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Boolean only,
      /** Адресаты видов {@code need}, {@code ask} и {@code hist}. */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          @Size(max = 64)
          List<@Pattern(regexp = MEMBER_ID) String> to,
      /** Сообщение чата шифрованной встречи — конвертом вместо {@code text}. */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          @Size(max = 32771)
          @Pattern(regexp = "e1:[A-Za-z0-9_-]+")
          String envelope) {
    /** Журналу и отладке — что за команда, но не что в ней. */
    @Override
    public String toString() {
      return "Command[commandId=" + commandId + ", type=" + type + ", option=" + option + "]";
    }

    /** Все поля до шифрованных встреч. */
    public Command(
        UUID commandId,
        String type,
        String text,
        String targetId,
        long generation,
        String provider,
        String kind,
        String contentId,
        Long positionMs,
        String option,
        Integer seat,
        Long chips,
        String card,
        String under,
        String image) {
      this(
          commandId,
          type,
          text,
          targetId,
          generation,
          provider,
          kind,
          contentId,
          positionMs,
          option,
          seat,
          chips,
          card,
          under,
          image,
          null,
          null,
          null,
          null,
          null);
    }

    public Command(UUID commandId, String type, String text, String targetId, long generation) {
      this(
          commandId,
          type,
          text,
          targetId,
          generation,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null);
    }

    public Command(
        UUID commandId,
        String type,
        String text,
        String targetId,
        long generation,
        String provider,
        String kind,
        String contentId,
        Long positionMs) {
      this(
          commandId,
          type,
          text,
          targetId,
          generation,
          provider,
          kind,
          contentId,
          positionMs,
          null,
          null,
          null,
          null,
          null,
          null);
    }

    /** Конверт игры без карт: покеру хватает слова, места и числа фишек. */
    public Command(
        UUID commandId,
        String type,
        String text,
        String targetId,
        long generation,
        String provider,
        String kind,
        String contentId,
        Long positionMs,
        String option,
        Integer seat,
        Long chips) {
      this(
          commandId,
          type,
          text,
          targetId,
          generation,
          provider,
          kind,
          contentId,
          positionMs,
          option,
          seat,
          chips,
          null,
          null,
          null);
    }
  }

  /**
   * Участник глазами остальных.
   *
   * <p>{@code ignoreUnknown} — как у {@link Snapshot} и по той же причине: участники лежат в снимке
   * расписки входа ({@code command_receipts.response}), и образ ядра, который нового поля участника
   * ещё не знает, должен прочитать повтор входа, а не упасть на нём. Защищает откат на образы
   * начиная с этого.
   */
  @com.fasterxml.jackson.annotation.JsonIgnoreProperties(ignoreUnknown = true)
  public record Participant(
      String id,
      String name,
      String avatar,
      boolean owner,
      RoomState.Status status,
      long generation,
      Long recoveryDeadline,
      boolean screen,
      String service,
      String screenId,
      boolean screenStarted,
      String viewingScreenId,
      /**
       * Что этот участник декодирует (R152): {@code av1}, {@code h265}, {@code vp9}, {@code h264},
       * {@code vp8} — по команде {@code media.decode}. Издатель берёт основной кодек, только если
       * его декодируют все, иначе держит H.264 рядом. {@code null} — ещё не сообщил, и поля в
       * снимке нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          List<String> decodes,
      boolean deafened,
      /**
       * Откуда человек: {@code "telegram"} — вошёл через службу Telegram, и {@code avatar} у него —
       * путь картинки на своём домене ({@code /api/v1/telegram/media/<ключ>}), а не data URI;
       * {@code "guest"} — гость беседы, вошёл по пропуску (шаг 4б), картинки от службы у него нет.
       * У остальных {@code null}, и поля в снимке нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String via,
      /**
       * Кто пригласил гостя (шаг 4б): имя участника беседы, выдавшего пропуск. Только у гостя
       * ({@code via: "guest"}), и то не у каждого: имени могли не назвать. У остальных {@code
       * null}, и поля в снимке нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String invitedBy,
      /**
       * Почему камера участника сейчас не отдаёт кадры (К4, 20.12.2026), по его же слову — команде
       * {@code camera.hold}: {@code "link"} — кодировщику не дали полосы (слабая связь издателя),
       * {@code "device"} — камера переподключается. Зритель показывает причину на плитке вместо
       * застывшего кадра без слов. Есть, только пока участник на связи в том поколении, в котором
       * он это сказал; у остальных {@code null}, и поля в снимке нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String cameraHold) {}

  /**
   * Что комната смотрит вместе. {@code positionMs} верна в момент {@code anchorAt} по часам
   * сервера; сам {@code serverTime} снимка и даёт клиенту поправку на его собственные часы.
   */
  public record Watch(
      String provider,
      String kind,
      String contentId,
      String title,
      String openedBy,
      boolean paused,
      long positionMs,
      long anchorAt,
      long revision) {}

  /**
   * Снимок комнаты глазами участника.
   *
   * <p>{@code ignoreUnknown} — ради отката: снимок лежит и в расписках входа ({@code
   * command_receipts.response}), и образ ядра, который поля ещё не знает, должен прочитать повтор
   * входа, а не упасть на нём. Защищает откат на образы начиная с этого.
   */
  @com.fasterxml.jackson.annotation.JsonIgnoreProperties(ignoreUnknown = true)
  public record Snapshot(
      String id,
      String title,
      String code,
      long createdAt,
      Long closedAt,
      long sequence,
      boolean approvalRequired,
      boolean integrationsAllowed,
      List<Participant> participants,
      List<RoomState.Message> messages,
      long serverTime,
      Watch watch,
      /**
       * Покерный стол — у каждого свой: карты в нём только собственные. Поэтому снимок собирается
       * на конкретного участника и никогда не пересылается от одного другому.
       */
      dev.mikki.stream.game.TableView poker,
      /**
       * Стол дурака — тоже у каждого свой: карты в нём только собственные, а колода и козырь под
       * ней остаются в ядре.
       */
      dev.mikki.stream.game.DurakView durak,
      /**
       * Когда в этой беседе последний раз доиграли, или 0 — если ещё ни разу.
       *
       * <p>Сами итоги игр приезжают отдельной ручкой ({@code /games}): в снимке им не место. А эта
       * метка — единственное, чего не хватало браузеру, чтобы перечитать историю в тот момент,
       * когда она и правда изменилась.
       */
      long pokerGamesAt,
      /** То же самое для дурака: одно число, по которому браузер понимает, что история выросла. */
      long durakGamesAt,
      dev.mikki.stream.game.ChessView chess,
      dev.mikki.stream.game.GarticView gartic,
      /**
       * Что этот участник может во встрече прямо сейчас ({@link Permissions}). У постороннего —
       * {@code null}, и тогда поля в ответе нет вовсе: старый клиент о нём не знает.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          RoomYou you,
      /**
       * Когда встреча началась — впервые двое живых людей на связи (T35), по часам сервера; {@code
       * null}, пока этого не было. Сколько она идёт, браузер считает сам от {@code serverTime}.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Long startedAt,
      /**
       * Когда встреча завершится по потолку длительности ({@code stream.meeting.max-duration}, A2
       * модели угроз), по часам сервера. Появляется вместе с событием {@code meeting.warning} — за
       * {@code warn-before} до конца; до того {@code null}, и поля в ответе нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Long endsAt,
      /**
       * Какую долю потолка трафика кинозала встреча выбрала, в процентах (A8 модели угроз): порог
       * предупреждения ({@code CINEMA_TRAFFIC_WARN_AT}, 80) или сам потолок (100 — кино в этой
       * встрече остановлено до её конца). До порога {@code null}, и поля в ответе нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Integer cinemaTraffic,
      /**
       * Доска на сцене (R159): кто открыл и кому рисовать; {@code null} — закрыта. Сама сцена в
       * снимок не ложится — она приезжает сокетом доски ({@code /api/v1/board}).
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          BoardView board,
      /**
       * Почему встреча кончилась, если это надо знать участникам: {@code maintenance} — её
       * завершили технические работы (R194). Иначе {@code null}, и поля в ответе нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String endReason,
      /**
       * Узел медиа встречи (R195): по нему клиент называет узел в диагностике и видит, что встреча
       * переехала. Задан всегда — у комнат без узла это узел управления.
       */
      String mediaNode,
      /** Сколько раз встречу переселяли на другой узел; вырос — клиент переподключается туда. */
      long mediaMoves,
      /**
       * Название встречи задаёт беседа Telegram, к которой она привязана ({@link
       * RoomState#placeLocked}): в Cord его не меняют — {@code PUT …/settings} с другим названием
       * отвечает {@code 409 TITLE_LOCKED}, и вебу незачем показывать поле. У остальных встреч
       * {@code null}, и поля в ответе нет: прежнее ядро его не шлёт, и новый веб с ним ведёт себя
       * как раньше.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Boolean titleLocked,
      /**
       * Режим шифрованной встречи (Р-176): {@code 1} — без чата, {@code 2} — с чатом (Р-202). У
       * открытой {@code null}, и поля в ответе нет. Видно всякому, у кого есть пропуск, — и из-за
       * двери, и вышедшему: клиент решает по нему, как входить и что отправлять, и меняться режим
       * не может.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Integer e2ee,
      /**
       * Чат встречи, где сообщения приходят конвертами (режим 2, Р-202): {@code messages} там пуст,
       * а переписку читают страницами ({@link MessagePage}). У остальных встреч и у того, кто ждёт
       * у двери или вышел, — {@code null}, и поля в ответе нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          RoomChat chat) {}

  /**
   * Счёт чата: сколько сообщений хранится и номер последнего — {@code null}, если их нет. По нему
   * клиент узнаёт, что пропустил, не получая самой переписки.
   *
   * <p>ЭТО ПОДСКАЗКА, а не часть снимка: счёт читают после комнаты, и он бывает новее её {@code
   * sequence} — сообщение, которое в нём уже есть, придёт ещё и событием. Сверяют поэтому {@code
   * last}, а не прибавляют к {@code count}. И убирать прочитанное с экрана он не повод никогда:
   * ноль бывает и у встречи, которая в этом снимке ещё идёт, — её только что завершили.
   */
  public record RoomChat(long count, String last) {}

  /**
   * Страница переписки, от новых к старым. {@code older} — с чего просить следующую: указатель
   * возвращают, как получили; {@code null} — старше ничего нет.
   */
  public record MessagePage(List<RoomState.Message> messages, String older) {}

  /**
   * Открытая доска глазами участника: кто открыл, когда и кому рисовать ({@code all}/{@code host}).
   */
  public record BoardView(String openedBy, long openedAt, String drawers) {}

  /**
   * Права участника — готовым ответом, а не правилом для пересчёта.
   *
   * <p>Имена — те же, что у {@link Permissions.Action#wire()}: {@code music.remove}, {@code
   * integrations.use}. Служба проверяет по ним маршруты, браузер — кнопки; своих копий правила нет
   * ни у той, ни у другого.
   */
  public record RoomYou(
      List<String> can,
      /**
       * До какого момента ответить на «Вы ещё здесь?» (A2, мс по часам сервера), или null — не
       * спрашивали. Без ответа к этому сроку — обычный выход.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Long presenceBy) {}

  /** Расписка входа; {@code ignoreUnknown} — по той же причине, что у {@link Snapshot}. */
  @com.fasterxml.jackson.annotation.JsonIgnoreProperties(ignoreUnknown = true)
  public record Admission(
      String roomId,
      String participantId,
      String credential,
      String inviteUrl,
      int recoverySeconds,
      Snapshot snapshot,
      /**
       * Создатель просил узел руками, а ядро поставило встречу на другой (узел полон, мёртв или на
       * дренаже) — клиент говорит об этом словами (R200, Р-101). Обычно поля нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          NodeFallback nodeFallback) {
    public Admission(
        String roomId,
        String participantId,
        String credential,
        String inviteUrl,
        int recoverySeconds,
        Snapshot snapshot) {
      this(roomId, participantId, credential, inviteUrl, recoverySeconds, snapshot, null);
    }
  }

  /** Какой узел просили и какой дали. */
  public record NodeFallback(String asked, String got) {}

  public record Resume(@Min(-1) long after) {}

  public record Ack(UUID commandId, boolean ok, long sequence, String value) {}

  @com.fasterxml.jackson.annotation.JsonIgnoreProperties(ignoreUnknown = true)
  public record EventPayload(
      RoomState.Message message,
      String screenId,
      String participantId,
      /**
       * Карточка участника шифрованной встречи ({@code e2ee.card}) или запись о его картинке
       * ({@code e2ee.profile}) — как прислана. У остальных событий поля нет.
       */
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String data) {
    public EventPayload(RoomState.Message message, String screenId, String participantId) {
      this(message, screenId, participantId, null);
    }

    public EventPayload(RoomState.Message message) {
      this(message, null, null);
    }

    public static EventPayload e2ee(String participantId, String data) {
      return new EventPayload(null, null, participantId, data);
    }

    public static EventPayload screen(String screenId, String participantId) {
      return new EventPayload(null, screenId, participantId);
    }

    public static EventPayload changed() {
      return new EventPayload(null);
    }
  }

  /** Карточки шифрованной встречи по возрастанию номера строки — как байтов без знака. */
  public record E2eeCards(List<E2eeCard> cards) {}

  /** Карточка участника; {@code profile} — запись о его картинке, {@code null} — её нет. */
  public record E2eeCard(String participantId, String card, String profile) {}

  public record Event(
      int version,
      String eventId,
      long sequence,
      String type,
      EventPayload payload,
      long occurredAt) {}

  public record Replay(boolean reset, Snapshot snapshot, List<Event> events) {}

  public record MediaToken(String url, String token, long expiresAt) {}
}
