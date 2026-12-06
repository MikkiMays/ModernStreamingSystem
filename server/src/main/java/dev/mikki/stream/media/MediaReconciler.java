package dev.mikki.stream.media;

import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.*;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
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

  /** Кто из узлов молчит или мёртв — комнаты таких сверка обходит ({@link #reconcile}). */
  private final MediaNodes nodes;

  private final Lifecycle lifecycle;
  private final MaintenanceWindows windows;
  private final Retention retention;

  /** Запасной путь открытия показа ждёт окно разгона — почему, в самом классе. */
  private final ScreenGrace grace;

  private static final Logger log = LoggerFactory.getLogger(MediaReconciler.class);

  /** Пульс ядра: ему проход сроков говорит, что база лежала, — остальное пульс видит сам. */
  private final Heartbeat heartbeat;

  public MediaReconciler(
      RoomRepository repository,
      RoomService rooms,
      MediaService media,
      MediaGateway gateway,
      MediaNodes nodes,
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
    this.nodes = nodes;
    this.lifecycle = lifecycle;
    this.grace = new ScreenGrace(config.media().quality().settle().toMillis());
  }

  /** Не чаще раза в столько — строка журнала о комнате, которую не удаётся пройти. */
  public static final long SKIP_WARN_MS = 60_000;

  /** Когда о комнате, которую не удалось пройти, в последний раз писали в журнал. */
  private final Map<String, Long> skipWarnedAt = new HashMap<>();

  /**
   * С какого мига список комнат не читается из базы — с начала первого отказавшего запроса, по
   * монотонным часам пульса ({@link Heartbeat#readStarted}); {@code null} — читается.
   */
  private Long databaseDownSince;

  /** Не чаще раза в столько — строка журнала о медленном, но удачном чтении списка комнат. */
  static final long SLOW_WARN_MS = 60_000;

  /** Начало чтения, о котором в последний раз сказано «читался долго»; {@code null} — не было. */
  private Long slowWarnedAt;

  /**
   * Секундный проход сроков.
   *
   * <p>ОДНА БОЛЬНАЯ КОМНАТА ПРОХОД НЕ ОСТАНАВЛИВАЕТ (05.12.2026). Комната, которую не удалось
   * пройти (снимок не читается, замок строки не дождались), — строка в журнале, и дальше следующая.
   * Раньше на ней кончался весь проход: комнаты после неё не проходились, пока она не починится.
   * Строка — не чаще раза в минуту на комнату: больная надолго не должна писать в журнал каждую
   * секунду.
   *
   * <p>БАЗА ЛЕЖАЛА — ЭТО ТОЖЕ ПРОСТОЙ. Процесс при этом шёл, и пульс ({@link Heartbeat}) простоя не
   * видел, но вернуться во встречу было нельзя точно так же. Список комнат не читался дольше порога
   * — с первого удачного чтения сроки считаются от возобновления.
   *
   * <p>ПОКА ЛЕЖИТ — НИКТО НЕ ВЫВОДИТ (06.12.2026). Отказ списка комнат объявляет пульсу
   * недоступность базы ({@link Heartbeat#outage}): до первого удачного чтения срок, на который
   * смотрит любое место — сверка с SFU, выдача токена, проверка сигналинга, — не раньше окна от
   * «сейчас». Отказ короче порога простоем не считается: удачное чтение снимает недоступность, и
   * сроки снова действуют как прежде ({@link Heartbeat#restored}).
   *
   * <p>ДОЛГО ЧИТАЛСЯ — ТОЖЕ ПРОСТОЙ (06.12.2026). Список комнат читается без замка строки, и дольше
   * порога он читается, только когда заняты пул соединений или сама база. Тогда ждали и команды
   * {@code media.restored}, и вебхуки узла, а проход, получив соединение первым, выводил всех, чей
   * срок вышел за это время. Теперь такое чтение — возобновление, удачное оно или нет. Комната,
   * ждущая свой замок, на это не влияет: замки берутся уже после чтения списка.
   */
  @Scheduled(fixedDelay = 1000)
  public void deadlines() {
    // Окно технических работ — до комнат: они сверяются с ним в том же проходе.
    windows.tick();
    List<String> ids;
    // Простой базы — с начала отказавшего запроса, а не с отказа (05.12.2026): пул ждёт соединения
    // до 30 с, и отсчёт от отказа давал «секунду простоя», хотя сроки выходили все тридцать.
    // Длительность — по монотонным часам пульса (06.12.2026): шаг настенных часов — не долгое
    // чтение.
    long started = heartbeat.readStarted();
    try {
      ids = repository.ids();
    } catch (RuntimeException e) {
      if (databaseDownSince == null) databaseDownSince = started;
      heartbeat.outage();
      throw e;
    } finally {
      heartbeat.readEnded();
    }
    long now = rooms.now();
    // Отказ шёл с начала первого отказавшего запроса; удачный, но долгий — с начала этого.
    boolean failed = databaseDownSince != null;
    long down = heartbeat.msSince(failed ? databaseDownSince : started);
    databaseDownSince = null;
    if (down > Heartbeat.STALL_MS) {
      heartbeat.resume(now);
      if (failed)
        log.warn("Rooms could not be read for {} s: deadlines count from now", down / 1000);
      else if (slowWarnedAt == null || heartbeat.msSince(slowWarnedAt) >= SLOW_WARN_MS) {
        slowWarnedAt = started;
        log.warn("Rooms took {} s to read: deadlines count from now", down / 1000);
      }
    } else if (failed) heartbeat.restored();
    for (var id : ids) {
      try {
        lifecycle.sweepRoom(id);
      } catch (RuntimeException e) {
        skipped(id, e);
      }
    }
    if (!skipWarnedAt.isEmpty()) skipWarnedAt.keySet().retainAll(new HashSet<>(ids));
    lifecycle.sweepLedger();
  }

  private void skipped(String id, RuntimeException e) {
    long now = rooms.now();
    Long warned = skipWarnedAt.get(id);
    if (warned != null && now >= warned && now - warned < SKIP_WARN_MS) return;
    skipWarnedAt.put(id, now);
    log.warn(
        "Deadline pass skipped room {}: {}: {}", id, e.getClass().getSimpleName(), e.getMessage());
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

  /**
   * Сверка с SFU: кто на самом деле в комнате.
   *
   * <p>МОЛЧАЩИЙ УЗЕЛ НЕ ЗАДЕРЖИВАЕТ ОСТАЛЬНЫЕ (05.12.2026, задача 4). Комнаты проходятся подряд, а
   * запрос к SFU ждёт ответа до 3 с: узел молчит — каждая его комната стоила три секунды, и статусы
   * встреч на здоровых узлах запаздывали на столько же (призраки в списке, позднее восстановление).
   * Комнаты узла, который молчит по магистрали или объявлен мёртвым ({@link MediaNodes}), проход
   * пропускает и их статусов не трогает, пока узел не ответит: их людей бережёт восстановление
   * (задача 1), а не сверка.
   */
  @Scheduled(fixedDelay = 2000)
  public void reconcile() {
    var pending = new HashSet<String>();
    for (var room : repository.all()) {
      if (room.closedAt != null && room.mediaDrained) continue;
      var node = nodes.resolve(room.mediaNode).id();
      if (nodes.isUnreachable(node) || nodes.isDown(node)) continue;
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
