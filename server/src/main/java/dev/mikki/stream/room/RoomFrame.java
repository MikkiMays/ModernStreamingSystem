package dev.mikki.stream.room;

import dev.mikki.stream.shared.WrittenList;
import java.util.List;
import java.util.function.Supplier;

/**
 * Комната, прочитанная один раз на всех, кому из неё сейчас собирают ответ.
 *
 * <p>ЧТО ЗДЕСЬ ОБЩЕЕ. Только то, что одинаково у каждого допущенного: люди за столом и переписка —
 * или, у встречи с чатом конвертами, её счёт. Карты, права, «вы ещё здесь?», часы — свои у каждого,
 * и сюда не попадают: {@link RoomService} собирает их на того, кто спросил. Кому из общего не
 * положено и оно (ожидающий у двери), решает тоже {@link RoomService}.
 *
 * <p>Комната здесь только для чтения: её одновременно видят несколько потоков. Люди и переписка
 * собираются по первому требованию — рассылке событий не нужны ни те, ни другая.
 */
final class RoomFrame {
  final RoomState room;
  private final Supplier<List<RoomState.Message>> history;
  private final Supplier<Contracts.RoomChat> tally;
  private List<Contracts.Participant> participants;
  private List<RoomState.Message> messages;
  private Contracts.RoomChat chat;

  RoomFrame(
      RoomState room,
      Supplier<List<RoomState.Message>> history,
      Supplier<Contracts.RoomChat> tally) {
    this.room = room;
    this.history = history;
    this.tally = tally;
  }

  synchronized List<Contracts.Participant> participants() {
    if (participants == null)
      participants =
          new WrittenList<>(
              room.members.values().stream()
                  .filter(m -> m.occupiesSeat())
                  .map(
                      m ->
                          new Contracts.Participant(
                              m.id,
                              m.name,
                              m.avatar,
                              m.owner,
                              m.status,
                              m.generation,
                              m.recoveryDeadline,
                              m.screen,
                              m.service,
                              m.screenId,
                              m.screenStarted,
                              m.viewingScreenId,
                              m.decodes,
                              Boolean.TRUE.equals(m.deafened),
                              m.via,
                              m.invitedBy,
                              m.heldCamera()))
                  .toList());
    return participants;
  }

  synchronized List<RoomState.Message> messages() {
    if (messages == null) messages = new WrittenList<>(history.get());
    return messages;
  }

  /** Чат встречи, чья переписка читается страницами (Р-202); у остальных — {@code null}. */
  synchronized Contracts.RoomChat chat() {
    if (chat == null && room.sealedChat()) chat = tally.get();
    return chat;
  }
}
