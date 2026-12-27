package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.board.BoardRooms;
import dev.mikki.stream.board.Outbox;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.zip.Inflater;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Длинное сообщение уходит частями, и срок отправки — на часть (Р-188): на настоящем Tomcat и
 * настоящем TCP. Подставная сессия не знает главного — на что действует собственный срок Tomcat и
 * переживают ли части сжатие.
 *
 * <p>Читатель здесь медленный, но не вставший: сообщение целиком идёт к нему втрое дольше срока.
 * Буфер отправки у сервера мал нарочно ({@link RealConnections.SmallBuffers}): с большим и часть
 * ждала бы дольше.
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "spring.datasource.url=jdbc:h2:mem:parts;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.socket.send-timeout-ms=1500",
      "stream.board.send-timeout-ms=" + SocketPartsTest.BOARD_TIMEOUT,
      "stream.abuse.per-ip.sockets=1000",
      "stream.abuse.per-ip.socket-opens=off"
    })
@ActiveProfiles("local")
class SocketPartsTest extends RealConnections {
  static final int SEND_TIMEOUT = 1500;

  /** У доски срок свой и другой: взятый у встречи был бы виден. */
  static final int BOARD_TIMEOUT = 4000;

  /** Байт в секунду. Часть занимает десятую долю срока — запас на занятую машину. */
  static final int RATE = 100_000;

  /** Длина сообщения, в знаках: сжатое, оно всё равно идёт втрое дольше срока. */
  static final int LONG = 750_000;

  @Autowired RoomService rooms;
  @Autowired RoomSocket socket;
  @Autowired BoardSocket board;
  @Autowired BoardRooms boards;
  @Autowired MeterRegistry registry;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;

  @AfterEach
  void everyoneLeft() {
    RoomSocketStallTest.until(
        () -> socket.open() + socket.departing() == 0, 10_000, "сокеты закрыты");
  }

  /**
   * Текст, который почти не сжимается, а знак из двух половин стоит у него ровно на границе части.
   */
  static String noise(int length) {
    var random = new Random(length);
    var text = new StringBuilder(length);
    var letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    while (text.length() < length) text.append(letters.charAt(random.nextInt(letters.length())));
    for (int i = 100; i < length; i += 100) text.setCharAt(i, 'ю');
    text.replace(16_383, 16_385, "\uD83D\uDE00");
    return text.toString();
  }

  /** Поток, который отдаёт не больше {@link #RATE} байт в секунду. Простой впрок не копится. */
  static final class Throttled extends InputStream {
    private final InputStream from;
    private long free = System.nanoTime();

    Throttled(InputStream from) {
      this.from = from;
    }

    @Override
    public int read() throws IOException {
      var one = new byte[1];
      return read(one, 0, 1) < 0 ? -1 : one[0] & 0xFF;
    }

    @Override
    public int read(byte[] into, int offset, int length) throws IOException {
      try {
        TimeUnit.NANOSECONDS.sleep(free - System.nanoTime());
      } catch (InterruptedException e) {
        throw new IOException(e);
      }
      int read = from.read(into, offset, Math.min(length, 2048));
      free = Math.max(free, System.nanoTime()) + read * 1_000_000_000L / RATE;
      return read;
    }
  }

  /** Участник на медленной связи. Кадры собирает по протоколу и чужого посреди не прощает. */
  final class Slow extends Raw {
    private final DataInputStream in = new DataInputStream(new Throttled(raw.getInputStream()));
    private final Inflater inflater;

    /** Из скольких кадров было последнее сообщение. */
    int frames;

    Slow(String path, String auth, boolean deflate) throws Exception {
      super(path, deflate ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : "", auth, 32_768);
      assertThat(handshake.contains("permessage-deflate")).as("сжатие").isEqualTo(deflate);
      inflater = deflate ? new Inflater(true) : null;
    }

    /** Следующее сообщение — целиком. */
    String message() throws Exception {
      var body = new ByteArrayOutputStream();
      boolean compressed = false;
      frames = 0;
      while (true) {
        int head = in.readUnsignedByte();
        long length = in.readUnsignedByte();
        if (length == 126) length = in.readUnsignedShort();
        else if (length == 127) length = in.readLong();
        var payload = in.readNBytes((int) length);
        int opcode = head & 0xF;
        if (opcode == 8)
          throw new IOException("Сервер закрыл: " + ByteBuffer.wrap(payload).getShort());
        if (opcode > 8) continue;
        assertThat(opcode).as("вид кадра %d", frames).isEqualTo(frames == 0 ? 1 : 0);
        if (frames++ == 0) compressed = (head & 0x40) != 0;
        else assertThat(head & 0x40).as("отметка сжатия — только у первого кадра").isZero();
        body.write(payload);
        if ((head & 0x80) != 0) break;
      }
      assertThat(compressed).as("сообщение сжато").isEqualTo(inflater != null);
      return StandardCharsets.UTF_8
          .newDecoder()
          .decode(ByteBuffer.wrap(compressed ? inflate(body) : body.toByteArray()))
          .toString();
    }

    /** По протоколу у сжатого сообщения отрезан конец — его возвращают перед разжатием. */
    private byte[] inflate(ByteArrayOutputStream body) throws Exception {
      body.write(new byte[] {0, 0, -1, -1});
      inflater.setInput(body.toByteArray());
      var text = new ByteArrayOutputStream();
      var some = new byte[8192];
      for (int read; (read = inflater.inflate(some)) > 0; ) text.write(some, 0, read);
      return text.toByteArray();
    }

    /** Читать дальше, пока не придут все эти сообщения, — и вернуть, что пришло. */
    CompletableFuture<List<String>> messages(int count) {
      var received = new CompletableFuture<List<String>>();
      Thread.ofVirtual()
          .start(
              () -> {
                try {
                  var texts = new ArrayList<String>();
                  while (texts.size() < count) texts.add(message());
                  received.complete(texts);
                } catch (Throwable e) {
                  received.completeExceptionally(e);
                }
              });
      return received;
    }
  }

  static String type(String message) {
    return Json.tree(message).path("type").asText();
  }

  Admission create() {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
  }

  /** Вошёл во встречу и прочитал первый снимок. */
  Slow member(Admission who, boolean deflate) throws Exception {
    var slow = new Slow("/api/v1/events", auth(who, -1), deflate);
    assertThat(type(slow.message())).isEqualTo("authenticated");
    assertThat(type(slow.message())).isEqualTo("snapshot");
    return slow;
  }

  /**
   * Длинное и следом обычное: оба приходят целыми. {@code pass} — проход, который закрывает
   * вставших: всё это время он должен считать, что сокет не встал.
   */
  void arrivesWhole(Slow slow, Outbox<?> outbox, Runnable pass) throws Exception {
    var text = noise(LONG);
    var after = "Следующее \uD83D\uDE00";
    var received = slow.messages(2);
    long put = System.currentTimeMillis();
    assertThat(outbox.reliable(text)).isTrue();
    assertThat(outbox.reliable(after)).isTrue();
    while (!outbox.idle() && !received.isDone()) {
      pass.run();
      Thread.sleep(20);
    }
    long took = System.currentTimeMillis() - put;
    var texts = received.get(20, TimeUnit.SECONDS);
    // Не `isEqualTo`: при расхождении он печатал бы сотни тысяч знаков.
    assertThat(texts.getFirst().equals(text)).as("длинное — то же самое").isTrue();
    assertThat(texts.getLast()).isEqualTo(after);
    assertThat(outbox.closed()).isFalse();
    // Втрое дольше срока встречи — и дольше срока доски.
    assertThat(took).as("целиком — дольше срока").isGreaterThan(3 * SEND_TIMEOUT);
    LoggerFactory.getLogger(getClass()).info("Длинное сообщение шло {} мс", took);
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aSlowReaderGetsALongMessageWhole(boolean deflate) throws Exception {
    double lost = RoomSocketStallTest.lost(registry, "slow");
    try (var slow = member(create(), deflate)) {
      arrivesWhole(slow, socket.connections().getFirst().outbox, socket::catchUp);
      assertThat(RoomSocketStallTest.lost(registry, "slow")).isEqualTo(lost);
    }
  }

  /** Вошёл за доску и прочитал её сцену. */
  Slow atTheBoard(Admission host, boolean deflate) throws Exception {
    rooms.command(
        host.roomId(),
        host.credential(),
        new Command(UUID.randomUUID(), "board.open", null, null, 0));
    var auth =
        Json.write(
            Map.of("type", "auth", "roomId", host.roomId(), "credential", host.credential()));
    var slow = new Slow("/api/v1/board", auth, deflate);
    assertThat(type(slow.message())).isEqualTo("hello");
    assertThat(type(slow.message())).isEqualTo("scene");
    return slow;
  }

  /** Очередь единственного сокета за этой доской. */
  Outbox<?> boardOutbox(Admission host) {
    return ((BoardSocket.Peer) boards.hub(host.roomId()).peers().getFirst()).outbox;
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aSlowReaderAtTheBoardGetsALongMessageWhole(boolean deflate) throws Exception {
    var host = create();
    try (var slow = atTheBoard(host, deflate)) {
      arrivesWhole(slow, boardOutbox(host), board::recheck);
    }
  }

  /** Медленному — сколько угодно, вставшему — срок: перестал читать посреди сообщения и закрыт. */
  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aReaderWhoStopsInTheMiddleIsLetGo(boolean deflate) throws Exception {
    double lost = RoomSocketStallTest.lost(registry, "slow");
    try (var slow = member(create(), deflate)) {
      var outbox = socket.connections().getFirst().outbox;
      assertThat(outbox.reliable(noise(LONG))).isTrue();
      slow.in.readNBytes(RATE);
      long stopped = System.currentTimeMillis();
      assertThat(outbox.closed()).as("пока читал, был на месте").isFalse();
      // Срок, секундный проход, который его замечает, и запас на занятую машину.
      RoomSocketStallTest.until(() -> socket.open() == 0, SEND_TIMEOUT + 3000, "сокет закрыт");
      long dropped = System.currentTimeMillis() - stopped;
      RoomSocketStallTest.until(slow::closedByServer, 5000, "соединение закончено");
      assertThat(RoomSocketStallTest.lost(registry, "slow")).isEqualTo(lost + 1);
      LoggerFactory.getLogger(getClass()).info("Вставший посреди закрыт через {} мс", dropped);
    }
  }

  /**
   * Вставший за доской закрыт за её срок, и отправитель свободен тогда же: стоящую отправку
   * обрывает срок доски, а не тот, что у Tomcat по умолчанию, и не тот, что у встречи.
   */
  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aReaderWhoStopsAtTheBoardFreesTheSender(boolean deflate) throws Exception {
    var host = create();
    try (var slow = atTheBoard(host, deflate)) {
      var outbox = boardOutbox(host);
      long put = System.currentTimeMillis();
      assertThat(outbox.reliable(noise(LONG))).isTrue();
      slow.in.readNBytes(RATE);
      long stopped = System.currentTimeMillis();
      assertThat(outbox.closed()).as("пока читал, был на месте").isFalse();
      RoomSocketStallTest.until(
          () -> {
            board.recheck();
            return outbox.closed();
          },
          BOARD_TIMEOUT + 3000,
          "сокет закрыт");
      long closed = System.currentTimeMillis();
      long dropped = closed - stopped;
      // Стоящая отправка началась не раньше сообщения: до срока доски закрыть мог только чужой.
      assertThat(closed - put)
          .as("закрыт не раньше срока доски")
          .isGreaterThan(BOARD_TIMEOUT - 200);
      // Чужой срок подлиннее держал бы отправителя и после закрытия.
      RoomSocketStallTest.until(outbox::idle, 1000, "отправитель свободен");
      long free = System.currentTimeMillis() - stopped;
      RoomSocketStallTest.until(slow::closedByServer, 5000, "соединение закончено");
      LoggerFactory.getLogger(getClass())
          .info("Вставший за доской закрыт через {} мс, отправитель — {} мс", dropped, free);
    }
  }
}
