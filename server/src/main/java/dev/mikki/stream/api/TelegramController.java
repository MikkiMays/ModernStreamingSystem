package dev.mikki.stream.api;

import dev.mikki.stream.room.RoomService;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

/**
 * Служба Telegram: встречи бесед (spec §10). Наружу не публикуется: {@link RequestGuard} пускает на
 * {@code /internal/*} только ключ службы (и шлюз своим секретом) — как {@link ServiceController}.
 */
@RestController
@RequestMapping("/internal/telegram")
public class TelegramController {
  /**
   * Флаги встречи беседы. Оба обязательны: пропущенный «закреплена» не должен молча снять закреп —
   * откреплённую встречу уборка удаляет по обычному сроку.
   */
  public record RoomFlags(@NotNull Boolean placeLocked, @NotNull Boolean pinned) {}

  private final RoomService rooms;

  public TelegramController(RoomService rooms) {
    this.rooms = rooms;
  }

  /** «Закрыта местом» и «закреплена»: служба ставит их при привязке места и снимает при отвязке. */
  @PutMapping("/rooms/{roomId}/flags")
  public ResponseEntity<Void> flags(
      @PathVariable UUID roomId, @Valid @RequestBody RoomFlags flags) {
    rooms.telegramFlags(roomId.toString(), flags.placeLocked(), flags.pinned());
    return ResponseEntity.noContent().build();
  }
}
