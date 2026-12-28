package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

import dev.mikki.stream.attachment.AttachmentService;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.game.DurakSummary;
import dev.mikki.stream.game.GameSummary;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.nio.file.Files;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Жизнь встречи видит тот, кто в ней (Р-171): переписку, людей, игры, сцену и вложения читает
 * человек, который сейчас во встрече. Вышедший и выпавший по сроку видят её из-за двери — название,
 * код, часы и конец; чтобы читать, возвращаются. Завершённую читают те, кто был в ней при
 * завершении.
 *
 * <p>Общая сцена: встреча без допуска, в ней Анна (создатель), Борис и Вера. Анна написала «до»,
 * Борис вышел, Анна написала «после».
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:inside;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
class InsideReadingTest {
  @Autowired RoomService rooms;
  @Autowired RoomRepository repository;
  @Autowired MediaService media;
  @Autowired AttachmentService attachments;
  @Autowired Lifecycle lifecycle;
  @Autowired FavoriteService favorites;
  @Autowired StreamProperties config;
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
    when(tus.terminate(anyString())).thenReturn(true);
  }

  /** Встреча сцены; {@code beforeLeave} — номер последнего события до выхода Бориса. */
  record Scene(Admission anna, Admission boris, Admission vera, long beforeLeave) {
    String id() {
      return anna.roomId();
    }
  }

  Scene scene() {
    var anna = create(false);
    var boris = join(anna, "Борис");
    var vera = join(anna, "Вера");
    present(anna, boris, vera);
    say(anna, "до");
    var before = rooms.read(anna.roomId()).sequence;
    command(boris, "leave", null);
    say(anna, "после");
    return new Scene(anna, boris, vera, before);
  }

  Admission create(boolean approval) {
    return rooms.create(new Create(UUID.randomUUID(), "Планёрка", "Анна", approval));
  }

  Admission join(Admission host, String name) {
    return rooms.join(
        host.roomId(), new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], name));
  }

  /** SFU видит этих участников на связи — и только их. */
  void present(Admission... all) {
    var seen = new HashMap<String, String>();
    for (var one : all) seen.put(one.participantId(), "PA_" + one.participantId());
    media.observe(all[0].roomId(), seen, now.incrementAndGet());
  }

  Ack command(Admission by, String type, String text) {
    return rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, text, null, 0));
  }

  void say(Admission by, String text) {
    now.incrementAndGet();
    command(by, "message.send", text);
  }

  /** Снимок этого человека; переписка страницами ({@code /messages}) — всегда та же, что в нём. */
  Snapshot seen(Admission by) {
    MessagePagesTest.same(rooms, by);
    return rooms.snapshot(by.roomId(), by.credential());
  }

  static List<String> texts(Snapshot snapshot) {
    return snapshot.messages().stream().map(RoomState.Message::text).toList();
  }

  /** Вид из-за двери: название, код и часы — как у сидящего, а жизни встречи нет. */
  void assertDoor(Snapshot door, Snapshot full) {
    assertThat(door.title()).isEqualTo(full.title());
    assertThat(door.code()).isEqualTo(full.code());
    assertThat(door.createdAt()).isEqualTo(full.createdAt());
    assertThat(door.startedAt()).isEqualTo(full.startedAt());
    assertThat(door.closedAt()).isEqualTo(full.closedAt());
    assertThat(door.sequence()).isEqualTo(full.sequence());
    assertThat(door.messages()).isEmpty();
    assertThat(door.participants()).isEmpty();
    assertThat(door.watch()).isNull();
    assertThat(door.poker()).isNull();
    assertThat(door.board()).isNull();
    assertThat(door.pokerGamesAt()).isZero();
    assertThat(door.durakGamesAt()).isZero();
  }

  /** Итоги доигранных игр — прямо в запись комнаты: сами партии этому тесту не нужны. */
  void played(String roomId) {
    var room = repository.get(roomId, false);
    room.pokerGames =
        new ArrayList<>(
            List.of(
                Json.read("{\"id\":\"p\",\"finishedAt\":" + now.get() + "}", GameSummary.class)));
    room.durakGames =
        new ArrayList<>(
            List.of(
                Json.read("{\"id\":\"d\",\"finishedAt\":" + now.get() + "}", DurakSummary.class)));
    repository.save(room, now.get());
  }

  /** Готовое вложение встречи: файл лежит на диске, загрузка завершена. */
  String attached(Admission by) throws Exception {
    var file =
        attachments.reserve(
            by.roomId(),
            by.credential(),
            new AttachmentService.Reserve(UUID.randomUUID(), "notes.txt", 4));
    attachments.begin(file.id(), by.credential(), 4);
    Files.createDirectories(attachments.path(file.id()).getParent());
    Files.writeString(attachments.path(file.id()), "test");
    attachments.complete(file.id(), 4);
    return file.id();
  }

  String stored(String roomId) {
    return jdbc.sql("SELECT state FROM rooms WHERE id=?")
        .param(roomId)
        .query(String.class)
        .single();
  }

  @Test
  void leftMemberSeesTheDoorNotTheRoom() {
    var scene = scene();
    // Сцена занята — тем, что вышедший видел бы: столом, кино, доской по очереди.
    Map<String, Command> stages = new LinkedHashMap<>();
    stages.put("poker", option("poker.open", "friendly"));
    stages.put(
        "watch",
        new Command(
            UUID.randomUUID(), "watch.open", null, null, 0, "youtube", "video", "abc", null));
    stages.put("board", option("board.open", null));
    for (var stage : stages.entrySet()) {
      rooms.command(scene.id(), scene.anna().credential(), stage.getValue());
      var full = seen(scene.anna());
      assertThat(
              switch (stage.getKey()) {
                case "poker" -> full.poker();
                case "watch" -> full.watch();
                default -> full.board();
              })
          .as("сидящий видит сцену: %s", stage.getKey())
          .isNotNull();
      assertDoor(seen(scene.boris()), full);
      command(scene.anna(), stage.getKey() + ".close", null);
    }
    played(scene.id());
    var full = seen(scene.anna());
    assertThat(texts(full)).containsExactly("до", "после");
    assertThat(full.pokerGamesAt()).isPositive();
    assertDoor(seen(scene.boris()), full);
    // Права — свои: у вышедшего их нет.
    assertThat(seen(scene.boris()).you().can()).isEmpty();
  }

  private static Command option(String type, String option) {
    return new Command(
        UUID.randomUUID(), type, null, null, 0, null, null, null, null, option, null, null);
  }

  @Test
  void leftMemberGetsNoLiveEvents() {
    var scene = scene();
    var replay = rooms.pass(scene.id()).replay(scene.boris().credential(), scene.beforeLeave());
    assertThat(replay.events()).isEmpty();
    assertThat(replay.reset()).isTrue();
    assertDoor(replay.snapshot(), seen(scene.anna()));
    // Сидящему те же события доходят лентой — отказ выше не потому, что досылать нечего.
    assertThat(
            rooms.pass(scene.id()).replay(scene.vera().credential(), scene.beforeLeave()).events())
        .extracting(Event::type)
        .contains("message.created");
  }

  @Test
  void leftMemberReadsNoAttachments() throws Exception {
    var scene = scene();
    var file = attached(scene.anna());
    assertThat(attachments.list(scene.id(), scene.vera().credential()))
        .extracting(AttachmentService.Attachment::id)
        .containsExactly(file);
    assertThat(attachments.download(file, scene.vera().credential()).id()).isEqualTo(file);

    assertThat(attachments.list(scene.id(), scene.boris().credential())).isEmpty();
    assertThatThrownBy(() -> attachments.download(file, scene.boris().credential()))
        .isInstanceOfSatisfying(
            Problem.class, refused -> assertThat(refused.status()).isEqualTo(403));
  }

  @Test
  void leftMemberReadsNoGameHistory() {
    var scene = scene();
    played(scene.id());
    assertThat(rooms.games(scene.id(), scene.vera().credential())).hasSize(1);
    assertThat(rooms.durakGames(scene.id(), scene.vera().credential())).hasSize(1);

    assertThat(rooms.games(scene.id(), scene.boris().credential())).isEmpty();
    assertThat(rooms.durakGames(scene.id(), scene.boris().credential())).isEmpty();
  }

  @Test
  void waitingMemberReadsNoGameHistory() {
    var anna = create(true);
    var waiting = join(anna, "Борис");
    played(anna.roomId());
    assertThat(rooms.read(anna.roomId()).members.get(waiting.participantId()).status)
        .isEqualTo(RoomState.Status.WAITING);
    assertThat(rooms.games(anna.roomId(), waiting.credential())).isEmpty();
    assertThat(rooms.durakGames(anna.roomId(), waiting.credential())).isEmpty();

    // Впустили — история беседы открылась.
    target(anna, "participant.approve", waiting);
    assertThat(rooms.games(anna.roomId(), waiting.credential())).hasSize(1);
    assertThat(rooms.durakGames(anna.roomId(), waiting.credential())).hasSize(1);
  }

  @Test
  void expiredMemberSeesTheDoor() {
    var anna = create(false);
    var boris = join(anna, "Борис");
    present(anna, boris);
    say(anna, "до");
    present(anna);
    // Связь восстанавливается — он всё ещё во встрече и читает её.
    assertThat(rooms.read(anna.roomId()).members.get(boris.participantId()).status)
        .isEqualTo(RoomState.Status.RECOVERING);
    assertThat(texts(seen(boris))).containsExactly("до");

    now.addAndGet(config.recoverySeconds() * 1000L);
    lifecycle.sweepRoom(anna.roomId());
    assertThat(rooms.read(anna.roomId()).members.get(boris.participantId()).status)
        .isEqualTo(RoomState.Status.EXPIRED);
    assertDoor(seen(boris), seen(anna));
    var replay = rooms.replay(anna.roomId(), boris.credential(), 0);
    assertThat(replay.reset()).isTrue();
    assertThat(replay.events()).isEmpty();
  }

  @Test
  void returnedMemberReadsEverything() {
    var scene = scene();
    var back =
        rooms.rejoin(
            scene.id(), scene.boris().credential(), new Rejoin(UUID.randomUUID(), "Борис"));
    assertThat(texts(seen(back))).containsExactly("до", "после");
    assertThat(seen(back).participants()).hasSize(3);
  }

  @Test
  void seatedAtCloseReadTheClosedMeeting() {
    var scene = scene();
    command(scene.anna(), "close", null);
    for (var seated : List.of(scene.anna(), scene.vera())) {
      assertThat(seen(seated).closedAt()).isNotNull();
      assertThat(texts(seen(seated))).containsExactly("до", "после");
    }
    var door = seen(scene.boris());
    assertThat(door.closedAt()).isNotNull();
    assertDoor(door, seen(scene.anna()));
  }

  /** Конец по техническим работам — причина, которую видно и из-за двери. */
  @Test
  void leftMemberSeesWhyTheMeetingEnded() {
    var scene = scene();
    var room = repository.get(scene.id(), false);
    rooms.close(room, "maintenance");
    repository.save(room, now.get());
    assertThat(texts(seen(scene.vera()))).containsExactly("до", "после");
    assertDoor(seen(scene.boris()), seen(scene.vera()));
    assertThat(seen(scene.boris()).endReason()).isEqualTo("maintenance");
  }

  @Test
  void reopenedMeetingForgetsWhoSatAtClose() {
    var scene = scene();
    var profile = "V".repeat(43);
    favorites.save(profile, scene.id(), scene.vera().credential());
    command(scene.anna(), "close", null);
    assertThat(texts(seen(scene.anna()))).containsExactly("до", "после");

    // Вера открыла встречу заново из избранного: это новая встреча, и Анны в ней пока нет.
    var vera = favorites.join(profile, scene.id(), new Rejoin(UUID.randomUUID(), "Вера"));
    assertThat(seen(vera).closedAt()).isNull();
    assertThat(texts(seen(vera))).containsExactly("до", "после");
    assertDoor(seen(scene.anna()), seen(vera));
    assertThat(stored(scene.id())).doesNotContain("atClose");

    var anna =
        rooms.rejoin(scene.id(), scene.anna().credential(), new Rejoin(UUID.randomUUID(), "Анна"));
    assertThat(texts(seen(anna))).containsExactly("до", "после");
  }

  /** Бот музыки — не человек: по снимку его служба решает, поднимать ли его заново. */
  @Test
  void serviceMemberReadsAsBefore() {
    var scene = scene();
    var music = rooms.addMusicService(scene.id(), UUID.randomUUID());
    command(music, "leave", null);
    assertThat(rooms.read(scene.id()).members.get(music.participantId()).status)
        .isEqualTo(RoomState.Status.LEFT);
    assertThat(texts(seen(music))).containsExactly("до", "после");
    assertThat(seen(music).participants())
        .extracting(Participant::id)
        .containsExactlyInAnyOrder(scene.anna().participantId(), scene.vera().participantId());
    assertThat(rooms.replay(scene.id(), music.credential(), scene.beforeLeave()).events())
        .isNotEmpty();
  }

  /** Проход рассылки знает, кто внутри: по нему решают, кому слать то, чего в ленте нет. */
  @Test
  void passNamesOnlyThoseInside() {
    var anna = create(true);
    var boris = join(anna, "Борис");
    var vera = join(anna, "Вера");
    var gleb = join(anna, "Глеб");
    var waiting = join(anna, "Дина");
    for (var guest : List.of(boris, vera, gleb)) target(anna, "participant.approve", guest);
    command(boris, "leave", null);
    target(anna, "participant.remove", gleb);
    var back =
        rooms.rejoin(anna.roomId(), vera.credential(), new Rejoin(UUID.randomUUID(), "Вера"));
    target(anna, "participant.approve", back);

    var pass = rooms.pass(anna.roomId());
    assertThat(pass.inside(anna.participantId())).isTrue();
    assertThat(pass.inside(back.participantId())).isTrue();
    assertThat(pass.inside(waiting.participantId())).as("ожидающий").isFalse();
    assertThat(pass.inside(boris.participantId())).as("вышедший").isFalse();
    assertThat(pass.inside(gleb.participantId())).as("исключённый").isFalse();
    assertThat(pass.inside(vera.participantId())).as("сменённый сеанс").isFalse();
    assertThat(pass.inside(UUID.randomUUID().toString())).as("незнакомый").isFalse();
  }

  void target(Admission host, String type, Admission whom) {
    rooms.command(
        host.roomId(),
        host.credential(),
        new Command(UUID.randomUUID(), type, null, whom.participantId(), 0));
  }

  /** Пометка появляется только с завершением: открытую встречу прежний образ читает как свою. */
  @Test
  void untouchedRoomIsWrittenAsBefore() {
    var scene = scene();
    assertThat(stored(scene.id())).doesNotContain("atClose");
    assertThat(Json.write(rooms.read(scene.id()))).doesNotContain("atClose");
  }
}
