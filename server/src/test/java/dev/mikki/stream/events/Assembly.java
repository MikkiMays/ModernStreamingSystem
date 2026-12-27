package dev.mikki.stream.events;

import org.springframework.web.socket.TextMessage;

/**
 * Сборка сообщения из частей (Р-188) — подставному браузеру: настоящий собирает его сам и отдаёт
 * странице целиком.
 */
final class Assembly {
  private final StringBuilder message = new StringBuilder();

  /** Принять часть. Ответ — сообщение целиком, если эта часть последняя; иначе {@code null}. */
  synchronized String add(Object part) {
    var text = (TextMessage) part;
    message.append(text.getPayload());
    if (!text.isLast()) return null;
    var whole = message.toString();
    message.setLength(0);
    return whole;
  }
}
