package dev.mikki.stream.events;

import dev.mikki.stream.room.E2eePost;
import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.stereotype.Component;

/**
 * Сокеты встречи, которые не успевают за ней (Р-177): сколько закрыто и почему, сколько досылок
 * пропущено, пока сокет не выбрал очередь. И пакеты шифрования, которые сокеты разнесли по
 * адресатам, — по видам, а потерянные — по причинам: сокет закрыт или в полосе пересылаемого не
 * хватило места (Р-187) — тогда потеряно либо пришедшее, либо то, что ему уступило. Ни встречи, ни
 * участника в метках нет.
 */
@Component
public class RoomSocketMetrics {
  public RoomSocketMetrics(RoomSocket sockets, MeterRegistry registry) {
    Gauge.builder("cord.room.sockets", sockets, RoomSocket::open)
        .description("Сокеты встреч")
        .tag("state", "open")
        .register(registry);
    Gauge.builder("cord.room.sockets", sockets, RoomSocket::departing)
        .description("Сокеты встреч")
        .tag("state", "departing")
        .register(registry);
    FunctionCounter.builder("cord.room.sockets.closed", sockets, RoomSocket::slow)
        .description("Сокеты встречи, закрытые за отставание")
        .tag("reason", "slow")
        .register(registry);
    FunctionCounter.builder("cord.room.sockets.closed", sockets, RoomSocket::overflowed)
        .description("Сокеты встречи, закрытые за отставание")
        .tag("reason", "overflow")
        .register(registry);
    FunctionCounter.builder("cord.room.sockets.closed", sockets, RoomSocket::farewells)
        .description("Сокеты встречи, закрытые за отставание")
        .tag("reason", "farewell")
        .register(registry);
    FunctionCounter.builder("cord.room.flushes.skipped", sockets, RoomSocket::skipped)
        .description("Досылки, пропущенные до разбора очереди сокета")
        .register(registry);
    for (var kind : E2eePost.values())
      if (!kind.stored())
        FunctionCounter.builder("cord.e2ee.packets", sockets, s -> s.relayed(kind))
            .description("Пакеты шифрования, положенные в очереди сокетов")
            .tag("kind", kind.word)
            .register(registry);
    FunctionCounter.builder("cord.e2ee.packets.lost", sockets, RoomSocket::unrelayed)
        .description(
            "Пакеты шифрования, которых очередь адресата не взяла или которые из неё вытеснены")
        .tag("reason", "closed")
        .register(registry);
    FunctionCounter.builder("cord.e2ee.packets.lost", sockets, RoomSocket::crowded)
        .description(
            "Пакеты шифрования, которых очередь адресата не взяла или которые из неё вытеснены")
        .tag("reason", "crowded")
        .register(registry);
  }
}
