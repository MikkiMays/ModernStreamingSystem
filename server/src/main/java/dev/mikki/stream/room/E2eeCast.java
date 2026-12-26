package dev.mikki.stream.room;

import java.util.Map;
import java.util.Set;

/**
 * Сообщение шифрования, которое ядро пересылает и не хранит. {@code boxes} — только пакеты
 * адресатов из {@code to}; {@code to} уже сведён к тем, кто сейчас во встрече.
 *
 * <p>Как и {@link ScreenPreview}, не событие комнаты: в журнал встречи и в снимок не попадает.
 * Напечатанное содержимого не показывает ({@link #toString}).
 */
public record E2eeCast(
    String roomId,
    String from,
    String kind,
    String data,
    Map<String, String> boxes,
    Set<String> to) {
  @Override
  public String toString() {
    return "E2eeCast[roomId=" + roomId + ", kind=" + kind + ", to=" + to.size() + "]";
  }
}
