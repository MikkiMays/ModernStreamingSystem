package dev.mikki.stream;

import static dev.mikki.stream.media.MediaReconciler.REMOVE_GRACE_MS;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.RETURNS_DEEP_STUBS;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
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
import dev.mikki.stream.shared.Problem;
import java.time.Duration;
import java.util.List;
import livekit.LivekitModels.ParticipantInfo;
import livekit.LivekitModels.TrackInfo;
import livekit.LivekitModels.TrackSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.dao.CannotAcquireLockException;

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
  final ListAppender<ILoggingEvent> journal = new ListAppender<>();
  final Logger logger = (Logger) LoggerFactory.getLogger(MediaReconciler.class);

  @AfterEach
  void tearDown() {
    logger.detachAppender(journal);
  }

  @BeforeEach
  void setUp() {
    journal.start();
    logger.addAppender(journal);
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

  // ПОКАЗ ЭКРАНА У СВЕРКИ (Р-175). Смена уровня показа или кодека снимает дорожку и публикует
  // новую. SFU держит снятую в списке, пока досылает зрителям пустые кадры (H.264 и VP8 — 0,2 с),
  // и всё это время у человека две дорожки показа. Сверка заставала этот миг и выводила его из
  // встречи.

  static final String PRESENTER = "presenter";
  RoomState meeting;
  RoomState.Member presenter;

  void presenting() {
    meeting = room("meeting", "fra");
    presenter = new RoomState.Member();
    presenter.id = PRESENTER;
    presenter.status = RoomState.Status.CONNECTED;
    presenter.screen = true;
    presenter.screenStarted = true;
    meeting.members.put(PRESENTER, presenter);
    when(repository.all()).thenReturn(List.of(meeting));
    when(rooms.read("meeting")).thenReturn(meeting);
  }

  /** Проход сверки в миг {@code at}: у SFU сессия {@code session} с такими дорожками показа. */
  void pass(long at, String session, String... screens) {
    var person = ParticipantInfo.newBuilder().setIdentity(PRESENTER).setSid(session);
    person.addTracks(TrackInfo.newBuilder().setSid("TR_mic").setSource(TrackSource.MICROPHONE));
    for (var sid : screens)
      person.addTracks(TrackInfo.newBuilder().setSid(sid).setSource(TrackSource.SCREEN_SHARE));
    pass(at, List.of(person.build()));
  }

  void pass(long at, List<ParticipantInfo> participants) {
    when(rooms.now()).thenReturn(at);
    when(gateway.participants(meeting)).thenReturn(participants);
    reconciler.reconcile();
  }

  /** Сколько раз сверка удалила участника у SFU за все проходы. */
  void assertRemovals(int times) {
    verify(gateway, times(times)).remove(meeting, PRESENTER);
  }

  List<String> warnings() {
    return journal.list.stream()
        .filter(e -> e.getLevel() == Level.WARN)
        .map(ILoggingEvent::getFormattedMessage)
        .toList();
  }

  /** Состояние, записанное на стенде 26.12.2026: снятая дорожка ещё в списке рядом с новой. */
  @Test
  void theOldScreenTrackStillListedNextToTheNewOneDoesNotRemoveThePresenter() {
    presenting();
    pass(0, "PA_1", "TR_old");
    pass(2000, "PA_1", "TR_old", "TR_new");
    pass(4000, "PA_1", "TR_new");
    assertRemovals(0);
    assertThat(warnings()).isEmpty();
  }

  @Test
  void twoScreenTracksHeldForTheWholeWindowRemoveThePresenterOnceAndSayWhy() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    pass(2000, "PA_1", "TR_1", "TR_2");
    pass(REMOVE_GRACE_MS - 1, "PA_1", "TR_1", "TR_2");
    assertRemovals(0);
    pass(REMOVE_GRACE_MS, "PA_1", "TR_1", "TR_2");
    pass(REMOVE_GRACE_MS + 2000, List.of());
    assertRemovals(1);
    assertThat(warnings())
        .containsExactly(
            "Reconcile removed a participant from room meeting: duplicate, held "
                + REMOVE_GRACE_MS
                + " ms");
  }

  /** Человек меняет уровень снова и снова: каждый раз — своё наложение, а не одно длинное. */
  @Test
  void aSinglePassWithoutTheViolationStartsTheWindowOver() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    pass(4000, "PA_1", "TR_1", "TR_2");
    pass(6000, "PA_1", "TR_2");
    pass(8000, "PA_1", "TR_2", "TR_3");
    pass(8000 + REMOVE_GRACE_MS - 1, "PA_1", "TR_2", "TR_3");
    assertRemovals(0);
    pass(8000 + REMOVE_GRACE_MS, "PA_1", "TR_2", "TR_3");
    assertRemovals(1);
  }

  @Test
  void aNewSfuSessionStartsTheWindowOver() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    pass(4000, "PA_1", "TR_1", "TR_2");
    pass(6000, "PA_2", "TR_3", "TR_4");
    pass(6000 + REMOVE_GRACE_MS - 1, "PA_2", "TR_3", "TR_4");
    assertRemovals(0);
    pass(6000 + REMOVE_GRACE_MS, "PA_2", "TR_3", "TR_4");
    assertRemovals(1);
  }

  // РЕДКИЕ ПРОХОДЫ. Проход ждёт медленный SFU, замок комнаты или паузу JVM, и два взгляда на
  // встречу разделяют 5 секунд и больше. Срок тогда выходит на втором же взгляде, а между ними
  // могло быть чисто: поэтому сверке нужны ещё и REMOVE_GRACE_PASSES проходов подряд.

  @Test
  void twoGlimpsesOfTwoSwitchesFarApartDoNotRemoveThePresenter() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    // Здесь человек чист, но проход в этот миг не заглядывал.
    pass(5800, "PA_1", "TR_2", "TR_3");
    pass(11_600, "PA_1", "TR_3");
    assertRemovals(0);
  }

  @Test
  void aLastingViolationSeenByRarePassesRemovesOnTheThird() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    pass(5800, "PA_1", "TR_1", "TR_2");
    assertRemovals(0);
    pass(11_600, "PA_1", "TR_1", "TR_2");
    assertRemovals(1);
    assertThat(warnings()).singleElement().asString().endsWith("duplicate, held 11600 ms");
  }

  /** Обычный шаг проходов: число проходов ничего не меняет, решает срок. */
  @Test
  void atTheNormalPaceTheFourthPassRemoves() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    pass(2000, "PA_1", "TR_1", "TR_2");
    pass(4000, "PA_1", "TR_1", "TR_2");
    assertRemovals(0);
    pass(6000, "PA_1", "TR_1", "TR_2");
    assertRemovals(1);
    assertThat(warnings()).singleElement().asString().endsWith("duplicate, held 6000 ms");
  }

  // ПРОХОД, КОТОРЫЙ УМЕР. База не дала замка другой комнаты или не прочла список комнат — проход
  // обрывается, планировщик пишет ошибку и начинает следующий. Увиденное раньше этим не
  // сберегается: взгляды с чистыми проходами между ними — не одно нарушение. Взглядов здесь по
  // три: двух сверке мало и без этого (REMOVE_GRACE_PASSES).

  static final RuntimeException LOCK = new CannotAcquireLockException("lock timeout");

  /** Проход дошёл до встречи, но умер на комнате после неё. */
  void passDyingOnAnotherRoom(long at, String... screens) {
    when(repository.all()).thenReturn(List.of(meeting, room("sick", "fra")));
    doThrow(LOCK).when(media).observe(eq("sick"), anyMap(), anyLong());
    assertThatThrownBy(() -> pass(at, "PA_1", screens)).isSameAs(LOCK);
  }

  @Test
  void aCleanPassThatDiesOnAnotherRoomStillStartsTheWindowOver() {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    passDyingOnAnotherRoom(2000, "TR_2");
    passDyingOnAnotherRoom(4000, "TR_2", "TR_3");
    passDyingOnAnotherRoom(6000, "TR_3");
    passDyingOnAnotherRoom(8000, "TR_3", "TR_4");
    assertRemovals(0);
  }

  /** Больная комната не чинится десять минут: память сверки всё равно чистит каждый проход. */
  @Test
  void aRoomFailingOnEveryPassDoesNotKeepOldGlimpsesAlive() {
    presenting();
    for (long at = 0; at <= 600_000; at += 2000)
      if (at % 200_000 == 0) passDyingOnAnotherRoom(at, "TR_1", "TR_2");
      else passDyingOnAnotherRoom(at, "TR_2");
    assertRemovals(0);
  }

  @Test
  void aPassThatCouldNotReadTheRoomListStartsTheWindowOver() {
    presenting();
    for (long at : new long[] {0, 4000, 8000}) {
      doReturn(List.of(meeting)).when(repository).all();
      pass(at, "PA_1", "TR_1", "TR_2");
      doThrow(LOCK).when(repository).all();
      assertThatThrownBy(() -> pass(at + 2000, "PA_1", "TR_2")).isSameAs(LOCK);
    }
    assertRemovals(0);
  }

  /** Тем же проходом чистится и окно разгона: исчезнувшая дорожка новой его не отдаёт. */
  @Test
  void aCleanPassThatDiesOnAnotherRoomAlsoRestartsTheRampUp() {
    presenting();
    presenter.screenStarted = false;
    pass(0, "PA_1", "TR_1");
    passDyingOnAnotherRoom(2000);
    passDyingOnAnotherRoom(4000, "TR_2");
    verify(media, never()).screenObserved(any(), any(), any());
  }

  /** Показ остановлен: флаг в ядре уже снят, а список SFU прочитан мигом раньше. */
  @Test
  void aScreenTrackOutlivingThePermissionForAMomentDoesNotRemoveThePresenter() {
    presenting();
    pass(0, "PA_1", "TR_1");
    presenter.screen = false;
    presenter.screenStarted = false;
    pass(2000, "PA_1", "TR_1");
    pass(4000, "PA_1");
    assertRemovals(0);
  }

  @Test
  void aScreenTrackWithoutPermissionHeldForTheWholeWindowRemovesThePresenter() {
    presenting();
    presenter.screen = false;
    presenter.screenStarted = false;
    pass(0, "PA_1", "TR_1");
    pass(4000, "PA_1", "TR_1");
    assertRemovals(0);
    // Окно разгона (4 с) прошло, но показа по такой дорожке сверка не открывает: ядро не разрешало.
    verify(media, never()).screenObserved(any(), any(), any());
    pass(REMOVE_GRACE_MS, "PA_1", "TR_1");
    pass(REMOVE_GRACE_MS + 2000, List.of());
    assertRemovals(1);
    assertThat(warnings())
        .containsExactly(
            "Reconcile removed a participant from room meeting: unpermitted, held "
                + REMOVE_GRACE_MS
                + " ms");
  }

  /** Дорожка без разрешения не выигрывает времени тем, что рядом появилась и пропала вторая. */
  @Test
  void theTwoScreenViolationsAreCountedSeparately() {
    presenting();
    presenter.screen = false;
    pass(0, "PA_1", "TR_1");
    pass(2000, "PA_1", "TR_1", "TR_2");
    pass(4000, "PA_1", "TR_1");
    assertRemovals(0);
    pass(REMOVE_GRACE_MS, "PA_1", "TR_1");
    assertRemovals(1);
  }

  /** Оба срока вышли разом: удаляют один раз и пишут одну строку. */
  @Test
  void bothViolationsDueInTheSamePassMakeOneRemovalAndOneLine() {
    presenting();
    presenter.screen = false;
    for (long at = 0; at <= 6000; at += 2000) pass(at, "PA_1", "TR_1", "TR_2");
    assertRemovals(1);
    assertThat(warnings())
        .containsExactly(
            "Reconcile removed a participant from room meeting: unpermitted, held 6000 ms");
  }

  /** Звук показа — дорожка того же показа, а не второй показ. */
  @Test
  void aShareWithSoundIsOneScreen() {
    presenting();
    var sharing =
        ParticipantInfo.newBuilder()
            .setIdentity(PRESENTER)
            .setSid("PA_1")
            .addTracks(TrackInfo.newBuilder().setSid("TR_1").setSource(TrackSource.SCREEN_SHARE))
            .addTracks(
                TrackInfo.newBuilder().setSid("TR_2").setSource(TrackSource.SCREEN_SHARE_AUDIO))
            .build();
    for (long at = 0; at <= 60_000; at += 2000) pass(at, List.of(sharing));
    assertRemovals(0);
  }

  // ВСТРЕЧУ НЕ УВИДЕЛИ. SFU не ответил, или узел молчит и комнату обошли: что у человека сейчас,
  // сверка не знает, и отсчёт начинается заново.

  void passesAroundAnUnseenOne(Runnable unseen) {
    presenting();
    pass(0, "PA_1", "TR_1", "TR_2");
    pass(2000, "PA_1", "TR_1", "TR_2");
    unseen.run();
    pass(6000, "PA_1", "TR_1", "TR_2");
    pass(8000, "PA_1", "TR_1", "TR_2");
    pass(10_000, "PA_1", "TR_1", "TR_2");
    assertRemovals(0);
    pass(12_000, "PA_1", "TR_1", "TR_2");
    assertRemovals(1);
  }

  @Test
  void aPassWithoutTheSfuAnswerStartsTheWindowOver() {
    passesAroundAnUnseenOne(
        () -> {
          when(rooms.now()).thenReturn(4000L);
          doThrow(Problem.unavailable()).when(gateway).participants(meeting);
          reconciler.reconcile();
          doReturn(List.of()).when(gateway).participants(meeting);
        });
  }

  @Test
  void aPassThatSkippedTheSilentNodeStartsTheWindowOver() {
    passesAroundAnUnseenOne(
        () -> {
          when(nodes.isUnreachable("fra")).thenReturn(true);
          pass(4000, "PA_1", "TR_1", "TR_2");
          when(nodes.isUnreachable("fra")).thenReturn(false);
        });
  }

  // НЕ УДАЛИЛИ — В ЖУРНАЛЕ НЕ ПИШУТ. SFU отказал в удалении: человек ещё там, следующий проход
  // повторит, и строка появится тогда.

  @Test
  void aFailedRemovalForScreenTracksIsNotWrittenAsDone() {
    presenting();
    doThrow(Problem.unavailable()).when(gateway).remove(meeting, PRESENTER);
    for (long at = 0; at <= 6000; at += 2000) pass(at, "PA_1", "TR_1", "TR_2");
    assertRemovals(1);
    assertThat(warnings()).isEmpty();
    doNothing().when(gateway).remove(meeting, PRESENTER);
    pass(8000, "PA_1", "TR_1", "TR_2");
    assertThat(warnings())
        .containsExactly(
            "Reconcile removed a participant from room meeting: duplicate, held 8000 ms");
  }

  @Test
  void aFailedRemovalForAccessIsNotWrittenAsDone() {
    presenting();
    meeting.closedAt = 1L;
    doThrow(Problem.unavailable()).when(gateway).remove(meeting, PRESENTER);
    pass(0, "PA_1", "TR_1");
    assertRemovals(1);
    assertThat(warnings()).isEmpty();
  }

  /**
   * Клиент, который {@code screen.started} не шлёт, сменил уровень во время разгона: показ всё
   * равно откроется — окно разгона пошло заново с прохода, где дорожка снова одна.
   */
  @Test
  void aSwitchDuringTheRampUpOnlyDelaysTheFallbackOpening() {
    presenting();
    presenter.screenStarted = false;
    pass(0, "PA_1", "TR_1");
    pass(2000, "PA_1", "TR_1", "TR_2");
    pass(4000, "PA_1", "TR_2");
    pass(6000, "PA_1", "TR_2");
    verify(media, never()).screenObserved(any(), any(), any());
    pass(8000, "PA_1", "TR_2");
    verify(media).screenObserved("meeting", PRESENTER, "PA_1");
    assertRemovals(0);
  }

  /** Три прохода подряд нужны, чтобы удалить; открытию показа хватает окна разгона. */
  @Test
  void theFallbackOpeningWaitsOnlyForTheRampUp() {
    presenting();
    presenter.screenStarted = false;
    pass(0, "PA_1", "TR_1");
    pass(4000, "PA_1", "TR_1");
    verify(media).screenObserved("meeting", PRESENTER, "PA_1");
  }

  // Условия доступа терпимости не знают: удаление — в том же проходе.

  @Test
  void aParticipantOfAClosedMeetingIsRemovedInTheSamePass() {
    presenting();
    meeting.closedAt = 1L;
    pass(2000, "PA_1", "TR_1");
    assertRemovals(1);
    assertThat(warnings())
        .containsExactly("Reconcile removed a participant from room meeting: closed");
  }

  @Test
  void aParticipantMissingFromTheRosterIsRemovedInTheSamePass() {
    presenting();
    meeting.members.clear();
    pass(2000, "PA_1");
    assertRemovals(1);
    assertThat(warnings())
        .containsExactly("Reconcile removed a participant from room meeting: absent");
  }

  @Test
  void aParticipantWithoutMediaAccessIsRemovedInTheSamePass() {
    presenting();
    presenter.status = RoomState.Status.REMOVED;
    pass(2000, "PA_1", "TR_1");
    assertRemovals(1);
    assertThat(warnings())
        .containsExactly("Reconcile removed a participant from room meeting: denied");
  }
}
