package dev.mikki.stream.events;

import org.springframework.web.socket.WebSocketSession;

/**
 * Держит ли ядро сокет — тестам вне этого пакета. Отпущенный сокет забыт сразу, в том же потоке, и
 * пакетов от него ядро уже не читает: это видно без ожидания, в отличие от «ничего не пришло».
 */
public final class HeldSockets {
  private HeldSockets() {}

  public static boolean held(RoomSocket socket, WebSocketSession session) {
    return socket.connection(session.getId()) != null;
  }
}
