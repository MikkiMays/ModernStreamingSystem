package dev.mikki.stream.access;

import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Что умеет клиент — слова заголовка {@code X-Cord-Caps} ({@code contracts/headers.md}).
 *
 * <p>Умения называет каждый запрос, которому они важны: ядро их не хранит. Нет заголовка или он не
 * по форме — клиент не умеет ничего нового, и вход от этого не ломается: так входят клиенты,
 * которые о заголовке не знают. Служба Telegram передаёт умения человека, которого ведёт во
 * встречу, тем же заголовком.
 */
public final class ClientCaps {
  public static final String HEADER = "X-Cord-Caps";

  /** Клиент шифрует встречу сам — режим 1 столбца {@code rooms.e2ee} (Р-176). */
  public static final String E2EE1 = "e2ee1";

  /** И запечатывает чат — режим 2; называют его вместе с {@link #E2EE1} (Р-202). */
  public static final String E2EE2 = "e2ee2";

  /** От одного до восьми слов через один пробел — целиком, а не «что удалось разобрать». */
  private static final Pattern FORM = Pattern.compile("[a-z0-9]{1,16}(?: [a-z0-9]{1,16}){0,7}");

  private ClientCaps() {}

  /**
   * Слова умений из заголовка; нет заголовка, их два или он не по форме — пустое множество, вход не
   * ломается.
   */
  public static Set<String> of(HttpServletRequest request) {
    var sent = request.getHeaders(HEADER);
    if (sent == null || !sent.hasMoreElements()) return Set.of();
    var value = sent.nextElement();
    return sent.hasMoreElements() ? Set.of() : parse(value);
  }

  public static Set<String> parse(String header) {
    if (header == null || !FORM.matcher(header).matches()) return Set.of();
    return Set.copyOf(List.of(header.split(" ")));
  }
}
