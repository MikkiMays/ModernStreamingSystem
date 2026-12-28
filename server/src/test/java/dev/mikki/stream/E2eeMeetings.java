package dev.mikki.stream;

import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.room.RoomService;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.*;

/**
 * Шифрованная встреча в тестах: создать, войти, прислать сообщение шифрования. Ядру такой встречи
 * нужен {@code stream.e2ee=optin}, а с чатом (режим 2) — ещё и {@code stream.e2ee-chat=on}. Тела
 * сообщений — выдуманные: ядро их не разбирает.
 */
public final class E2eeMeetings {
  private E2eeMeetings() {}

  /** Умения страницы, которая запечатывает и чат; прежняя знает только первое. */
  static final Set<String> WITH_CHAT = Set.of(ClientCaps.E2EE1, ClientCaps.E2EE2);

  static final Entrant ABLE = Entrant.UNKNOWN.able(WITH_CHAT);

  public static Admission create(RoomService rooms, boolean approval) {
    return rooms.create(
        new Create(UUID.randomUUID(), "Планёрка", "Анна", approval, null, null, null, null, true),
        ABLE);
  }

  public static Admission join(RoomService rooms, Admission host, String name) {
    return rooms.join(
        host.roomId(),
        new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], name),
        ABLE);
  }

  public static Command post(String kind, String data) {
    return post(kind, data, null, null, null);
  }

  public static Command post(
      String kind, String data, Map<String, String> boxes, Boolean only, List<String> to) {
    return new Command(
        UUID.randomUUID(),
        "e2ee.post",
        null,
        null,
        0,
        null,
        null,
        null,
        null,
        kind,
        null,
        null,
        null,
        null,
        null,
        data,
        boxes,
        only,
        to,
        null);
  }

  /** Сообщение чата конвертом; {@code text} — открытый текст рядом с ним, обычно его нет. */
  public static Command message(String envelope, String text) {
    return new Command(
        UUID.randomUUID(),
        "message.send",
        text,
        null,
        0,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        envelope);
  }

  /** Карточка на имя этой строки: 21 байт начала, 16 байт номера строки и хвост. */
  public static String card(String memberId, String tail) {
    var id = UUID.fromString(memberId);
    var rest = tail.getBytes(StandardCharsets.UTF_8);
    return base64(
        ByteBuffer.allocate(37 + rest.length)
            .put(new byte[21])
            .putLong(id.getMostSignificantBits())
            .putLong(id.getLeastSignificantBits())
            .put(rest)
            .array());
  }

  public static String base64(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }
}
