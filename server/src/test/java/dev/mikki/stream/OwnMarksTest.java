package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.when;

import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Свои пометки — картинка, «звук встречи», причина остановки камеры — ставит тот, кто занимает
 * место во встрече. У вышедшего плитки нет, и встречу его пометка не меняет. Ожидающий у двери
 * ставит картинку и «звук встречи». О камере говорит сама страница, а не человек, поэтому тем, кому
 * её показывать некому, ядро не отказывает: принимает и ничего не меняет.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:ownmarks;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
class OwnMarksTest {
  static final String PICTURE = "data:image/png;base64,iVBORw0KGgo=";

  /** Она же в строке {@code CsvSource}: в data URI есть запятая. */
  static final String PICTURE_CSV = "'" + PICTURE + "'";

  @Autowired RoomService rooms;
  @Autowired JdbcClient jdbc;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
  }

  Admission create(boolean approval) {
    return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", approval));
  }

  Admission join(Admission host) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость"));
  }

  Ack command(Admission by, String type, String text) {
    return rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, text, null, 0));
  }

  String stored(String roomId) {
    return jdbc.sql("SELECT state FROM rooms WHERE id=?")
        .param(roomId)
        .query(String.class)
        .single();
  }

  /** Виды событий журнала встречи после номера. */
  List<String> journal(String roomId, long after) {
    return jdbc
        .sql("SELECT body FROM room_events WHERE room_id=? AND sequence>? ORDER BY sequence")
        .params(roomId, after)
        .query(String.class)
        .list()
        .stream()
        .map(body -> Json.read(body, Event.class).type())
        .toList();
  }

  /** Принято, а встреча об этом не узнала: ни записи, ни события. */
  void acceptedWithoutTrace(Admission by, String type, String text) {
    var before = stored(by.roomId());
    var sequence = rooms.read(by.roomId()).sequence;
    var ack = command(by, type, text);
    assertThat(ack.ok()).isTrue();
    assertThat(ack.sequence()).isEqualTo(sequence);
    assertThat(stored(by.roomId())).isEqualTo(before);
    assertThat(rooms.read(by.roomId()).sequence).isEqualTo(sequence);
  }

  /** Отказ «вход закончился», и встреча о попытке не узнала: ни записи, ни события. */
  void refusedWithoutTrace(Admission by, String type, String text, String code) {
    var before = stored(by.roomId());
    var sequence = rooms.read(by.roomId()).sequence;
    assertThatThrownBy(() -> command(by, type, text))
        .isInstanceOfSatisfying(
            Problem.class,
            refused -> {
              assertThat(refused.status()).isEqualTo(410);
              assertThat(refused.code()).isEqualTo(code);
            });
    assertThat(stored(by.roomId())).isEqualTo(before);
    assertThat(rooms.read(by.roomId()).sequence).isEqualTo(sequence);
  }

  @ParameterizedTest
  @CsvSource({"profile.avatar," + PICTURE_CSV, "self.deafen,true"})
  void leftMemberCannotMarkHimself(String type, String text) {
    var host = create(false);
    var guest = join(host);
    command(guest, "leave", null);
    refusedWithoutTrace(guest, type, text, "SESSION_ENDED");
  }

  @Test
  void waitingMemberShowsHisPicture() {
    var host = create(true);
    var guest = join(host);
    assertThat(rooms.read(host.roomId()).members.get(guest.participantId()).status)
        .isEqualTo(RoomState.Status.WAITING);
    assertThat(command(guest, "profile.avatar", PICTURE).ok()).isTrue();
    assertThat(rooms.snapshot(host.roomId(), host.credential()).participants())
        .filteredOn(person -> person.id().equals(guest.participantId()))
        .singleElement()
        .extracting(Participant::avatar)
        .isEqualTo(PICTURE);
  }

  /**
   * Причину остановки камеры страница шлёт сама и на отказ повторяет её с паузой. После конца входа
   * повторять было бы нечего и незачем, поэтому ответ — «принято», и встреча не меняется. Снятие
   * пометки — тоже: у вышедшего прежняя пометка и так не действует.
   */
  @ParameterizedTest
  @ValueSource(strings = {"link", ""})
  void cameraHoldAfterLeavingIsAcceptedAndChangesNothing(String text) {
    var host = create(false);
    var guest = join(host);
    command(guest, "camera.hold", "device");
    command(guest, "leave", null);
    acceptedWithoutTrace(guest, "camera.hold", text);
  }

  @Test
  void cameraHoldInClosedMeetingIsAcceptedAndChangesNothing() {
    var host = create(false);
    command(host, "close", null);
    acceptedWithoutTrace(host, "camera.hold", "link");
  }

  @Test
  void cameraHoldAtTheDoorIsAcceptedAndChangesNothing() {
    var host = create(true);
    acceptedWithoutTrace(join(host), "camera.hold", "link");
  }

  /** Кнопка наушников есть и у ожидающего: ведущий видит, что тот сейчас никого не услышит. */
  @Test
  void waitingMemberTurnsTheMeetingSoundOff() {
    var host = create(true);
    var guest = join(host);
    assertThat(command(guest, "self.deafen", "true").ok()).isTrue();
    var waiting = rooms.read(host.roomId()).members.get(guest.participantId());
    assertThat(waiting.status).isEqualTo(RoomState.Status.WAITING);
    assertThat(waiting.deafened).isTrue();
    assertThat(command(guest, "self.deafen", "false").ok()).isTrue();
    assertThat(rooms.read(host.roomId()).members.get(guest.participantId()).deafened).isNull();
  }

  /** Завершённая встреча пометок не меняет: показывать их некому. */
  @ParameterizedTest
  @CsvSource({"profile.avatar," + PICTURE_CSV, "self.deafen,true"})
  void closedMeetingTakesNoMarks(String type, String text) {
    var host = create(false);
    command(host, "close", null);
    refusedWithoutTrace(host, type, text, "ROOM_CLOSED");
  }

  /** Выйти второй раз — уже ничего: ни перемены в записи, ни события остальным. */
  @Test
  void leavingAgainTellsNobody() {
    var host = create(false);
    var guest = join(host);
    command(guest, "leave", null);
    acceptedWithoutTrace(guest, "leave", null);
  }

  /**
   * Одна команда — одно «комната изменилась»: по каждому все во встрече перечитывают снимок, и
   * второе было бы лишним перечитыванием у каждого.
   */
  @ParameterizedTest
  @CsvSource({"profile.avatar," + PICTURE_CSV, "self.deafen,true"})
  void markIsOneEvent(String type, String text) {
    var host = create(false);
    var before = rooms.read(host.roomId()).sequence;
    assertThat(command(host, type, text).sequence()).isEqualTo(before + 1);
    assertThat(rooms.read(host.roomId()).sequence).isEqualTo(before + 1);
    assertThat(journal(host.roomId(), before)).containsExactly("room.changed");
  }

  /** Та же пометка ещё раз: принято, а во встрече не изменилось ничего. */
  @ParameterizedTest
  @CsvSource({"profile.avatar," + PICTURE_CSV, "self.deafen,true"})
  void sameMarkAgainTellsNobody(String type, String text) {
    var host = create(false);
    command(host, type, text);
    acceptedWithoutTrace(host, type, text);
  }
}
