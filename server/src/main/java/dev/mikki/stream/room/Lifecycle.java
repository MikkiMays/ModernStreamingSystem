package dev.mikki.stream.room;

import static dev.mikki.stream.room.RoomState.Status.*;

import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.shared.Problem;
import java.util.Objects;
import java.util.Optional;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class Lifecycle {
  private final RoomService service;
  private final RoomRepository rooms;
  private final StreamProperties config;
  private final GameClock games;
  private final ApplicationEventPublisher events;
  private final MaintenanceWindows windows;
  private final RetentionMeter retention;

  /** Стояло ли ядро: пока простой не прощён, по сроку не выводим — почему, в самом классе. */
  private final Heartbeat heartbeat;

  /**
   * Сколько завершённая работами встреча лежит в базе, даже если её никто не сохранял: клиент
   * должен успеть прочитать причину конца ({@code endReason}). Без этого несохранённая встреча
   * уходила бы в том же проходе, и человек на медленной связи получил бы «комната не найдена»
   * вместо страницы работ.
   */
  private static final long MAINTENANCE_END_READABLE_MS = 60_000;

  /**
   * С какого момента этот экземпляр ядра работает.
   *
   * <p>Нужно ровно одному правилу — сроку пустого стола. Простой, случившийся, пока ядро лежало,
   * человеку не принадлежит: вернуться за стол в это время было некуда, и засчитывать эти минуты в
   * десять, после которых игра заканчивается, нечестно.
   */
  private volatile long startedAt;

  public Lifecycle(
      RoomService service,
      RoomRepository rooms,
      StreamProperties config,
      GameClock games,
      ApplicationEventPublisher events,
      MaintenanceWindows windows,
      RetentionMeter retention,
      Heartbeat heartbeat) {
    this.heartbeat = heartbeat;
    this.windows = windows;
    this.retention = retention;
    this.service = service;
    this.rooms = rooms;
    this.config = config;
    this.games = games;
    this.events = events;
  }

  @org.springframework.context.event.EventListener(
      org.springframework.boot.context.event.ApplicationReadyEvent.class)
  public void started() {
    startedAt = service.now();
  }

  /** То же, когда события запуска не было: первый проход уборки и есть начало. */
  private long startedAt(long now) {
    if (startedAt == 0) startedAt = now;
    return startedAt;
  }

  /**
   * Двинуть стол, у которого вышел срок: кончился ход, доигрался борд, прошла пауза.
   *
   * <p>Отдельно от секундного прохода и намеренно дёшево: комната читается только тогда, когда её
   * срок действительно настал ({@link GameClock}).
   */
  @Transactional
  public void advanceGame(String roomId) {
    RoomState room;
    try {
      room = service.lock(roomId);
    } catch (Problem missing) {
      games.forget(roomId);
      return;
    }
    if (room.poker == null && room.durak == null && room.chess == null && room.gartic == null) {
      games.forget(roomId);
      return;
    }
    long now = service.now();
    boolean moved = room.poker != null && room.poker.tick(now);
    if (room.durak != null && room.durak.tick(now)) moved = true;
    if (room.chess != null && room.chess.tick(now)) moved = true;
    if (room.gartic != null && room.gartic.tick(now)) moved = true;
    games.schedule(roomId, RoomService.gameDeadline(room));
    if (!moved) return;
    service.emit(room, "room.changed", Contracts.EventPayload.changed());
    rooms.save(room, now);
    events.publishEvent(new RoomChanged(roomId));
  }

  /**
   * Просроченное в общих таблицах — один раз за проход, а не на каждую комнату.
   *
   * <p>Раньше эти три удаления стояли внутри {@link #sweepRoom}, и порог у них общий для всего
   * сервера: комната в условии не участвует. То есть на тридцати комнатах база получала девяносто
   * одинаковых запросов в секунду вместо трёх, и двадцать девять из каждых тридцати заведомо ничего
   * не находили.
   *
   * <p>Сообщения уходят двумя удалениями — по возрасту и по своему сроку: у каждого условия свой
   * индекс (V19), а одно удаление с {@code OR} раз в секунду просматривало всю переписку сервера.
   */
  @Transactional
  public void sweepLedger() {
    long now = service.now();
    retention.deleted(
        "message",
        rooms
                .jdbc()
                .sql("DELETE FROM messages WHERE created_at<=?")
                .param(now - config.retention().messages().toMillis())
                .update()
            + rooms.jdbc().sql("DELETE FROM messages WHERE expires_at<=?").param(now).update());
    retention.deleted(
        "room_event",
        rooms.jdbc().sql("DELETE FROM room_events WHERE expires_at<=?").param(now).update());
    rooms.jdbc().sql("DELETE FROM command_receipts WHERE expires_at<=?").param(now).update();
  }

  /**
   * Содержимое в снимке комнаты, что старше {@code cutoff} (Р-134, почасовая очистка {@link
   * Retention}): итоги игр, кино встречи, картинки профиля ушедших, прежний список сообщений.
   * Встреча — это метаданные (код, название, кто был), она остаётся; уходит то, что в ней принесли.
   *
   * <p>Кино и столы игр живут только в идущей встрече и уходят с её концом, а встреча — не дольше
   * потолка длительности ({@code stream.meeting.max-duration}, сутки). Здесь — страховка на случай,
   * когда потолок снят ({@code never}): во встрече, открытой раньше {@code cutoff}, кино и столы
   * закрываются, даже если начаты позже, — время открытия ролика и стола снимок не хранит.
   *
   * @return сколько записей ушло
   */
  @Transactional
  public int expireContent(String id, long cutoff) {
    RoomState room;
    try {
      room = service.lock(id);
    } catch (Problem missing) {
      return 0;
    }
    long now = service.now();
    int gone = 0;
    boolean changed = false;
    boolean dirty = false;
    long opened = room.openedAt != null ? room.openedAt : room.createdAt;
    if (room.closedAt == null && opened <= cutoff) {
      if (room.watch != null) {
        room.watch = null;
        retention.deleted("watch", 1);
        gone++;
        changed = true;
      }
      if (room.poker != null || room.durak != null || room.chess != null || room.gartic != null) {
        room.poker = null;
        room.durak = null;
        room.chess = null;
        room.gartic = null;
        games.forget(id);
        retention.deleted("game", 1);
        gone++;
        changed = true;
      }
    }
    int summaries = 0;
    if (room.pokerGames != null) {
      int before = room.pokerGames.size();
      room.pokerGames.removeIf(game -> game.finishedAt() <= cutoff);
      summaries += before - room.pokerGames.size();
      if (room.pokerGames.isEmpty()) room.pokerGames = null;
    }
    if (room.durakGames != null) {
      int before = room.durakGames.size();
      room.durakGames.removeIf(game -> game.finishedAt() <= cutoff);
      summaries += before - room.durakGames.size();
      if (room.durakGames.isEmpty()) room.durakGames = null;
    }
    if (summaries > 0) {
      retention.deleted("game_summary", summaries);
      gone += summaries;
      changed = true;
    }
    int avatars = 0;
    for (var member : room.members.values())
      if (member.avatar != null && !member.occupiesSeat() && member.joinedAt <= cutoff) {
        member.avatar = null;
        avatars++;
      }
    if (avatars > 0) {
      retention.deleted("avatar", avatars);
      gone += avatars;
      dirty = true;
    }
    int before = room.messages == null ? 0 : room.messages.size();
    if (before > 0 && room.messages.removeIf(message -> message.createdAt() <= cutoff)) {
      retention.deleted("message", before - room.messages.size());
      gone += before - room.messages.size();
      dirty = true;
    }
    if (changed) {
      service.emit(room, "room.changed", Contracts.EventPayload.changed());
      dirty = true;
    }
    if (dirty) rooms.save(room, now);
    if (changed) events.publishEvent(new RoomChanged(id));
    return gone;
  }

  /**
   * Простить простой ядра: сроки, которые шли, пока ядро стояло, начинаются заново (05.12.2026).
   *
   * <p>Сроки восстановления и пустой комнаты — по настенным часам. Ядро хост замораживал на 30 с –
   * 3 мин, и первый же {@link #sweepRoom} после этого выводил из встречи всех, кто восстанавливал
   * связь, а пустую комнату закрывал как давно пустую — хотя ни вернуть связь, ни вернуться в
   * комнату, пока ядро стояло или перезапускалось, было нельзя. Людям на здоровых медиаузлах
   * приходило «встреча завершена». Поэтому перед первым проходом после простоя (его узнаёт {@link
   * Heartbeat}) у каждого, чей срок идёт, остаётся не меньше целого окна восстановления от мига,
   * когда ядро снова пошло ({@code resumedAt}), а пустота комнаты считается от него же.
   *
   * <p>Срок, которому и так идти дольше окна (вход во встречу — {@code join-seconds}), остаётся
   * своим: прощение сроков не укорачивает. И оно не навсегда — кто не вернулся и за новое окно,
   * выходит обычным проходом.
   *
   * <p>Участникам об этом не говорится ({@code room.changed} не уходит): для них не изменилось
   * ничего, кроме того, что их не вывели. Комната пишется, только если срок действительно сдвинулся
   * — иначе каждый перезапуск ядра переписывал бы все комнаты разом.
   *
   * <p>ОДИН ПРОСТОЙ — ОДНО ПРОЩЕНИЕ. Всё считается от {@code resumedAt}, а не от «сейчас»: повтор с
   * тем же мигом ничего не сдвигает и комнату не пишет. Когда пустота считалась от «сейчас», каждый
   * повторный вызов переписывал пустую комнату — раз в секунду, пока простой не отмечен.
   *
   * <p>Завершённая встреча не трогается: сроков восстановления в ней нет, а по её {@code
   * emptySince} считается срок хранения ({@link RoomState#lastSeenAt}) — каждый перезапуск ядра
   * начинал бы неделю тишины заново, и сохранённая встреча не уходила бы никогда.
   *
   * @param resumedAt когда ядро снова пошло, по настенным часам
   * @return сдвинулся ли хоть один срок
   */
  @Transactional
  public boolean forgive(String id, long resumedAt) {
    RoomState room;
    try {
      room = service.lock(id);
    } catch (Problem missing) {
      // Комнату убрали между чтением списка и этим проходом — прощать некому.
      return false;
    }
    if (room.closedAt != null) return false;
    long window = resumedAt + config.recoverySeconds() * 1000L;
    boolean moved = false;
    for (var m : room.members.values())
      if (m.recoveryDeadline != null && m.recoveryDeadline < window) {
        m.recoveryDeadline = window;
        moved = true;
      }
    if (room.emptySince != null && room.emptySince < resumedAt) {
      room.emptySince = resumedAt;
      moved = true;
    }
    if (moved) rooms.save(room, service.now());
    return moved;
  }

  @Transactional
  public void sweepRoom(String id) {
    var room = service.lock(id);
    long now = service.now();
    // Ядро стояло, и простой ещё не прощён (`Heartbeat`): срок восстановления и срок пустой комнаты
    // вышли, пока вернуться было некуда, — по ним сейчас никого не выводим и комнату не закрываем.
    // Спрашиваем после чтения времени: заморозка между двумя чтениями тогда не во вред.
    boolean stalled = heartbeat.stalled();
    boolean changed = false;
    // Отдельно от `changed`: не всякая правка состояния — новость для участников. Истёкшее
    // приглашение видно только серверу, и рассылать ради него `room.changed` незачем — а вот
    // сохранить надо, иначе следующий проход вычистит его заново, и так каждую секунду.
    boolean dirty = false;
    for (var m : room.members.values()) {
      if (!stalled && m.mediaAllowed() && m.recoveryDeadline != null && now >= m.recoveryDeadline) {
        m.status = EXPIRED;
        m.generation++;
        m.recoveryDeadline = null;
        m.screen = false;
        changed = true;
      }
      if (m.status == WAITING && now - m.joinedAt >= config.unusedRoomSeconds() * 1000L) {
        m.status = EXPIRED;
        changed = true;
      }
    }
    if (room.invites.values().removeIf(i -> i.expiresAt() <= now)) dirty = true;
    /*
     Все разошлись — гасим и то, что играло.

     Комната не закрывается сразу: ей отведены минуты на «я сейчас вернусь», и всё это время
     кино продолжало идти в пустом зале. Никто его не видел, но сервер тянул сегменты, а
     вернувшийся попадал в середину чужого фильма вместо своей встречи. Служебные участники
     здесь не считаются: музыкальный бот — это не зритель, и оставаться ради него не для кого
     (он и сам уходит, не услышав людей минуту).

     Место для восстановления связи уже учтено: пока человек переподключается, он занимает
     место, и до «никого нет» дело не доходит.
    */
    boolean watched =
        room.members.values().stream().anyMatch(m -> m.service == null && m.occupiesSeat());
    if (room.watch != null && !watched) {
      room.watch = null;
      changed = true;
    }
    /*
     Стол переживает уход всех дольше, чем кино, но не навсегда.

     Кино в пустом зале тянет сегменты с площадки, и гасить его надо сразу. Стол не делает
     ничего: это фишки, лежащие в снимке комнаты. А выйти всем на минуту — обычное дело («я за
     чаем»), и разобрать из-за этого игру с чужими стеками было бы куда хуже. Поэтому у пустого
     стола свой срок — десять минут, — и только по нему игра заканчивается сама.

     Что здесь делается кроме срока: стол узнаёт, кого из сидящих во встрече больше нет. За
     ушедшего он ходит сам — иначе один закрытый браузер держал бы круг все тридцать секунд.
    */
    if (room.poker != null) {
      var present =
          room.members.values().stream()
              .filter(m -> m.service == null && m.occupiesSeat())
              .map(m -> m.id)
              .collect(Collectors.toSet());
      if (room.poker.presence(present, now)) changed = true;
      // Раздающий закрыл вкладку — стол переходит тому, кто рядом, иначе раздать станет некому.
      if (room.poker.hostId != null && !present.contains(room.poker.hostId))
        heir(
                room,
                room.poker.seats.stream()
                    .filter(seat -> seat.taken() && present.contains(seat.memberId))
                    .map(seat -> seat.memberId))
            .ifPresent(
                heir -> {
                  if (!heir.equals(room.poker.hostId)) room.poker.host(heir);
                });
      if (room.poker.tick(now)) changed = true;
      /*
       Игра, которая кончилась сама, уходит в историю сразу — пока стол ещё на сцене.

       Победителя за столом видно, итоги открываются тут же, и это единственный момент, когда
       записать игру можно, ничего не спрашивая: она уже сыграна, а стол ещё цел.
      */
      if ("over".equals(room.poker.phase) && !room.poker.archived) {
        RoomService.archiveGame(room, "winner", now);
        changed = true;
      }
      /*
       Стол, за которым никого.

       Раньше он стоял до конца встречи: люди вставали, уходили, возвращались через час — и
       заставали чужую игру на сцене. Теперь у пустого стола есть срок ({@code Table.LINGER_MS}),
       и до него на сцене видно, сколько осталось. Срок идёт только пока за столом по-настоящему
       никого (ни раздачи, ни присутствующего игрока) и сбрасывается в ноль в тот же миг, как
       кто-то сел или вернулся: случайно завершённая игра — это чужие стеки, которых не вернуть.
      */
      long idleBefore = room.poker.idleSince;
      boolean expired = room.poker.linger(now, startedAt(now));
      if (room.poker.idleSince != idleBefore) changed = true;
      if (expired) {
        RoomService.archiveGame(room, "idle", now);
        room.poker = null;
        games.forget(id);
        changed = true;
      }
    }
    /*
     Стол дурака — тот же срок и та же причина, что у покерного.

     Разница ровно одна: записывать нечего. Партия дурака кончается дураком, и всё, что от неё
     остаётся, люди видели своими глазами. Поэтому здесь нет ни `archiveGame`, ни проверки
     «кончилась ли игра сама»: конец партии виден на сцене и живёт там до следующей раздачи.
    */
    if (room.durak != null) {
      var present =
          room.members.values().stream()
              .filter(m -> m.service == null && m.occupiesSeat())
              .map(m -> m.id)
              .collect(Collectors.toSet());
      if (room.durak.presence(present, now)) changed = true;
      if (room.durak.hostId != null && !present.contains(room.durak.hostId))
        heir(
                room,
                room.durak.seats.stream()
                    .filter(seat -> seat.taken() && present.contains(seat.memberId))
                    .map(seat -> seat.memberId))
            .ifPresent(
                heir -> {
                  if (!heir.equals(room.durak.hostId)) room.durak.host(heir);
                });
      if (room.durak.tick(now)) changed = true;
      /*
       Доигранная партия уходит в историю сразу — пока стол ещё на сцене.

       Это единственный момент, когда записать её можно, ничего не спрашивая: дурак уже назван, а
       стол ещё цел. Следующая раздача снимет отметку, и запись будет своя.
      */
      if ("over".equals(room.durak.phase) && !room.durak.archived) {
        RoomService.archiveDurak(room, now);
        changed = true;
      }
      long idleBefore = room.durak.idleSince;
      boolean expired = room.durak.linger(now, startedAt(now));
      if (room.durak.idleSince != idleBefore) changed = true;
      if (expired) {
        room.durak = null;
        changed = true;
      }
    }
    if (room.chess != null || room.gartic != null) {
      var present =
          room.members.values().stream()
              .filter(m -> m.service == null && m.occupiesSeat())
              .map(m -> m.id)
              .collect(Collectors.toSet());
      var nextHost =
          room.members.values().stream()
              .filter(m -> m.service == null && m.mediaAllowed())
              .sorted(java.util.Comparator.comparing((RoomState.Member m) -> !m.owner))
              .map(m -> m.id)
              .findFirst()
              .orElse(null);
      if (room.chess != null) {
        if (room.chess.presence(present, now)) changed = true;
        if (nextHost != null && !present.contains(room.chess.hostId)) {
          room.chess.host(nextHost);
          changed = true;
        }
        if (room.chess.tick(now)) changed = true;
        long idle = room.chess.idleSince;
        boolean expired = room.chess.linger(now, startedAt(now));
        if (idle != room.chess.idleSince) changed = true;
        if (expired) {
          room.chess = null;
          changed = true;
        }
      }
      if (room.gartic != null) {
        if (room.gartic.presence(present, now)) changed = true;
        if (nextHost != null && !present.contains(room.gartic.hostId)) {
          room.gartic.host(nextHost);
          changed = true;
        }
        if (room.gartic.tick(now)) changed = true;
        long idle = room.gartic.idleSince;
        boolean expired = room.gartic.linger(now, startedAt(now));
        if (idle != room.gartic.idleSince) changed = true;
        if (expired) {
          room.gartic = null;
          changed = true;
        }
      }
    }
    if (room.poker == null && room.durak == null && room.chess == null && room.gartic == null)
      games.forget(id);
    else games.schedule(id, RoomService.gameDeadline(room));
    /*
     Технические работы (R194): окно началось — встреча кончается тем же путём, что «Завершить для
     всех»: снимок с причиной всем, распуск комнаты SFU после фиксации. Проход идёт раз в секунду и
     на каждом узле, повтор ничего не меняет, а вошедшего в последний миг заберёт следующий проход.
    */
    if (room.closedAt == null && windows.active()) {
      service.close(room, RoomService.MAINTENANCE);
      changed = true;
    } else if (room.closedAt == null && warned(room)) changed = true;
    if (room.closedAt == null) {
      /*
       Пустая комната — та, где нет людей. Бот музыки людей не заменяет (правило E02, A2 модели
       угроз): раньше он, оставшись один, держал комнату открытой, пока сам не уйдёт.

       Комната, где за срок неиспользованной никто ни разу не вышел на связь, закрывается, даже
       если в ней кто-то «сидит»: скрипт, зовущий `rejoin` раз в сто секунд без единого
       медиасоединения, держал её часами.
      */
      boolean occupied =
          room.members.values().stream().anyMatch(m -> m.human() && m.occupiesSeat());
      long opened = room.openedAt != null ? room.openedAt : room.createdAt;
      var emptyBefore = room.emptySince;
      if (occupied) room.emptySince = null;
      else if (room.emptySince == null) room.emptySince = now;
      if (!Objects.equals(emptyBefore, room.emptySince)) dirty = true;
      // Занятая комната отсчитывает срок от последнего открытия (вернувшемуся в сохранённую встречу
      // нужны те же пять минут), пустая — как всегда, от создания.
      if ((!room.everConnected
              && now - (occupied ? opened : room.createdAt) >= config.unusedRoomSeconds() * 1000L)
          || (!stalled
              && !occupied
              && room.everConnected
              && room.emptySince != null
              && now - room.emptySince >= config.emptyRoomSeconds() * 1000L)) {
        service.close(room, room.everConnected ? "empty" : "unused");
        changed = true;
      } else if (ceiling(room, opened, now)) changed = true;
      else {
        if (presence(room, now)) changed = true;
        switch (idleIntegrations(room, now)) {
          case STOPPED -> changed = true;
          case MARKED -> dirty = true;
          case NONE -> {}
        }
      }
    }
    if (changed) {
      service.emit(room, "room.changed", Contracts.EventPayload.changed());
      dirty = true;
    }
    // Записываем только когда есть что записать. Раньше строка стояла безусловно, и это
    // значило: каждая комната переписывается раз в секунду до конца своих дней. Тридцать
    // сохранённых комнат — это тридцать обновлений в секунду и мегабайт с лишним WAL,
    // вечно, при том что не менялось ничего. Заодно `updated_at` снова значит «менялась»,
    // а не «уборка проходила мимо».
    if (dirty) rooms.save(room, now);
    // Объявлять изменение имеет смысл только после записи: до неё снимок ещё прежний.
    if (changed) events.publishEvent(new RoomChanged(id));
    if (room.closedAt == null) return;
    /*
     Сколько завершённой встрече ещё жить — решает один вопрос: сохранил ли её себе хоть кто-то.

     НЕ СОХРАНИЛ НИКТО — держать не для кого, и она уходит вместе с разговором (по умолчанию
     `stream.retention.unsaved-room: immediately`). Раньше такая комната лежала ещё час, и
     единственным, кто об этом знал, был диск.

     СОХРАНИЛ ХОТЯ БЫ ОДИН — начинается отсчёт от последнего входа человека, а не от закрытия:
     пока во встречу заходят, она остаётся, сколько бы месяцев ей ни было. Неделя тишины — и
     она уходит у всех разом, потому что записи избранного стоят на `ON DELETE CASCADE`.
     Отдельного «убрать у всех» здесь нет и быть не должно: список избранного — это ссылки на
     комнату, а не её копии. Убрал последний из избранного — встреча снова несохранённая, и
     срок у неё соответствующий.

     История уходит своим сроком (`closed-history`) и не может пережить саму комнату: удаление
     встречи уносит переписку в том же проходе.
    */
    var keep = config.retention();
    long roomUntil =
        rooms.saved(id)
            ? room.lastSeenAt(now) + keep.savedRoom().toMillis()
            : room.closedAt + keep.unsavedRoom().toMillis();
    if (RoomService.MAINTENANCE.equals(room.closedFor))
      roomUntil = Math.max(roomUntil, room.closedAt + MAINTENANCE_END_READABLE_MS);
    if (now < room.closedAt + keep.closedHistory().toMillis() && now < roomUntil) return;
    retention.deleted(
        "room_event",
        rooms.jdbc().sql("DELETE FROM room_events WHERE room_id=?").param(id).update());
    retention.deleted(
        "message", rooms.jdbc().sql("DELETE FROM messages WHERE room_id=?").param(id).update());
    rooms.jdbc().sql("DELETE FROM command_receipts WHERE room_id=?").param(id).update();
    // Вложения переживают комнату только физически: пока файл лежит на диске, строка о нём
    // нужна, иначе он станет ничьим. Минутный проход `AttachmentService` уносит просроченные
    // файлы сам, и комната уходит следующим заходом — позже, но без мусора на диске.
    if (now >= roomUntil
        && rooms
                .jdbc()
                .sql("SELECT COUNT(*) FROM attachments WHERE room_id=?")
                .param(id)
                .query(Long.class)
                .single()
            == 0) rooms.jdbc().sql("DELETE FROM rooms WHERE id=?").param(id).update();
  }

  /**
   * Потолок длительности встречи ({@code stream.meeting.max-duration}, A2 модели угроз).
   *
   * <p>За {@code warn-before} до конца всем уходит событие {@code meeting.warning}, а в снимке
   * появляется {@code endsAt} — один раз: метка в комнате и есть «уже предупредили». В срок встреча
   * завершается обычным {@link RoomService#close}: гаснут кино, музыка и столы, как после
   * «Завершить для всех». Вернуться из избранного можно — это новая встреча, и считается она
   * заново.
   *
   * @return изменилось ли что-то, о чём надо сказать участникам
   */
  private boolean ceiling(RoomState room, long opened, long now) {
    var meeting = config.meeting();
    if (meeting.maxDuration().compareTo(dev.mikki.stream.config.Term.FOREVER) >= 0) return false;
    long ends = opened + meeting.maxDuration().toMillis();
    if (now >= ends) {
      service.close(room, "ceiling");
      return true;
    }
    if (room.endsAt != null || now < ends - meeting.warnBefore().toMillis()) return false;
    room.endsAt = ends;
    service.emit(room, "meeting.warning", Contracts.EventPayload.changed());
    return true;
  }

  /**
   * Предупредить встречу об окне технических работ — один раз на окно; окно отменили, тоже событие.
   * Данные готовы, никто их пока не показывает: клиент перечитывает возможности сервера.
   *
   * @return изменилось ли что-то, о чём надо сказать участникам
   */
  private boolean warned(RoomState room) {
    var window = windows.warning();
    var id = window == null ? null : window.id();
    if (Objects.equals(room.maintenanceWarned, id)) return false;
    room.maintenanceWarned = id;
    service.emit(room, "maintenance.warning", Contracts.EventPayload.changed());
    return true;
  }

  /**
   * «Вы ещё здесь?» ({@code stream.meeting.presence-check}, A2 модели угроз).
   *
   * <p>Браузер сам говорит ядру, что за ним кто-то есть ({@code presence.confirm}), когда человек
   * говорит, двигает мышь, жмёт клавиши или держит камеру. Кто молчит дольше {@code
   * presence-check}, того спрашивают — один раз, полем {@code you.presenceBy} в снимке; кто не
   * ответил и за {@code presence-answer}, выходит обычным выходом, как по кнопке. Забытая вкладка
   * больше не держит место и встречу сутки до потолка длительности.
   *
   * <p>Спрашивают только людей, которым можно на связь: ожидающих у двери и ботов — нет. Записи
   * ушедших уходят из комнаты в том же проходе — снимок не растёт от каждого входа.
   *
   * @return спросили или вывели кого-то — участникам есть что узнать
   */
  private boolean presence(RoomState room, long now) {
    var meeting = config.meeting();
    boolean changed = false;
    room.presence.keySet().removeIf(id -> !asked(room, id));
    room.presenceAsked.removeIf(id -> !asked(room, id));
    if (meeting.presenceCheck().compareTo(dev.mikki.stream.config.Term.FOREVER) >= 0) return false;
    long check = meeting.presenceCheck().toMillis();
    long answer = meeting.presenceAnswer().toMillis();
    for (var member : room.members.values()) {
      if (!member.human() || !member.mediaAllowed()) continue;
      long last = room.presence.getOrDefault(member.id, member.joinedAt);
      if (now - last >= check + answer) {
        RoomService.depart(member);
        room.presence.remove(member.id);
        room.presenceAsked.remove(member.id);
        changed = true;
      } else if (now - last >= check && room.presenceAsked.add(member.id)) changed = true;
    }
    return changed;
  }

  /** Есть ли у этого участника что спрашивать: человек, которому можно на связь. */
  private static boolean asked(RoomState room, String memberId) {
    var member = room.members.get(memberId);
    return member != null && member.human() && member.mediaAllowed();
  }

  private enum Idle {
    NONE,
    MARKED,
    STOPPED
  }

  /**
   * Кино и музыка без людей на связи ({@code stream.meeting.idle-integrations}, A2).
   *
   * <p>Пустой зал кино гасит сразу (выше), а музыку бот выключает сам, не слыша людей минуту. Но
   * «людьми» обе считали занятые места — и вкладка, которая держит место без единого
   * медиасоединения (или скрипт, зовущий {@code rejoin}), держала и кино, и музыку часами. Здесь
   * сигнал присутствия — сама связь: если за {@code idle-integrations} ни один человек не был на
   * связи (CONNECTED), кино закрывается, а бот музыки уходит со встречи — служба видит это и
   * выключает плеер.
   */
  private Idle idleIntegrations(RoomState room, long now) {
    var bots =
        room.members.values().stream()
            .filter(m -> "music".equals(m.service) && m.occupiesSeat())
            .toList();
    boolean playing = room.watch != null || !bots.isEmpty();
    boolean online =
        room.members.values().stream()
            .anyMatch(m -> m.human() && m.status == RoomState.Status.CONNECTED);
    if (!playing || online) {
      if (room.idleSince == null) return Idle.NONE;
      room.idleSince = null;
      return Idle.MARKED;
    }
    if (room.idleSince == null) {
      room.idleSince = now;
      return Idle.MARKED;
    }
    if (now - room.idleSince < config.meeting().idleIntegrations().toMillis()) return Idle.NONE;
    room.watch = null;
    bots.forEach(RoomService::depart);
    room.idleSince = null;
    return Idle.STOPPED;
  }

  /**
   * Кому достаётся стол, чей ведущий ушёл: ведущему встречи, а если его нет — игроку за столом.
   *
   * <p>Раньше наследником мог быть только ведущий встречи. Встреча без него — обычное дело (позвал
   * друзей и вышел), и тогда стол оставался без хозяина: раздать, снять паузу или убрать его было
   * некому. С паузой это становилось тупиком навсегда — часы стоят, встать из-за стола на паузе
   * нельзя, а пустым стол не считается, пока партия идёт. Игрок за столом и так вправе сидеть и
   * ходить; право продолжить игру, которую он уже играет, — не больше этого.
   */
  private static Optional<String> heir(RoomState room, Stream<String> seated) {
    return room.members.values().stream()
        .filter(m -> m.owner && m.service == null && m.occupiesSeat())
        .map(m -> m.id)
        .findFirst()
        .or(() -> seated.findFirst());
  }
}
