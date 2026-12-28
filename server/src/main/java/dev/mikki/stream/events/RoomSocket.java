package dev.mikki.stream.events;

import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.application.CommandDispatcher;
import dev.mikki.stream.board.Outbox;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.room.*;
import dev.mikki.stream.shared.*;
import jakarta.validation.Validator;
import jakarta.websocket.CloseReason;
import jakarta.websocket.CloseReason.CloseCodes;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.apache.tomcat.websocket.WsSession;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.*;
import org.springframework.web.socket.adapter.NativeWebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

/**
 * Сокет встречи {@code /api/v1/events}: команды — в ядро, события, снимки и кадры превью — людям.
 *
 * <p>НИКТО НЕ ЖДЁТ ЧУЖОЙ СЕТИ (Р-177). У каждого сокета своя очередь отправки ({@link Outbox}) и
 * свой отправитель; в сеть пишет только он. Проход рассылки ({@link #flushRoom}, {@link #catchUp},
 * {@link #sweep}), команда и вход читают комнату и кладут сообщения в очередь — под замком сокета
 * никто сети не ждёт, и участник, у которого она встала, не задерживает ни свою встречу, ни чужие.
 * Закрывает сокет тоже отдельный поток: закрытие само ходит в сеть и может ждать стоящую отправку.
 *
 * <p>Что обещано сокету: сообщения уходят в том порядке, в каком легли в очередь, — ответ на
 * команду раньше её событий, отказ раньше закрытия. Кому не успевают отправить, тому новое не
 * досылается, пока очередь не разберётся: он догонит по журналу событий с того номера, на котором
 * остановился. Чья отправка стоит дольше срока или чья очередь переполнилась, того ядро обрывает
 * ({@link #cut}). Код {@code 4009 SLOW} — это то, о чём оно просит: кто не читает, тот видит просто
 * обрыв (1006). Странице всё равно: кодов она не различает и возвращается сама.
 *
 * <p>Сокет, с которым ядро попрощалось ({@link #drop}), получает всё принятое, но держать очередь
 * дольше срока отправки не может и до конца прощания считается в пределе адреса ({@link #held}).
 */
@Component
public class RoomSocket extends TextWebSocketHandler {
  private static final Logger log = LoggerFactory.getLogger(RoomSocket.class);

  /** Сокет не успевает за встречей. Вернуться и взять пропущенное — как у доски. */
  static final CloseStatus SLOW = new CloseStatus(4009, "SLOW");

  /** Свойство сессии Tomcat: сколько ждать одной отправки (по умолчанию — 20 секунд). */
  private static final String BLOCKING_SEND_TIMEOUT =
      "org.apache.tomcat.websocket.BLOCKING_SEND_TIMEOUT";

  /** На сколько могут разойтись часы очереди и Tomcat, отмеряя один и тот же срок отправки. */
  private static final long CLOCKS_APART_MS = 100;

  final class Connection {
    final WebSocketSession socket;
    final long openedAt = System.currentTimeMillis();
    final String address;
    final Outbox<Latest> outbox;

    /** С чем закрыть сокет. Молча закрывается только тот, кто не успевает. */
    private volatile CloseStatus closing = SLOW;

    /** Когда ядро отпустило сокет ({@link #drop}); ноль — ещё держит. */
    private volatile long droppedAt;

    String roomId, credential, participantId;

    /** Номер последнего положенного в очередь. После первой досылки не уменьшается никогда. */
    private long sequence = -1;

    /**
     * Первая досылка прошла: {@code sequence} — отправленное ядром, а не названное клиентом.
     * Пишется под замком сокета, а пересылка ({@link #cast}) читает без него: кто увидел {@code
     * true}, у того {@code authenticated} и первый снимок уже в очереди, а встреча и участник
     * названы.
     */
    private volatile boolean synced;

    /**
     * Досылку пропустили: очередь стояла выше порога, и сокету чего-то не хватает. Номер комнаты
     * скажет об этом не всегда — у завершённой встречи ядро его уже забыло ({@link
     * RoomService#latest}), — а сокету ещё надо узнать о конце. Читают и пишут под замком сокета.
     */
    private boolean behind;

    /** Сколько раз сокет пробовал войти ({@code auth}). */
    int attempts;

    Connection(WebSocketSession session, String address) {
      this.socket = session;
      this.address = address;
      this.outbox =
          new Outbox<>(
              new Outbox.Sink() {
                @Override
                public void send(String part, boolean last) throws Exception {
                  if (session.isOpen()) session.sendMessage(new TextMessage(part, last));
                }

                @Override
                public void close() {
                  countLost(Connection.this);
                  closeLater(session, closing);
                }
              },
              fanOut,
              config.socket().outboxBytes(),
              config.socket().relaySenderBytes(),
              config.socket().relayBytes());
    }

    /** Номер сокета под его замком — тестам. */
    synchronized long sequence() {
      return sequence;
    }
  }

  /**
   * Важно только последнее: пока сообщение ждёт отправки, следующее того же ключа его заменяет. Так
   * уходят кадры превью показа — вставшему зрителю не копится вся их вереница.
   */
  record Latest(String key, String json) implements Outbox.Mergeable<Latest> {
    @Override
    public String render() {
      return json;
    }

    @Override
    public Latest merge(Latest next) {
      return next;
    }
  }

  private final Map<String, Connection> sockets = new ConcurrentHashMap<>();

  /**
   * Сокеты, с которыми ядро прощается ({@link #drop}): пакетов от них оно уже не читает и нового им
   * не шлёт, а принятое досылает. На всё — один срок отправки ({@link #catchUp}), и до конца
   * прощания сокет считается в пределе адреса: он ещё держит очередь.
   */
  private final Map<String, Connection> departing = new ConcurrentHashMap<>();

  /** Этот процесс ядра: своё сообщение из Redis он уже разослал сам и второй раз не рассылает. */
  private final String node = UUID.randomUUID().toString();

  /**
   * Комнаты, рассылка которых уже стоит в очереди: пачка событий одной транзакции — один проход по
   * сокетам. Метка снимается до прохода, поэтому событие, зафиксированное во время него, поставит
   * следующий.
   */
  private final Set<String> pending = ConcurrentHashMap.newKeySet();

  /** Сколько рассылок стоит в очереди или идёт ({@link #quiet}). */
  private final java.util.concurrent.atomic.AtomicInteger deliveries =
      new java.util.concurrent.atomic.AtomicInteger();

  /**
   * Рассылка — не в потоке того, кто правил комнату (сокет отправителя, HTTP-запрос, планировщик):
   * проход читает базу, и отправитель его ждать не должен. Здесь же — отправители очередей и
   * закрытия сокетов: их держит сеть, а виртуальный поток, который ждёт, ничего не стоит.
   */
  private final ExecutorService fanOut = Executors.newVirtualThreadPerTaskExecutor();

  private final AtomicLong slow = new AtomicLong();
  private final AtomicLong overflowed = new AtomicLong();
  private final AtomicLong farewells = new AtomicLong();
  private final AtomicLong skipped = new AtomicLong();

  /** Пакеты шифрования, положенные в очереди, — по видам; виды известны заранее. */
  private final Map<String, AtomicLong> relayed =
      Arrays.stream(E2eePost.values())
          .filter(kind -> !kind.stored())
          .collect(Collectors.toUnmodifiableMap(kind -> kind.word, _ -> new AtomicLong()));

  private final AtomicLong unrelayed = new AtomicLong();
  private final AtomicLong crowded = new AtomicLong();

  private final RoomService rooms;
  private final RateLimits limits;
  private final Validator validator;
  private final StringRedisTemplate redis;
  private final StreamProperties config;
  private final CommandDispatcher commands;
  private final ClientAddress addresses;
  private final dev.mikki.stream.activity.InsightFacts facts;

  public RoomSocket(
      RoomService rooms,
      RateLimits limits,
      Validator validator,
      StringRedisTemplate redis,
      StreamProperties config,
      CommandDispatcher commands,
      ClientAddress addresses,
      dev.mikki.stream.activity.InsightFacts facts) {
    this.rooms = rooms;
    this.limits = limits;
    this.validator = validator;
    this.redis = redis;
    this.config = config;
    this.commands = commands;
    this.addresses = addresses;
    this.facts = facts;
  }

  /**
   * Сокет открыт. Сколько их держит один адрес и как часто открывает — свой предел (A13 модели
   * угроз): раньше один ключ участника открывал сокеты без счёта, и каждый открытый раз в секунду
   * ходил в базу. Лишний сокет закрывается сразу с {@code POLICY_VIOLATION}.
   */
  @Override
  public void afterConnectionEstablished(WebSocketSession socket) throws Exception {
    socket.setTextMessageSizeLimit(8192);
    var headers = socket.getHandshakeHeaders();
    var remote = socket.getRemoteAddress();
    var address =
        addresses.of(
            headers::getFirst,
            remote == null
                ? ""
                : remote.getAddress() == null
                    ? remote.getHostString()
                    : remote.getAddress().getHostAddress());
    var abuse = config.abuse().perIp();
    if (limits.exceeded("socket-open:" + address, abuse.socketOpens())
        || held(address) >= abuse.sockets()) {
      facts.refused("RATE_LIMITED", 429);
      socket.close(CloseStatus.POLICY_VIOLATION);
      return;
    }
    limitSend(socket, config.socket().sendTimeoutMs());
    sockets.put(socket.getId(), new Connection(socket, address));
  }

  /** Сколько сокетов адреса держит ядро: и живые, и те, с которыми оно ещё прощается. */
  private long held(String address) {
    return Stream.concat(
            sockets.values().stream(), departing.values().stream().filter(c -> !c.outbox.closed()))
        .filter(c -> address.equals(c.address))
        .count();
  }

  /**
   * Срок одной отправки — и для Tomcat тоже: иначе стоящую отправку, которую здесь уже бросили, он
   * держал бы свои двадцать секунд. У сокета доски правило то же, а срок свой. Подставной сессии в
   * тестах это не касается.
   */
  static void limitSend(WebSocketSession socket, long timeoutMs) {
    if (!(socket instanceof NativeWebSocketSession wrapper)) return;
    var session = wrapper.getNativeSession(jakarta.websocket.Session.class);
    if (session != null) session.getUserProperties().put(BLOCKING_SEND_TIMEOUT, timeoutMs);
  }

  /**
   * Сосчитать сокет, закрытый за отставание: очередь закрывается один раз, значит и считается он
   * однажды. Ушедший сам и тот, кто дочитал прощание, сюда не входят. Стоящую отправку прерывает и
   * секундный проход, и сам Tomcat — кто первым; срок у них один, а часы разные, отсюда запас.
   */
  private void countLost(Connection c) {
    boolean stuck =
        c.outbox.stuck(
            System.currentTimeMillis(), config.socket().sendTimeoutMs() - CLOCKS_APART_MS);
    if (c.droppedAt > 0) {
      if (stuck || c.closing == SLOW) farewells.incrementAndGet();
    } else if (c.outbox.overflowed()) overflowed.incrementAndGet();
    else if (stuck) slow.incrementAndGet();
  }

  /**
   * Закрыть соединение в своём потоке: закрытие само ходит в сеть и ждёт отправку, которая ещё
   * идёт, — с обычным кодом весь её срок, с любым другим Tomcat обрывает соединение почти сразу.
   */
  private void closeLater(WebSocketSession session, CloseStatus status) {
    try {
      fanOut.execute(
          () -> {
            try {
              if (status != SLOW || !cut(session)) session.close(status);
            } catch (Exception ignored) {
            }
          });
    } catch (RejectedExecutionException stopping) {
      // Ядро останавливается: соединения закроет сам контейнер.
    }
  }

  /**
   * Оборвать соединение того, кто не успевает: кадр закрытия — если он уходит сразу, и конец, не
   * дожидаясь ответа. Обычное закрытие ждёт его, сколько отведёт контейнер, а от того, кто не
   * читает, ждать нечего. Подставную сессию в тестах закрывают как обычно.
   *
   * @return оборвано ли
   */
  private static boolean cut(WebSocketSession session) {
    if (!(session instanceof NativeWebSocketSession wrapper)) return false;
    var tomcat = wrapper.getNativeSession(WsSession.class);
    if (tomcat == null) return false;
    var reason = new CloseReason(CloseCodes.getCloseCode(SLOW.getCode()), SLOW.getReason());
    tomcat.doClose(reason, reason, true);
    return true;
  }

  @Override
  protected void handleTextMessage(WebSocketSession socket, TextMessage message) throws Exception {
    var c = sockets.get(socket.getId());
    if (c == null) return;
    synchronized (c) {
      if (c.credential == null) {
        enter(c, message);
        return;
      }
      // Команда, которой ещё не ответили: отказ назовёт её номер.
      UUID asked = null;
      try {
        var body = Json.tree(message.getPayload());
        var type = body.path("type").asText();
        if (type.equals("ping")) {
          limits.member("ws-ping:" + c.participantId, 60);
          var requestId = body.path("requestId").asText("");
          if (requestId.length() > 64)
            throw new Problem(400, "INVALID_PING", "Связь со встречей сбилась. Обновите страницу");
          send(c, Map.of("type", "pong", "serverTime", rooms.now(), "requestId", requestId));
        } else if (type.equals("command")) {
          var command = Json.read(body.path("command").toString(), Contracts.Command.class);
          asked = command.commandId();
          limits.command(c.credential, command.type(), command.option(), command.only());
          if (!validator.validate(command).isEmpty())
            throw new Problem(
                400, "INVALID_COMMAND", "Это действие сейчас недоступно. Обновите страницу");
          var ack = commands.execute(c.roomId, c.credential, command, c.address);
          send(c, Map.of("type", "ack", "ack", ack));
          // Команда принята: если откажет досылка ниже, это уже не о ней.
          asked = null;
          // Остальным встречу разошлёт `published` — по событиям, зафиксированным командой.
          flush(c);
        } else
          throw new Problem(
              400, "UNKNOWN_COMMAND", "Сервер не знает этого действия. Обновите страницу");
      } catch (Problem e) {
        // Отказы защиты по сокету фильтр запросов не видит — в итог минуты аналитики их кладёт
        // сокет.
        facts.refused(e.code(), e.status());
        send(c, refusal(e, asked));
        // Отказ команде — не всегда отказ пропуску: сокет забирают только вместе с ним (Р-201).
        if ((e.status() == 403 || e.status() == 410) && (asked == null || !seated(c)))
          drop(c, CloseStatus.POLICY_VIOLATION);
      } catch (IllegalArgumentException e) {
        drop(c, CloseStatus.BAD_DATA);
      }
    }
  }

  /**
   * Цел ли пропуск сокета и место за ним: встреча идёт и читает его, как при входе, а человек в ней
   * или ждёт допуска. Одного входа мало: вышедшему и тому, чья встреча завершена, сокет открывается
   * — видом из-за двери, — но их команду отвергают уже насовсем, и сокет закрывается, как и прежде.
   *
   * <p>Спрашивают только после отказа {@code 403} или {@code 410} команде: код один и у отозванного
   * пропуска, и у карты, которой в руке уже нет. Частить такими отказами не даёт предел команд
   * участника ({@link RateLimits#command}): он считает и отказанные.
   */
  private boolean seated(Connection c) {
    try {
      var room = rooms.read(c.roomId);
      rooms.requireOpen(room);
      var member = rooms.reader(room, c.credential);
      if (member.status != RoomState.Status.WAITING) rooms.requireActive(room, member);
      return true;
    } catch (Problem lost) {
      return false;
    }
  }

  /**
   * Отказ пакетом: {@code status} — тот же, что у этого отказа по HTTP, {@code commandId} — номер
   * команды, на которую он отвечает. Без номера страница не знала бы, которой из её команд
   * отказали, ждала бы ответа и слала бы ту же ещё раз. Отказ не на команду номера не несёт.
   */
  private static Map<String, Object> refusal(Problem e, UUID commandId) {
    var packet = new LinkedHashMap<String, Object>();
    packet.put("type", "error");
    packet.put("code", e.code());
    packet.put("message", e.getMessage());
    packet.put("status", e.status());
    if (commandId != null) packet.put("commandId", commandId);
    return packet;
  }

  /** Попыток войти у одного сокета: вторую не дожидается никто — отказ закрывает сокет. */
  static final int AUTH_ATTEMPTS = 1;

  /**
   * Вход в сокет — первым пакетом {@code auth} и с одной попытки (R236, {@code
   * docs/architecture/core-scale.md} §6).
   *
   * <p>ЛЮБОЙ ОТКАЗ ЗАКРЫВАЕТ СОКЕТ: нет такой встречи, чужой пропуск, история удалена, пропуск
   * вышедшего из встречи беседы ({@code TELEGRAM_ONLY}, {@link RoomService#reader}), слишком частые
   * входы участника, не {@code auth} первым пакетом, мусор вместо пакета. Раньше сокет закрывался
   * только на «доступ закрыт» и «история удалена», и за пять секунд жизни безымянного сокета в него
   * помещалось сколько угодно попыток — каждая с чтением комнаты из базы. Теперь попытка у сокета
   * одна ({@link #AUTH_ATTEMPTS}), сокет после отказа забыт сразу, не дожидаясь закрытия, а сколько
   * сокетов открывает адрес — считает предел у двери ({@link #afterConnectionEstablished}).
   */
  private void enter(Connection c, TextMessage message) {
    if (++c.attempts > AUTH_ATTEMPTS) {
      drop(c, CloseStatus.POLICY_VIOLATION);
      return;
    }
    try {
      var body = Json.tree(message.getPayload());
      if (!body.path("type").asText().equals("auth")) throw Problem.forbidden();
      String id = UUID.fromString(body.path("roomId").asText()).toString();
      String credential = body.path("credential").asText();
      var room = rooms.read(id);
      var member = rooms.reader(room, credential);
      limits.member("ws:" + member.id, 60);
      c.roomId = id;
      c.credential = credential;
      c.participantId = member.id;
      c.sequence = body.path("after").asLong(-1);
      oneTooMany(c);
      send(
          c,
          Map.of("type", "authenticated", "participantId", member.id, "liveAfter", room.sequence));
      flush(c);
    } catch (Problem e) {
      facts.refused(e.code(), e.status());
      // Вошедшему отказ после входа (первая рассылка) сокет не отнимает — как у команд.
      if (c.credential != null && e.status() != 403 && e.status() != 410) {
        send(c, refusal(e, null));
        return;
      }
      send(c, refusal(e, null));
      drop(c, CloseStatus.POLICY_VIOLATION);
    } catch (IllegalArgumentException e) {
      drop(c, CloseStatus.BAD_DATA);
    }
  }

  /**
   * Забыть сокет сразу — следующий его пакет ядро уже не читает — и закрыть, дослав принятое:
   * причина отказа обязана дойти раньше закрытия. Закрывает тот, кто забыл первым. Прощание
   * записывается до {@code finish}: пустая очередь закрывается тут же в другом потоке, и запись,
   * сделанная после, пережила бы сам сокет.
   */
  private void drop(Connection c, CloseStatus status) {
    if (sockets.remove(c.socket.getId()) == null) return;
    c.closing = status;
    c.droppedAt = System.currentTimeMillis();
    departing.put(c.socket.getId(), c);
    c.outbox.finish();
  }

  /**
   * Очередь сокета уже закрыта (переполнилась или соединение оборвалось) — забыть его и пройти
   * мимо.
   */
  private boolean gone(Connection c) {
    if (!c.outbox.closed()) return false;
    sockets.remove(c.socket.getId());
    return true;
  }

  /**
   * Комната изменилась сама, без команды: вышел срок хода за столом, истекло восстановление.
   *
   * <p>Раньше такое доезжало до людей секундным проходом {@link #catchUp()} — для встречи это
   * незаметно, для карточного стола это «подвисло». Слушаем <b>после фиксации</b> транзакции:
   * снимок, разосланный до записи, был бы предыдущим.
   */
  @org.springframework.transaction.event.TransactionalEventListener(fallbackExecution = true)
  public void roomChanged(dev.mikki.stream.room.RoomChanged event) {
    deliver(event.roomId());
  }

  /**
   * В журнал комнаты записаны события (после фиксации): своим сокетам — сразу, другим узлам — через
   * Redis.
   *
   * <p>Раньше и свои сокеты узнавали о событии только из Redis — эхом собственного сообщения: Redis
   * медлит (steal хоста, 500 мс таймаут команды) — встреча ждёт его или секундного прохода {@link
   * #catchUp()}, а таймаут {@code PUBLISH} в потоке сокета ещё и закрывал сокет отправителя.
   * Команды по HTTP не рассылались вовсе — до прохода.
   */
  @org.springframework.context.event.EventListener
  public void published(RoomEventsPublished event) {
    deliver(event.roomId());
  }

  private void deliver(String roomId) {
    flushSoon(roomId);
    if (config.redisEnabled())
      fanOut.execute(
          () -> {
            try {
              redis.convertAndSend("room-events", node + " " + roomId);
            } catch (RuntimeException e) {
              // Другие узлы догонят своим проходом; своим сокетам всё уже разослано.
            }
          });
  }

  /**
   * Сообщение Redis: «узел комната» (прежние версии слали одну комнату). Своё пропускается — эти
   * сокеты получили события раньше, чем сообщение вернулось.
   */
  public void remote(String message) {
    var roomId = roomOf(message, node);
    if (roomId != null) flushSoon(roomId);
  }

  /** Комната из сообщения Redis, или {@code null}, если его прислал этот же узел. */
  static String roomOf(String message, String node) {
    var space = message.indexOf(' ');
    if (space < 0) return message;
    return message.substring(0, space).equals(node) ? null : message.substring(space + 1);
  }

  private void flushSoon(String roomId) {
    if (pending.add(roomId)) {
      deliveries.incrementAndGet();
      fanOut.execute(
          () -> {
            try {
              pending.remove(roomId);
              flushRoom(roomId);
            } finally {
              deliveries.decrementAndGet();
            }
          });
    }
  }

  /**
   * Нет рассылок ни в очереди, ни в работе, и очереди сокетов пусты — и живых, и тех, с кем ядро
   * прощается: тесту — знать, что всё зафиксированное ушло в сеть.
   */
  boolean quiet() {
    return deliveries.get() == 0
        && Stream.of(sockets, departing)
            .flatMap(held -> held.values().stream())
            .allMatch(c -> c.outbox.idle());
  }

  /** Сокеты, закрытые потому, что отправка стояла дольше срока, — с подъёма ядра. */
  long slow() {
    return slow.get();
  }

  /** Сокеты, закрытые потому, что переполнилась очередь, — с подъёма ядра. */
  long overflowed() {
    return overflowed.get();
  }

  /** Прощания, оборванные сроком: сокет не дочитал принятое, — с подъёма ядра. */
  long farewells() {
    return farewells.get();
  }

  /** Досылки, пропущенные потому, что сокет не выбрал очередь, — с подъёма ядра. */
  long skipped() {
    return skipped.get();
  }

  /** Пакеты шифрования этого вида, положенные в очереди сокетов, — с подъёма ядра. */
  long relayed(E2eePost kind) {
    return relayed.get(kind.word).get();
  }

  /**
   * Пакеты шифрования, которых сокет адресата не взял — закрыт, прощается или сбоит, — с подъёма
   * ядра.
   */
  long unrelayed() {
    return unrelayed.get();
  }

  /**
   * Пакеты шифрования, которым не хватило места в полосе адресата: не взятые и вытесненные из неё,
   * — с подъёма ядра.
   */
  long crowded() {
    return crowded.get();
  }

  /** Сколько сокетов держит ядро — тестам. */
  int open() {
    return sockets.size();
  }

  /** Сколько сокетов ядро отпустило, но ещё досылает им принятое. */
  int departing() {
    return departing.size();
  }

  /** Соединения, которые держит ядро, — тестам. */
  List<Connection> connections() {
    return List.copyOf(sockets.values());
  }

  /** Соединение этой сессии, пока ядро его держит, — тестам. */
  Connection connection(String sessionId) {
    return sockets.get(sessionId);
  }

  @jakarta.annotation.PreDestroy
  void stopFanOut() {
    fanOut.shutdown();
  }

  /**
   * Кадр превью показа (R07/R80): мимо журнала событий и снимка — только открытым сокетам тех, кто
   * во встрече, кроме самого показывающего. Опоздавший получит следующий кадр через несколько
   * секунд.
   */
  @org.springframework.context.event.EventListener
  public void preview(ScreenPreview preview) {
    // Не в потоке команды: она держит замок строки комнаты, а сокет зрителя держит свой замок, пока
    // ждёт
    // ту же строку, — замки навстречу друг другу, и встреча вставала намертво (ревью 01.11.2026).
    fanOut.execute(() -> sendPreview(preview));
  }

  /**
   * Кадр получают те, кто во встрече ({@link RoomService.Pass#inside}): ожидающий у двери и
   * вышедший тоже держат сокет, а превью — такая же жизнь встречи, как лента. Комната читается один
   * раз на кадр, и только если его есть кому слать; статус — на момент кадра: впустили человека —
   * следующий придёт и ему. Не прочиталась (встречу убрали, база молчит) — кадр пропадает: через
   * несколько секунд будет новый. Текст собирается один на всех, а у того, кто не успевает, ждущий
   * кадр заменяется этим.
   */
  void sendPreview(ScreenPreview preview) {
    RoomService.Pass pass = null;
    Latest frame = null;
    for (var c : sockets.values())
      if (preview.roomId().equals(c.roomId) && !preview.participantId().equals(c.participantId)) {
        if (pass == null)
          try {
            pass = rooms.pass(preview.roomId());
          } catch (RuntimeException e) {
            return;
          }
        if (!pass.inside(c.participantId)) continue;
        if (frame == null)
          frame =
              new Latest(
                  "preview:" + preview.participantId(),
                  Json.write(
                      Map.of(
                          "type",
                          "preview",
                          "participantId",
                          preview.participantId(),
                          "image",
                          preview.image())));
        // Замок — ради порядка: пока идёт вход, кадр не должен обогнать `authenticated`.
        synchronized (c) {
          c.outbox.ephemeral(frame);
        }
      }
  }

  /**
   * Сообщение шифрования — каждому сокету его адресатов: общее тело и, если строке есть пакет,
   * только её пакет. Кто адресат, решено под замком комнаты ({@link E2eeCast#to}).
   *
   * <p>В ПОТОКЕ КОМАНДЫ, а не через {@code fanOut}: там поток на задание, и двое сообщений одного
   * отправителя обогнали бы друг друга. Держатся при этом замок строки комнаты и, если команда
   * пришла сокетом, замок соединения отправителя, — поэтому чужой замок соединения здесь брать
   * нельзя: его держит тот, кто сам ждёт строку комнаты, и замки встали бы навстречу друг другу,
   * как у превью ({@link #preview}). Ни базы, ни сети здесь тоже нет: класть в очередь можно из
   * любого потока и под любым замком ({@link Outbox}).
   *
   * <p>КТО ЕЩЁ ВХОДИТ, пакета не получает ({@link Connection#synced}): без замка соединения порядок
   * «сначала {@code authenticated} и снимок» иначе не удержать. Сокет, открытый мгновением позже,
   * не получил бы его тоже; недостающее клиент после входа просит сам.
   *
   * <p>СВОЯ ПОЛОСА ({@link Outbox#relay}): чужое пересылаемое не должно задерживать ни события
   * встречи, ни пересылаемое других. Порог досылки ({@link #skip}) его не видит и на него не
   * смотрит. Чему в полосе не хватило места, пришедшему или ждавшему, то потеряно и сосчитано;
   * сокет из-за этого не закрывается. Отправителю о потере не говорят: недостающее просит
   * получатель. Отметка «я здесь» ждёт там же, но важна последняя: новая заменяет ту, что ещё не
   * ушла.
   *
   * <p>НЕ БРОСАЕТ: исключение отсюда сорвало бы команду отправителя. Сбой одного соединения не
   * мешает остальным, а в журнал приложения идут вид и класс исключения — его текст мог бы
   * повторить содержимое.
   */
  @org.springframework.context.event.EventListener
  public void cast(E2eeCast cast) {
    String common = null;
    var own = new HashMap<String, String>();
    for (var c : sockets.values())
      try {
        if (!c.synced || !cast.roomId().equals(c.roomId) || !cast.to().contains(c.participantId))
          continue;
        var box = cast.boxes().get(c.participantId);
        String text;
        if (box != null) text = own.computeIfAbsent(c.participantId, _ -> packet(cast, box));
        else {
          if (common == null) common = packet(cast, null);
          text = common;
        }
        // Отметка «я здесь»: важна последняя.
        boolean latest = cast.kind().equals(E2eePost.BEAT.word);
        var outcome = c.outbox.relay(cast.from(), text, latest);
        // Место пришедшему могли уступить ждавшие: они потеряны так же, как то, чему места не
        // нашлось.
        crowded.addAndGet(outcome.displaced());
        switch (outcome.outcome()) {
          case QUEUED -> relayed.get(cast.kind()).incrementAndGet();
          case DROPPED -> crowded.incrementAndGet();
          case CLOSED -> {
            unrelayed.incrementAndGet();
            gone(c);
          }
        }
      } catch (RuntimeException e) {
        unrelayed.incrementAndGet();
        log.warn(
            "Сообщение шифрования ({}) одному из сокетов не доставлено: {}",
            cast.kind(),
            e.getClass().getName());
      }
  }

  private static String packet(E2eeCast cast, String box) {
    var packet = new LinkedHashMap<String, String>();
    packet.put("type", "e2ee");
    packet.put("kind", cast.kind());
    packet.put("from", cast.from());
    packet.put("data", cast.data());
    if (box != null) packet.put("box", box);
    return Json.write(packet);
  }

  /**
   * Проход по сокетам встречи. Комната читается один раз на весь проход ({@link RoomService#pass}),
   * события переводятся в JSON один раз на всех: раньше и то и другое делалось на каждый сокет, и
   * одно сообщение в комнате на сорок пять человек стоило девяноста запросов к базе. Сети проход не
   * ждёт: он раскладывает готовое по очередям сокетов.
   */
  public void flushRoom(String id) {
    flushRoom(id, () -> rooms.pass(id));
  }

  /** Проход, который читает комнату не сам, — тесту: дать ему комнату старее, чем знает сокет. */
  void flushRoom(String id, Supplier<RoomService.Pass> read) {
    RoomService.Pass pass = null;
    var packets = new HashMap<Long, String>();
    for (var c : sockets.values())
      if (id.equals(c.roomId) && !gone(c))
        synchronized (c) {
          try {
            if (pass == null) pass = read.get();
            flush(c, pass, packets);
          } catch (Exception e) {
            drop(c, CloseStatus.NORMAL);
          }
        }
  }

  private void flush(Connection c) {
    if (skip(c)) return;
    flush(c, rooms.pass(c.roomId), new HashMap<>());
  }

  /** Очередь сокета выше порога досылки: ни класть ему новое, ни читать ради него незачем. */
  private boolean skip(Connection c) {
    if (!c.synced || c.outbox.pending() <= config.socket().backlogBytes()) return false;
    skipped.incrementAndGet();
    c.behind = true;
    return true;
  }

  /**
   * Дослать сокету то, чего у него ещё нет. Сокету, который не выбирает очередь, новое не кладётся
   * и его номер не двигается: в памяти ядра ждёт не больше порога и одной досылки, а остальное
   * догонит ближайший проход, когда очередь разберётся ({@link #catchUp}). Ответы на свои пакеты
   * порог не задерживает.
   *
   * <p>НОМЕРА ИДУТ ТОЛЬКО ВПЕРЁД. Сокет мог обогнать проход — его дослала своя команда или вход:
   * комната прохода для него уже старая, снимок из неё отбросил бы человека назад, и ему не уходит
   * ничего. Более новое разошлёт проход, который за ним и придёт. Первая досылка номеру не верит:
   * его назвал клиент, и после подъёма резерва он бывает больше, чем есть у комнаты, — снимок
   * уходит любой.
   */
  private void flush(Connection c, RoomService.Pass pass, Map<Long, String> packets) {
    if (skip(c) || c.synced && pass.sequence() < c.sequence) return;
    var replay = pass.replay(c.credential, c.sequence);
    if (replay.reset()) {
      send(c, Map.of("type", "snapshot", "snapshot", replay.snapshot()));
      c.sequence = replay.snapshot().sequence();
    } else
      for (var event : replay.events()) {
        if (event.sequence() <= c.sequence) continue;
        c.outbox.reliable(
            packets.computeIfAbsent(
                event.sequence(), _ -> Json.write(Map.of("type", "event", "event", event))));
        c.sequence = event.sequence();
      }
    c.synced = true;
    c.behind = false;
  }

  private void send(Connection c, Object value) {
    c.outbox.reliable(Json.write(value));
  }

  /**
   * У участника не больше {@code abuse.per-member.sockets} сокетов: лишний закрывает самый старый.
   * Вторая вкладка и переподключение после сна остаются законными, а шестьсот сокетов одного ключа
   * — нет.
   */
  private void oneTooMany(Connection fresh) {
    var same =
        sockets.values().stream()
            .filter(c -> c != fresh && fresh.participantId.equals(c.participantId))
            .sorted(Comparator.comparingLong(c -> c.openedAt))
            .toList();
    int extra = same.size() + 1 - config.abuse().perMember().sockets();
    for (int i = 0; i < extra; i++) drop(same.get(i), CloseStatus.POLICY_VIOLATION);
  }

  /**
   * Догнать отставшие сокеты. В базу ходит только тот, чей номер меньше последнего события комнаты
   * ({@link RoomService#latest}) или кому досылку пропустили: простаивающие сокеты не стоят ни
   * одного запроса. Раньше каждый открытый сокет делал здесь два запроса в секунду (A13).
   *
   * <p>Здесь же — конец терпению: сокет, у которого одна отправка стоит дольше {@code
   * stream.socket.send-timeout-ms}, закрывается, и ждавшее его стирается сразу — досылать некуда.
   * Тот же срок — у прощания, но на всю очередь разом: у сокета, который ядро уже отпустило, она не
   * живёт дольше, с какой бы скоростью её ни читали.
   */
  @Scheduled(fixedDelay = 1000)
  public void catchUp() {
    for (var c : departing.values()) {
      if (!c.outbox.closed()
          && System.currentTimeMillis() - c.droppedAt >= config.socket().sendTimeoutMs()) {
        c.closing = SLOW;
        c.outbox.close();
      }
      if (c.outbox.closed()) departing.remove(c.socket.getId());
    }
    for (var c : sockets.values()) {
      if (gone(c)) continue;
      if (c.outbox.stuck(System.currentTimeMillis(), config.socket().sendTimeoutMs())) {
        c.outbox.close();
        gone(c);
        continue;
      }
      synchronized (c) {
        try {
          if (c.credential != null) {
            if (c.behind || rooms.latest(c.roomId) > c.sequence) flush(c);
          } else if (System.currentTimeMillis() - c.openedAt > 5000) drop(c, CloseStatus.NORMAL);
        } catch (Exception e) {
          drop(c, CloseStatus.NORMAL);
        }
      }
    }
  }

  /**
   * Страховка редким проходом: событие, записанное другим экземпляром ядра, этот процесс видит
   * только по сообщению Redis, а сообщение может потеряться. Раз в пятнадцать секунд — и сокет
   * узнаёт его, как узнавал раньше каждую секунду.
   *
   * <p>ОДИН ЗАПРОС НА ПРОХОД, А НЕ ДВА НА СОКЕТ. Раньше проход читал базу для каждого сокета — на
   * тысяче сокетов это две тысячи запросов пачкой, почти всегда впустую. Теперь он спрашивает у
   * журнала событий последние номера комнат, у которых здесь есть сокеты ({@link
   * RoomService#stored}), и догоняет только отставшие; сокет, у которого номер не отстал, базы не
   * касается.
   */
  @Scheduled(fixedDelay = 15000)
  public void sweep() {
    var open = new HashSet<String>();
    for (var c : sockets.values()) if (c.credential != null) open.add(c.roomId);
    if (open.isEmpty()) return;
    var stored = rooms.stored(open);
    for (var c : sockets.values())
      synchronized (c) {
        try {
          if (c.credential != null && stored.getOrDefault(c.roomId, -1L) > c.sequence) flush(c);
        } catch (Exception e) {
          drop(c, CloseStatus.NORMAL);
        }
      }
  }

  @Override
  public void afterConnectionClosed(WebSocketSession socket, CloseStatus status) {
    for (var held : List.of(sockets, departing)) {
      var c = held.remove(socket.getId());
      if (c != null) c.outbox.close();
    }
  }
}
