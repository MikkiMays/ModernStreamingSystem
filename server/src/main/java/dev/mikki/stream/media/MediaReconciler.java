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
   * Сколько раз прощение простоя начинается заново, если ядро встаёт снова, не дойдя до конца.
   *
   * <p>Заморозки ходят пачками. Машина, которая встаёт на каждом шаге, прощала бы вечно — после
   * пятого раза проход идёт дальше: считать сроки с опозданием лучше, чем не считать вовсе.
   */
  static final int FORGIVE_RESTARTS = 5;

  /**
   * Секундный проход сроков — и он же пульс ядра ({@link Heartbeat}, 05.12.2026).
   *
   * <p>Ядро стояло (или только что запущено) — сначала простой прощается всем комнатам ({@link
   * Lifecycle#forgive}), и только потом сроки считаются. Отметка пульса — после каждой комнаты, а
   * не раз за проход, по двум причинам. Заморозка застаёт проход и посередине: комнаты, пройденные
   * до неё, в следующем проходе остались бы без прощения. А проход по многим комнатам сам длится
   * секунды, и с отметкой раз за проход его хвост всегда выглядел бы «простоем».
   *
   * <p>ОДНА БОЛЬНАЯ КОМНАТА ПРОХОД НЕ ОСТАНАВЛИВАЕТ. Комната, которую не удалось простить или
   * пройти (снимок не читается, замок строки не дождались), — строка в журнале, и дальше следующая.
   * Иначе на ней кончалось бы всё: остальные не проходятся, пульс не отмечается, сторож держит
   * сроки во всём ядре — призраки в {@code RECOVERING} не уходят, пустые комнаты не закрываются.
   */
  @Scheduled(fixedDelay = 1000)
  public void deadlines() {
    // Окно технических работ — до комнат: они сверяются с ним в том же проходе.
    windows.tick();
    var ids = repository.ids();
    pulse(ids);
    for (var id : ids) {
      try {
        lifecycle.sweepRoom(id);
      } catch (RuntimeException e) {
        log.warn(
            "Deadline pass skipped room {}: {}: {}",
            id,
            e.getClass().getSimpleName(),
            e.getMessage());
      }
      pulse(ids);
    }
    lifecycle.sweepLedger();
  }

  /**
   * Ядро шло — отметить пульс; стояло — сначала простить простой всем комнатам, потом отметить.
   *
   * <p>Прощать или нет, проход решает по самой тишине, а не по тому, держит ли ещё сторож ({@link
   * Heartbeat#stalled}): проход, вернувшийся после предела снисхождения, всё равно прощает тех,
   * кого до него не вывели. Отметка ставится мигом, взятым ДО проверки: заморозка между проверкой и
   * отметкой иначе спряталась бы за свежей отметкой.
   */
  private void pulse(List<String> ids) {
    var at = heartbeat.mark();
    Long silent = heartbeat.silence(at);
    if (silent == null || silent > Heartbeat.STALL_MS) at = forgive(ids, at, silent);
    heartbeat.beat(at);
  }

  /**
   * Простить простой всем комнатам.
   *
   * <p>ЗАМОРОЗКА ПОСРЕДИ ПРОЩЕНИЯ — НАЧАТЬ ЗАНОВО. Ядро проснулось, простило первую комнату (срок —
   * через окно) и встало ещё на сорок секунд: срок первой комнаты снова вышел, а простой после
   * последней комнаты был бы отмечен как прощённый — и проход вывел бы людей первой комнаты.
   * Поэтому между шагами меряется тишина теми же двумя часами, и шаг длиннее порога — это новый
   * простой: миг, от которого считаются сроки, берётся заново, и комнаты прощаются с первой.
   *
   * @return миг после последнего шага — им и отмечается пульс
   */
  private Heartbeat.Mark forgive(List<String> ids, Heartbeat.Mark step, Long silent) {
    var forgiven = new HashSet<String>();
    int restarts = 0;
    boolean gaveUp = false;
    boolean again;
    do {
      again = false;
      long resumedAt = rooms.now();
      for (var id : ids) {
        try {
          if (lifecycle.forgive(id, resumedAt)) forgiven.add(id);
        } catch (RuntimeException e) {
          log.warn(
              "Deadlines of room {} were not restarted: {}: {}",
              id,
              e.getClass().getSimpleName(),
              e.getMessage());
        }
        var next = heartbeat.mark();
        boolean frozen = Heartbeat.between(step, next) > Heartbeat.STALL_MS;
        step = next;
        if (!frozen) continue;
        if (restarts < FORGIVE_RESTARTS) {
          restarts++;
          again = true;
          break;
        }
        gaveUp = true;
      }
    } while (again);
    if (silent == null)
      log.warn(
          "First deadline pass after start: deadlines restarted in {} of {} rooms",
          forgiven.size(),
          ids.size());
    else
      log.warn(
          "Core was stalled for {} s: deadlines restarted in {} of {} rooms",
          silent / 1000,
          forgiven.size(),
          ids.size());
    if (gaveUp)
      log.warn(
          "Core keeps stalling while deadlines are restarted: went on after {} restarts",
          FORGIVE_RESTARTS);
    return step;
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
