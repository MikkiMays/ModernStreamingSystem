package dev.mikki.stream;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.RETURNS_DEEP_STUBS;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaReconciler;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.nodes.MediaNode;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.Heartbeat;
import dev.mikki.stream.room.Lifecycle;
import dev.mikki.stream.room.MaintenanceWindows;
import dev.mikki.stream.room.Retention;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomState;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Сверка с SFU не стоит на молчащем узле (05.12.2026, задача 4).
 *
 * <p>Проход идёт по комнатам подряд, а запрос к SFU ждёт ответа до 3 с: узел молчит — каждая его
 * комната стоит три секунды, и статусы встреч на здоровых узлах запаздывают на столько же (призраки
 * в списке, позднее восстановление). Комнаты узла, который молчит по магистрали или объявлен
 * мёртвым, проход пропускает — их людей бережёт восстановление, а не сверка.
 */
class MediaReconcilerTest {
  RoomRepository repository = mock(RoomRepository.class);
  RoomService rooms = mock(RoomService.class);
  MediaService media = mock(MediaService.class);
  MediaGateway gateway = mock(MediaGateway.class);
  MediaNodes nodes = mock(MediaNodes.class);
  MediaReconciler reconciler;

  @BeforeEach
  void setUp() {
    var config = mock(StreamProperties.class, RETURNS_DEEP_STUBS);
    when(config.media().quality().settle()).thenReturn(Duration.ofSeconds(4));
    for (var id : List.of("fra", "hel", "ams")) {
      var node = mock(MediaNode.class);
      when(node.id()).thenReturn(id);
      when(nodes.resolve(id)).thenReturn(node);
    }
    reconciler =
        new MediaReconciler(
            repository,
            rooms,
            media,
            gateway,
            nodes,
            mock(Lifecycle.class),
            config,
            mock(MaintenanceWindows.class),
            mock(Retention.class),
            mock(Heartbeat.class));
  }

  static RoomState room(String id, String node) {
    var room = new RoomState();
    room.id = id;
    room.mediaNode = node;
    return room;
  }

  void reconcileWith(String silentNode, boolean down) {
    var healthy = room("healthy", "fra");
    var silent = room("silent", silentNode);
    when(repository.all()).thenReturn(List.of(silent, healthy));
    when(gateway.participants(healthy)).thenReturn(List.of());
    when(rooms.read("healthy")).thenReturn(healthy);
    if (down) when(nodes.isDown(silentNode)).thenReturn(true);
    else when(nodes.isUnreachable(silentNode)).thenReturn(true);

    reconciler.reconcile();

    verify(gateway, never()).participants(silent);
    verify(media, never()).observe(eq("silent"), anyMap(), anyLong());
    verify(gateway).participants(healthy);
    verify(media).observe(eq("healthy"), any(), anyLong());
  }

  @Test
  void roomsOfANodeSilentOnTheControlLinkAreSkippedAndTheRestReconciled() {
    reconcileWith("hel", false);
  }

  @Test
  void roomsOfADeadNodeAreSkippedAndTheRestReconciled() {
    reconcileWith("ams", true);
  }
}
