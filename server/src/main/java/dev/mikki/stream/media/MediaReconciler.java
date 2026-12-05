package dev.mikki.stream.media;

import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.room.*;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.function.LongSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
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

  /**
   * Разрыв между проходами сроков, после которого считается, что ядро стояло (05.12.2026).
   *
   * <p>Проход идёт раз в секунду. Три секунды без него — уже не задержка планировщика: процесс
   * замораживал хост (бывало от 30 с до 3 мин). Сроки комнат — по настенным часам, и за время
   * простоя они выходят сами собой, хотя вернуть связь, пока ядро стояло, было нельзя: первый
   * проход после простоя сначала прощает ({@link Lifecycle#forgive}), потом считает.
   */
  public static final long STALL_MS = 3_000;

  /**
   * Монотонные часы, нс: по ним меряется разрыв между проходами. Настенные для этого не годятся —
   * их переводят (NTP, человек), и перевод не значит, что ядро стояло.
   */
  private final LongSupplier monotonic;

  /**
   * Когда кончился прошлый проход сроков, по монотонным часам; {@code null} — проходов не было:
   * ядро только что запущено, и сколько оно лежало, неизвестно — это тоже простой.
   */
  private volatile Long sweptAt;

  @Autowired
  public MediaReconciler(
      RoomRepository repository,
      RoomService rooms,
      MediaService media,
      MediaGateway gateway,
      Lifecycle lifecycle,
      StreamProperties config,
      MaintenanceWindows windows,
      Retention retention) {
    this(
        repository, rooms, media, gateway, lifecycle, config, windows, retention, System::nanoTime);
  }

  /** Со своими монотонными часами — для тестов простоя ядра. */
  public MediaReconciler(
      RoomRepository repository,
      RoomService rooms,
      MediaService media,
      MediaGateway gateway,
      Lifecycle lifecycle,
      StreamProperties config,
      MaintenanceWindows windows,
      Retention retention,
      LongSupplier monotonic) {
    this.monotonic = monotonic;
    this.windows = windows;
    this.retention = retention;
    this.repository = repository;
    this.rooms = rooms;
    this.media = media;
    this.gateway = gateway;
    this.lifecycle = lifecycle;
    this.grace = new ScreenGrace(config.media().quality().settle().toMillis());
  }

  @Scheduled(fixedDelay = 1000)
  public void deadlines() {
    // Окно технических работ — до комнат: они сверяются с ним в том же проходе.
    windows.tick();
    var ids = repository.ids();
    forgiveStall(ids);
    try {
      for (var id : ids) lifecycle.sweepRoom(id);
      lifecycle.sweepLedger();
    } finally {
      // Отметка — и после прохода, упавшего на одной из комнат: иначе следующий увидел бы «простой»
      // и прощал бы сроки каждую секунду, пока комната не починится, — никто бы не выходил вовсе.
      sweptAt = monotonic.getAsLong();
    }
  }

  /**
   * Ядро стояло или только что запущено — сроки всех комнат начинаются заново, до обычного прохода.
   *
   * <p>Не удалось (база после заморозки отвечает не сразу) — отметка прохода не ставится, и
   * следующий проход простит заново: сроки не должны выйти из-за того, что прощение не дошло.
   */
  private void forgiveStall(List<String> ids) {
    Long last = sweptAt;
    long gap = last == null ? 0 : monotonic.getAsLong() - last;
    if (last != null && gap <= STALL_MS * 1_000_000L) return;
    int forgiven = 0;
    for (var id : ids) if (lifecycle.forgive(id)) forgiven++;
    if (last == null)
      log.warn(
          "First deadline pass after start: deadlines restarted in {} of {} rooms",
          forgiven,
          ids.size());
    else
      log.warn(
          "No deadline pass for {} s: deadlines restarted in {} of {} rooms",
          gap / 1_000_000_000L,
          forgiven,
          ids.size());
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
