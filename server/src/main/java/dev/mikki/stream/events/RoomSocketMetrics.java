package dev.mikki.stream.events;

import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.stereotype.Component;

/**
 * Сокеты встречи, которые не успевают за ней (Р-177): сколько закрыто и почему, сколько досылок
 * пропущено, пока сокет не выбрал очередь. Ни встречи, ни участника в метках нет.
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
  }
}
