package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.when;

import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.*;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/**
 * Расписка команды ({@code command_receipts}) хранит ответ, чтобы повтор получил его же, — а в
 * ответе входа и приглашения лежат пропуск и ссылка. С флагом {@code stream.receipts-sealed}
 * (Р-172) она запечатана ключом сервера, и отпечаток запроса — тоже с ключом. Читаются оба вида при
 * любом флаге: выкатка в две фазы, и расписки прежнего образа живут ещё сутки.
 */
class SealedReceiptsTest {
  /** Общая сцена: встреча ведущего и строки расписок, какими они лежат в базе. */
  abstract static class Scene {
    @Autowired RoomService rooms;
    @Autowired Secrets secrets;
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

    Admission host() {
      return rooms.create(new Create(UUID.randomUUID(), "Встреча", "Ведущий", false));
    }

    static Join join(Admission host) {
      return new Join(UUID.randomUUID(), host.inviteUrl().split("invite=")[1], "Гость");
    }

    static Command say(String text) {
      return new Command(UUID.randomUUID(), "message.send", text, null, 0);
    }

    Ack command(Admission by, Command command) {
      return rooms.command(by.roomId(), by.credential(), command);
    }

    record Row(String scope, String commandId, String fingerprint, String response) {}

    List<Row> rows() {
      return jdbc.sql("SELECT scope,command_id,fingerprint,response FROM command_receipts")
          .query(
              (rs, n) ->
                  new Row(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)))
          .list();
    }

    Row row(UUID commandId) {
      return rows().stream()
          .filter(row -> row.commandId().equals(commandId.toString()))
          .findFirst()
          .orElseThrow();
    }

    /** Переписать расписку в другой вид — как её оставил бы образ с другим флагом. */
    void rewrite(Row row, String fingerprint, String response) {
      assertThat(
              jdbc.sql(
                      "UPDATE command_receipts SET fingerprint=?,response=? WHERE scope=? AND"
                          + " command_id=?")
                  .params(fingerprint, response, row.scope(), row.commandId())
                  .update())
          .isEqualTo(1);
    }

    static String pass(Admission admission) {
      return admission.credential().split("\\.", 2)[1];
    }
  }

  @Nested
  @SpringBootTest(
      properties = {
        "spring.datasource.url=jdbc:h2:mem:sealed;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "stream.scheduling-enabled=false",
        "stream.files-root=./.local/test-uploads",
        "stream.receipts-sealed=true"
      })
  @ActiveProfiles("local")
  class FlagOn extends Scene {
    @Test
    void receiptKeepsNoPassNorInvite() {
      var host = host();
      var request = join(host);
      var guest = rooms.join(host.roomId(), request);
      var invite = new Command(UUID.randomUUID(), "invite.create", null, null, 0);
      var link = command(host, invite).value();
      var message = say("Никому не показывай");
      command(host, message);
      assertThat(link).contains("#invite=");

      assertThat(rows()).hasSize(4);
      for (var row : rows())
        assertThat(row.response())
            .startsWith("s1:")
            .doesNotContain(pass(host))
            .doesNotContain(pass(guest))
            .doesNotContain("#invite=")
            .doesNotContain(link)
            .doesNotContain("Никому не показывай")
            .doesNotContain("Встреча");
      // Отпечаток запроса — с ключом.
      assertThat(row(message.commandId()).fingerprint())
          .isNotEqualTo(Secrets.hash(Json.write(message)));
      assertThat(row(request.commandId()).fingerprint())
          .isNotEqualTo(Secrets.hash(Json.write(request)));
    }

    @Test
    void repeatReturnsTheSameAdmission() {
      var create = new Create(UUID.randomUUID(), "Встреча", "Ведущий", false);
      var host = rooms.create(create);
      var again = rooms.create(create);
      assertThat(again.credential()).isEqualTo(host.credential());
      assertThat(again.inviteUrl()).isEqualTo(host.inviteUrl()).isNotNull();
      assertThat(again).isEqualTo(host);

      var request = join(host);
      var guest = rooms.join(host.roomId(), request);
      assertThat(rooms.join(host.roomId(), request)).isEqualTo(guest);
      var invite = new Command(UUID.randomUUID(), "invite.create", null, null, 0);
      assertThat(command(host, invite)).isEqualTo(command(host, invite));
      assertThat(rooms.read(host.roomId()).members).hasSize(2);
    }

    @Test
    void reusedCommandIdWithOtherBodyConflicts() {
      var host = host();
      var first = say("Раз");
      command(host, first);
      assertThatThrownBy(
              () -> command(host, new Command(first.commandId(), "message.send", "Два", null, 0)))
          .isInstanceOfSatisfying(
              Problem.class,
              refused -> {
                assertThat(refused.status()).isEqualTo(409);
                assertThat(refused.code()).isEqualTo("COMMAND_REUSED");
              });
    }

    /** Расписки прежнего образа живут до суток: повтор, пришедший после выкатки, получает своё. */
    @Test
    void legacyReceiptIsStillHonoured() {
      var host = host();
      var request = join(host);
      var guest = rooms.join(host.roomId(), request);
      rewrite(row(request.commandId()), Secrets.hash(Json.write(request)), Json.write(guest));
      assertThat(rooms.join(host.roomId(), request)).isEqualTo(guest);

      // И другой запрос с тем же номером по ней — всё так же отказ.
      var other = new Join(request.commandId(), request.invite(), "Другой");
      assertThatThrownBy(() -> rooms.join(host.roomId(), other))
          .isInstanceOfSatisfying(
              Problem.class, refused -> assertThat(refused.code()).isEqualTo("COMMAND_REUSED"));
    }

    /** Печать привязана к своей расписке: переставленная в чужую строку она не открывается. */
    @Test
    void sealBelongsToItsReceipt() {
      var host = host();
      var first = say("Раз");
      var second = say("Два");
      command(host, first);
      command(host, second);
      rewrite(
          row(second.commandId()),
          row(second.commandId()).fingerprint(),
          row(first.commandId()).response());
      assertThatThrownBy(() -> command(host, second)).isInstanceOf(IllegalStateException.class);
    }
  }

  @Nested
  @SpringBootTest(
      properties = {
        "spring.datasource.url=jdbc:h2:mem:unsealed;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "stream.scheduling-enabled=false",
        "stream.files-root=./.local/test-uploads"
      })
  @ActiveProfiles("local")
  class FlagOff extends Scene {
    /** Прежний образ при откате читает только такие. */
    @Test
    void flagOffWritesTheOldFormat() {
      var host = host();
      var request = join(host);
      var guest = rooms.join(host.roomId(), request);
      var row = row(request.commandId());
      assertThat(Json.read(row.response(), Admission.class)).isEqualTo(guest);
      assertThat(row.fingerprint()).isEqualTo(Secrets.hash(Json.write(request)));
    }

    /** Флаг выключили обратно: расписки, записанные с ним, отдаются, пока не вышел их срок. */
    @Test
    void flagOffStillReadsSealedReceipts() {
      var host = host();
      var request = join(host);
      var guest = rooms.join(host.roomId(), request);
      var row = row(request.commandId());
      rewrite(
          row,
          secrets.derive("receipt:" + Json.write(request)),
          secrets.seal("receipt", row.scope() + ":" + row.commandId(), row.response()));
      assertThat(row(request.commandId()).response()).startsWith("s1:");
      assertThat(rooms.join(host.roomId(), request)).isEqualTo(guest);
    }
  }
}
