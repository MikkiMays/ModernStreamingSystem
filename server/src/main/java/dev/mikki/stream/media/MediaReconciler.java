package dev.mikki.stream.media;

import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.room.*;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(
    name = "stream.scheduling-enabled",
    havingValue = "true",
    matchIfMissing = true)
public class MediaReconciler {
  private final RoomRepository repository;
  private final RoomService rooms;
  private final MediaService media;
  private final MediaGateway gateway;
  private final Lifecycle lifecycle;
  private final MaintenanceWindows windows;
  private final Retention retention;

  /** Запасной путь открытия показа ждёт окно разгона — почему, в самом классе. */
  private final ScreenGrace grace;

  private static final Logger log = LoggerFactory.getLogger(MediaReconciler.class);

  /** Пульс прохода сроков: по нему видно, что ядро стояло, — почему, в самом классе. */
  private final Heartbeat heartbeat;

  public MediaReconciler(
      RoomRepository repository,
      RoomService rooms,
      MediaService media,
      MediaGateway gateway,
      Lifecycle lifecycle,
      StreamProperties config,
      MaintenanceWindows windows,
      Retention retention,
      Heartbeat heartbeat) {
    this.heartbeat = heartbeat;
    this.windows = windows;
    this.retention = retention;
    this.repository = repository;
    this.rooms = rooms;
    this.media = media;
    this.gateway = gateway;
    this.lifecycle = lifecycle;
    this.grace = new ScreenGrace(config.media().quality().settle().toMillis());
  }

  /**
   * Секундный проход сроков — и он же пульс ядра ({@link Heartbeat}, 05.12.2026).
   *
   * <p>Ядро стояло (или только что запущено) — сначала простой прощается всем комнатам ({@link
   * Lifecycle#forgive}), и только потом сроки считаются. Отметка пульса — после каждой комнаты, а
   * не раз за проход, по двум причинам. Заморозка застаёт проход и посередине: комнаты, пройденные
   * до неё, в следующем проходе остались бы без прощения. А проход по многим комнатам сам длится
   * секунды, и с отметкой раз за проход его хвост всегда выглядел бы «простоем».
   *
   * <p>Проход упал: если при этом ядро стояло, отметки нет, и следующий проход начнёт с прощения —
   * после заморозки первым обычно падает запрос к базе. Упал без простоя — отметка есть: иначе одна
   * больная комната заставляла бы прощать сроки каждую секунду, и не выходил бы никто.
   */
  @Scheduled(fixedDelay = 1000)
  public void deadlines() {
    // Окно технических работ — до комнат: они сверяются с ним в том же проходе.
    windows.tick();
    var ids = repository.ids();
    try {
      pulse(ids);
      for (var id : ids) {
        lifecycle.sweepRoom(id);
        pulse(ids);
      }
      lifecycle.sweepLedger();
    } finally {
      if (!heartbeat.stalled()) heartbeat.beat();
    }
  }

  /** Ядро шло — отметить пульс; стояло — сначала простить простой всем комнатам, потом отметить. */
  private void pulse(List<String> ids) {
    if (heartbeat.stalled()) {
      Long silent = heartbeat.silentMs();
      int forgiven = 0;
      for (var id : ids) if (lifecycle.forgive(id)) forgiven++;
      if (silent == null)
        log.warn(
            "First deadline pass after start: deadlines restarted in {} of {} rooms",
            forgiven,
            ids.size());
      else
        log.warn(
            "Core was stalled for {} s: deadlines restarted in {} of {} rooms",
            silent / 1000,
            forgiven,
            ids.size());
    }
    heartbeat.beat();
  }

  /**
   * Содержимое старше суток (Р-134) — раз в час, тем же расписанием уборки: снимки комнат и доски
   * ({@link Retention}). Первый проход — через минуту после запуска: ядро после простоя убирает
   * накопившееся сразу, а не через час.
   */
  @Scheduled(initialDelay = 60_000, fixedDelay = 3_600_000)
  public void retention() {
    retention.sweep();
  }

  @Scheduled(fixedDelay = 2000)
  public void reconcile() {
    var pending = new HashSet<String>();
    for (var room : repository.all()) {
      if (room.closedAt != null && room.mediaDrained) continue;
      try {
        long observedAt = rooms.now();
        var participants = gateway.participants(room);
        var present = new HashMap<String, String>();
        if (participants != null)
          for (var p : participants) present.put(p.getIdentity(), p.getSid());
        media.observe(room.id, present, observedAt);
        var current = rooms.read(room.id);
        for (var identity : present.keySet()) {
          var member = current.members.get(identity);
          var p =
              participants.stream()
                  .filter(item -> item.getIdentity().equals(identity))
                  .findFirst()
                  .orElseThrow();
          long screens =
              p.getTracksList().stream()
                  .filter(t -> t.getSource() == livekit.LivekitModels.TrackSource.SCREEN_SHARE)
                  .count();
          if (current.closedAt != null
              || member == null
              || !member.mediaAllowed()
              || screens > 1
              || (screens > 0 && !member.screen)) gateway.remove(current, identity);
          else if (screens == 1 && !member.screenStarted) {
            // Отправитель сам скажет, когда пошёл кадр целевого качества (T48); этот путь — для
            // клиентов, которые команды не знают, и срабатывает не раньше окна разгона.
            var key = room.id + ":" + identity + ":" + p.getSid();
            pending.add(key);
            if (grace.due(key, observedAt)) media.screenObserved(room.id, identity, p.getSid());
          }
        }
      } catch (dev.mikki.stream.shared.Problem ignored) {
        // An unavailable SFU is not evidence that every participant has left.
      }
    }
    grace.keepOnly(pending);
  }
}
