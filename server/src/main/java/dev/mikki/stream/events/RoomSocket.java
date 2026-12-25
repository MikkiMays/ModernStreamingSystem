package dev.mikki.stream.events;

import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.application.CommandDispatcher;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.room.*;
import dev.mikki.stream.shared.*;
import jakarta.validation.Validator;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.*;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Component
public class RoomSocket extends TextWebSocketHandler {
  private static final class Connection {
    final WebSocketSession socket;
    final long openedAt = System.currentTimeMillis();
    final String address;
    String roomId, credential, participantId;
    long sequence = -1;

    /** Сколько раз сокет пробовал войти ({@code auth}). */
    int attempts;

    Connection(WebSocketSession session, String address) {
      socket = new ConcurrentWebSocketSessionDecorator(session, 5000, 262144);
      this.address = address;
    }
  }

  private final Map<String, Connection> sockets = new ConcurrentHashMap<>();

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
   * проход читает базу для каждого сокета встречи, и отправитель его ждать не должен.
   */
  private final ExecutorService fanOut = Executors.newVirtualThreadPerTaskExecutor();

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
        || sockets.values().stream().filter(c -> address.equals(c.address)).count()
            >= abuse.sockets()) {
      facts.refused("RATE_LIMITED", 429);
      socket.close(CloseStatus.POLICY_VIOLATION);
      return;
    }
    sockets.put(socket.getId(), new Connection(socket, address));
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
          limits.command(c.credential, command.type());
          if (!validator.validate(command).isEmpty())
            throw new Problem(
                400, "INVALID_COMMAND", "Это действие сейчас недоступно. Обновите страницу");
          var ack = commands.execute(c.roomId, c.credential, command, c.address);
          send(c, Map.of("type", "ack", "ack", ack));
          // Остальным встречу разошлёт `published` — по событиям, зафиксированным командой.
          flush(c);
        } else
          throw new Problem(
              400, "UNKNOWN_COMMAND", "Сервер не знает этого действия. Обновите страницу");
      } catch (Problem e) {
        // Отказы защиты по сокету фильтр запросов не видит — в итог минуты аналитики их кладёт
        // сокет.
        facts.refused(e.code(), e.status());
        send(c, Map.of("type", "error", "code", e.code(), "message", e.getMessage()));
        if (e.status() == 403 || e.status() == 410) c.socket.close(CloseStatus.POLICY_VIOLATION);
      } catch (IllegalArgumentException e) {
        c.socket.close(CloseStatus.BAD_DATA);
      }
    }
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
  private void enter(Connection c, TextMessage message) throws Exception {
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
        send(c, Map.of("type", "error", "code", e.code(), "message", e.getMessage()));
        return;
      }
      try {
        send(c, Map.of("type", "error", "code", e.code(), "message", e.getMessage()));
      } finally {
        drop(c, CloseStatus.POLICY_VIOLATION);
      }
    } catch (IllegalArgumentException e) {
      drop(c, CloseStatus.BAD_DATA);
    }
  }

  /** Забыть сокет сразу и закрыть: следующий его пакет ядро уже не читает. */
  private void drop(Connection c, CloseStatus status) {
    sockets.remove(c.socket.getId());
    try {
      c.socket.close(status);
    } catch (Exception ignored) {
    }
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

  /** Нет ли рассылок в очереди и в работе: тесту — знать, что всё зафиксированное разослано. */
  boolean quiet() {
    return deliveries.get() == 0;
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
   * несколько секунд будет новый.
   */
  void sendPreview(ScreenPreview preview) {
    RoomService.Pass pass = null;
    for (var c : sockets.values())
      if (preview.roomId().equals(c.roomId) && !preview.participantId().equals(c.participantId)) {
        if (pass == null)
          try {
            pass = rooms.pass(preview.roomId());
          } catch (RuntimeException e) {
            return;
          }
        if (!pass.inside(c.participantId)) continue;
        synchronized (c) {
          try {
            send(
                c,
                Map.of(
                    "type",
                    "preview",
                    "participantId",
                    preview.participantId(),
                    "image",
                    preview.image()));
          } catch (Exception e) {
            close(c);
          }
        }
      }
  }

  /**
   * Проход по сокетам встречи. Комната читается один раз на весь проход ({@link RoomService#pass}),
   * события переводятся в JSON один раз на всех: раньше и то и другое делалось на каждый сокет, и
   * одно сообщение в комнате на сорок пять человек стоило девяноста запросов к базе.
   */
  public void flushRoom(String id) {
    RoomService.Pass pass = null;
    var packets = new HashMap<Long, TextMessage>();
    for (var c : sockets.values())
      if (id.equals(c.roomId))
        synchronized (c) {
          try {
            if (pass == null) pass = rooms.pass(id);
            // Сокет обогнал проход — его дослала своя команда или вход: комната прохода для него
            // уже старая, и снимок из неё отбросил бы человека назад. Ему — свежее чтение.
            flush(c, c.sequence > pass.sequence() ? rooms.pass(id) : pass, packets);
          } catch (Exception e) {
            close(c);
          }
        }
  }

  private void flush(Connection c) throws Exception {
    flush(c, rooms.pass(c.roomId), new HashMap<>());
  }

  private void flush(Connection c, RoomService.Pass pass, Map<Long, TextMessage> packets)
      throws Exception {
    var replay = pass.replay(c.credential, c.sequence);
    if (replay.reset()) {
      send(c, Map.of("type", "snapshot", "snapshot", replay.snapshot()));
      c.sequence = replay.snapshot().sequence();
    } else
      for (var event : replay.events()) {
        send(
            c,
            packets.computeIfAbsent(
                event.sequence(), _ -> packet(Map.of("type", "event", "event", event))));
        c.sequence = event.sequence();
      }
  }

  private static TextMessage packet(Object value) {
    return new TextMessage(Json.write(value));
  }

  private void send(Connection c, Object value) throws Exception {
    send(c, packet(value));
  }

  private void send(Connection c, TextMessage packet) throws Exception {
    if (c.socket.isOpen()) c.socket.sendMessage(packet);
  }

  private void close(Connection c) {
    try {
      c.socket.close();
    } catch (Exception ignored) {
    }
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
    for (int i = 0; i < extra; i++) {
      var old = same.get(i);
      sockets.remove(old.socket.getId());
      try {
        old.socket.close(CloseStatus.POLICY_VIOLATION);
      } catch (Exception ignored) {
      }
    }
  }

  /**
   * Догнать отставшие сокеты. В базу ходит только тот, чей номер меньше последнего события комнаты
   * ({@link RoomService#latest}): простаивающие сокеты не стоят ни одного запроса. Раньше каждый
   * открытый сокет делал здесь два запроса в секунду (A13).
   */
  @Scheduled(fixedDelay = 1000)
  public void catchUp() {
    for (var c : sockets.values())
      synchronized (c) {
        try {
          if (c.credential != null) {
            if (rooms.latest(c.roomId) > c.sequence) flush(c);
          } else if (System.currentTimeMillis() - c.openedAt > 5000) close(c);
        } catch (Exception e) {
          close(c);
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
          close(c);
        }
      }
  }

  @Override
  public void afterConnectionClosed(WebSocketSession socket, CloseStatus status) {
    sockets.remove(socket.getId());
  }
}
