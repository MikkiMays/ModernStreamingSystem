package dev.mikki.stream.events;

import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.room.Contracts.Admission;
import dev.mikki.stream.shared.Json;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.tomcat.servlet.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.core.env.Environment;

/**
 * Настоящее соединение с сокетом встречи — для опытов, где подставная сессия ничего не доказывает:
 * обычный участник и участник, который распоряжается чтением сам. Буферы у сервера малы нарочно: с
 * обычными отставание наступало бы на мегабайтах.
 */
@Import(RealConnections.SmallBuffers.class)
abstract class RealConnections {
  @TestConfiguration
  static class SmallBuffers {
    /**
     * Малый буфер отправки — нарочно: обычный на местном соединении забрал бы сообщение сразу, и
     * срока отправки было бы не увидеть. На продукте его не задают, поэтому сколько там ждёт одна
     * часть, эти тесты не показывают (Р-188).
     */
    @Bean
    WebServerFactoryCustomizer<TomcatServletWebServerFactory> smallSendBuffer() {
      return server ->
          server.addConnectorCustomizers(c -> c.setProperty("socket.txBufSize", "16384"));
    }
  }

  @Autowired Environment environment;

  int port() {
    return environment.getRequiredProperty("local.server.port", Integer.class);
  }

  static String auth(Admission who, long after) {
    return Json.write(
        Map.of(
            "type",
            "auth",
            "roomId",
            who.roomId(),
            "credential",
            who.credential(),
            "after",
            after));
  }

  /** Обычный участник: читает всё, что пришло. */
  final class Reader implements WebSocket.Listener {
    final List<JsonNode> received = new CopyOnWriteArrayList<>();
    final Map<Long, CountDownLatch> events = new ConcurrentHashMap<>();
    final CountDownLatch authenticated = new CountDownLatch(1);
    final CountDownLatch snapshot = new CountDownLatch(1);

    /** Код, с которым закрыл сервер. */
    final CompletableFuture<Integer> closed = new CompletableFuture<>();

    final WebSocket web;
    private final StringBuilder partial = new StringBuilder();

    /** Открыл сокет и молчит. */
    Reader(HttpClient client) throws Exception {
      web =
          client
              .newWebSocketBuilder()
              .buildAsync(URI.create("ws://127.0.0.1:" + port() + "/api/v1/events"), this)
              .get(10, TimeUnit.SECONDS);
    }

    /** Вошёл впервые: первым приходит снимок. */
    Reader(HttpClient client, Admission who) throws Exception {
      this(client, who, -1);
      assertThat(snapshot.await(10, TimeUnit.SECONDS)).as("снимок при входе").isTrue();
    }

    /** Вошёл, зная встречу до события {@code after}. */
    Reader(HttpClient client, Admission who, long after) throws Exception {
      this(client);
      web.sendText(auth(who, after), true).get(10, TimeUnit.SECONDS);
      assertThat(authenticated.await(10, TimeUnit.SECONDS)).as("вошёл").isTrue();
    }

    @Override
    public CompletionStage<?> onText(WebSocket from, CharSequence data, boolean last) {
      partial.append(data);
      if (last) {
        var message = Json.tree(partial.toString());
        partial.setLength(0);
        received.add(message);
        switch (message.path("type").asText()) {
          case "authenticated" -> authenticated.countDown();
          case "snapshot" -> snapshot.countDown();
          case "event" -> latch(message.path("event").path("sequence").asLong()).countDown();
          default -> {}
        }
      }
      from.request(1);
      return null;
    }

    @Override
    public CompletionStage<?> onClose(WebSocket from, int code, String reason) {
      closed.complete(code);
      return null;
    }

    CountDownLatch latch(long sequence) {
      return events.computeIfAbsent(sequence, _ -> new CountDownLatch(1));
    }
  }

  /** Участник, который читает, когда решит сам: сырое TCP с окном приёма, какое ему дали. */
  class Raw implements AutoCloseable {
    final Socket raw = new Socket();

    /** Чем сервер ответил на рукопожатие. */
    final String handshake;

    Raw(Admission who, long after, int window) throws Exception {
      this("/api/v1/events", "", auth(who, after), window);
    }

    /**
     * @param headers добавка к рукопожатию: строки, каждая со своим концом
     * @param auth первый пакет — вход
     */
    Raw(String path, String headers, String auth, int window) throws Exception {
      raw.setReceiveBufferSize(window);
      raw.setSoTimeout(10_000);
      raw.connect(new InetSocketAddress("127.0.0.1", port()), 5000);
      raw.getOutputStream()
          .write(
              ("GET "
                      + path
                      + " HTTP/1.1\r\nHost: 127.0.0.1:"
                      + port()
                      + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: "
                      + Base64.getEncoder().encodeToString(new byte[16])
                      + "\r\nSec-WebSocket-Version: 13\r\n"
                      + headers
                      + "\r\n")
                  .getBytes(StandardCharsets.US_ASCII));
      handshake = readUntil("\r\n\r\n");
      assertThat(handshake).startsWith("HTTP/1.1 101");
      frame(0x1, auth.getBytes(StandardCharsets.UTF_8));
    }

    final String readUntil(String marker) throws IOException {
      var seen = new ByteArrayOutputStream();
      while (!seen.toString(StandardCharsets.UTF_8).contains(marker)) {
        int next = raw.getInputStream().read();
        if (next < 0) throw new IOException("Соединение закрыто: " + seen);
        seen.write(next);
      }
      return seen.toString(StandardCharsets.UTF_8);
    }

    /** Кадр клиента: по протоколу — всегда под маской. */
    final void frame(int opcode, byte[] payload) throws IOException {
      var frame = new ByteArrayOutputStream();
      frame.write(0x80 | opcode);
      if (payload.length < 126) frame.write(0x80 | payload.length);
      else {
        frame.write(0x80 | 126);
        frame.write(payload.length >> 8);
        frame.write(payload.length & 0xff);
      }
      byte[] mask = {1, 2, 3, 4};
      frame.writeBytes(mask);
      for (int i = 0; i < payload.length; i++) frame.write(payload[i] ^ mask[i % 4]);
      raw.getOutputStream().write(frame.toByteArray());
    }

    /**
     * Закрыл ли сервер соединение — не читая ни байта: чтение освободило бы окно, и отправка ожила.
     * {@code pong} без спроса протокол разрешает и ответа не ждёт; в закрытое соединение он не
     * пишется.
     */
    final boolean closedByServer() {
      try {
        frame(0xA, new byte[0]);
        return false;
      } catch (IOException e) {
        return true;
      }
    }

    /** Дочитать остаток: в конце — конец потока или сброс, а не ожидание. */
    final void readToTheEnd() throws IOException {
      try {
        while (raw.getInputStream().read(new byte[8192]) >= 0) {}
      } catch (SocketException reset) {
        // Сброс — такой же конец.
      }
    }

    @Override
    public void close() throws IOException {
      raw.close();
    }
  }

  /** Участник, который вошёл и перестал читать. */
  final class Deaf extends Raw {
    Deaf(Admission who) throws Exception {
      super(who, -1, 4096);
      readUntil("\"type\":\"snapshot\"");
    }
  }
}
