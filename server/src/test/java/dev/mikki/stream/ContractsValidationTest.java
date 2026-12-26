package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;

import dev.mikki.stream.api.TelegramController;
import dev.mikki.stream.room.Contracts;
import dev.mikki.stream.room.Names;
import jakarta.validation.Validation;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

/**
 * Кто на самом деле проверяет {@code provider} у {@link Contracts.Command}.
 *
 * <p>{@code RoomServiceTest} зовёт {@code RoomService.command(...)} напрямую и ни разу не проходит
 * через {@code @Valid @RequestBody} у {@code ApiController} — единственное место, где
 * {@code @Pattern} у {@code provider} взаправду срабатывает. Убери «vk» из {@code WATCH_PROVIDERS}
 * — и все тесты службы останутся зелёными: площадку приняли бы без единой проверки. Этот тест ходит
 * к самой аннотации напрямую, тем же приёмом, что {@code
 * RoomServiceTest.everyCommandTypeTheRoomKnowsPassesRequestValidation} для типа команды, — но для
 * площадки. Ни Spring, ни база здесь не нужны: {@code jakarta.validation} проверяет аннотации сам.
 *
 * <p>Класс живёт в {@code dev.mikki.stream}, не в {@code dev.mikki.stream.room}: {@code
 * ArchitectureTest} запрещает пакету {@code room} звать {@code ..api..}, а под этот шаблон ArchUnit
 * подводит и {@code org.assertj.core.api} — с любым AssertJ внутри пакета {@code room} правило
 * падает на чужом «api», которого там и не было в виду. Ровно поэтому и {@code RoomServiceTest}
 * живёт здесь же, а не в {@code room}.
 */
class ContractsValidationTest {

  /** Команда открытия ролика с заданной площадкой; остальные поля заведомо проходят проверку. */
  private static Contracts.Command watchOpen(String provider) {
    return new Contracts.Command(
        UUID.randomUUID(), "watch.open", null, null, 0, provider, "video", "abc", null);
  }

  /**
   * Шесть площадок — списком в самом тесте, а не {@code WATCH_PROVIDERS.split(...)}: список из
   * константы всегда совпадёт сам с собой, что бы в нём ни было, и ни разу не заметит пропажи.
   */
  @Test
  void everyDeclaredProviderPassesValidation() {
    try (var factory = Validation.buildDefaultValidatorFactory()) {
      var validator = factory.getValidator();
      for (var provider : new String[] {"youtube", "twitch", "vk", "rutube", "ivi", "link"})
        assertThat(validator.validate(watchOpen(provider))).as("площадка %s", provider).isEmpty();
    }
  }

  /**
   * Незнакомое имя и почти угаданное — регистр, лишний пробел — не проходят вовсе. {@code jellyfin}
   * тоже: площадку отменили раньше, чем у неё появилась служба, и открыть её комнате значило бы
   * показать всем только отказ плеера.
   */
  @Test
  void unknownAndNearMissProvidersAreRejected() {
    try (var factory = Validation.buildDefaultValidatorFactory()) {
      var validator = factory.getValidator();
      for (var provider : new String[] {"netflix", "YouTube", "youtube ", "jellyfin"}) {
        var violations = validator.validate(watchOpen(provider));
        assertThat(violations).as("площадка %s", provider).isNotEmpty();
        assertThat(violations)
            .as("площадка %s: отказ именно на provider", provider)
            .anyMatch(v -> v.getPropertyPath().toString().equals("provider"));
      }
    }
  }

  static final String ROW = "0f8fad5b-d9cb-469f-a165-70867728950e";

  /** Команда {@code e2ee.post} с этими полями; вид и форму под него сверяет {@code E2eePost}. */
  private static Contracts.Command post(
      String data, Map<String, String> boxes, List<String> to, String envelope) {
    return new Contracts.Command(
        UUID.randomUUID(),
        "e2ee.post",
        null,
        null,
        0,
        null,
        null,
        null,
        null,
        "key",
        null,
        null,
        null,
        null,
        null,
        data,
        boxes,
        null,
        to,
        envelope);
  }

  private static List<String> rows(int count) {
    return IntStream.range(0, count).mapToObj(_ -> UUID.randomUUID().toString()).toList();
  }

  private static Map<String, String> boxes(int count, String box) {
    var boxes = new HashMap<String, String>();
    for (var row : rows(count)) boxes.put(row, box);
    return boxes;
  }

  /**
   * Поля сообщений шифрования: base64url без дополнения, номера строк — UUID в нижнем регистре, не
   * больше 64 пакетов и 64 адресатов. Текст отказа значения не повторяет: его могут напечатать.
   */
  @Test
  void encryptionFieldsAreBounded() {
    try (var factory = Validation.buildDefaultValidatorFactory()) {
      var validator = factory.getValidator();
      var fine = new ArrayList<Contracts.Command>();
      fine.add(post("A".repeat(21_846), null, null, null));
      fine.add(post("azAZ09-_", boxes(64, "A".repeat(342)), null, null));
      fine.add(post("AA", null, rows(64), null));
      fine.add(post(null, null, null, "e1:" + "A".repeat(32_768)));
      for (var command : fine) assertThat(validator.validate(command)).isEmpty();

      var broken = new HashMap<String, List<Contracts.Command>>();
      broken.put(
          "data",
          List.of(
              post("AAAA+", null, null, null),
              post("AAAA/", null, null, null),
              post("AAAA=", null, null, null),
              post("AAAA\n", null, null, null),
              post("A".repeat(21_847), null, null, null)));
      broken.put(
          "boxes",
          List.of(
              post("AA", boxes(65, "AA"), null, null),
              post("AA", Map.of("не-строка", "AA"), null, null),
              post("AA", Map.of(ROW.toUpperCase(java.util.Locale.ROOT), "AA"), null, null),
              post("AA", Map.of(ROW, "A".repeat(343)), null, null),
              post("AA", Map.of(ROW, ""), null, null),
              post("AA", Map.of(ROW, "AA="), null, null)));
      broken.put(
          "to",
          List.of(
              post("AA", null, rows(65), null),
              post("AA", null, List.of("не-строка"), null),
              post("AA", null, List.of(ROW.toUpperCase(java.util.Locale.ROOT)), null)));
      broken.put(
          "envelope",
          List.of(
              post(null, null, null, "e1:" + "A".repeat(32_769)),
              post(null, null, null, "e1:"),
              post(null, null, null, "e2:AAAA"),
              post(null, null, null, "AAAA"),
              post(null, null, null, "e1:AAAA=")));
      broken.forEach(
          (field, commands) -> {
            for (var command : commands)
              assertThat(validator.validate(command))
                  .as("поле %s", field)
                  .isNotEmpty()
                  .allSatisfy(
                      v -> {
                        assertThat(v.getPropertyPath().toString()).startsWith(field);
                        assertThat(v.getMessage()).doesNotContain("AAAA", "не-строка");
                      });
          });
      // Команда без новых полей проходит, как раньше.
      assertThat(
              validator.validate(
                  new Contracts.Command(UUID.randomUUID(), "message.send", "Привет", null, 0)))
          .isEmpty();
    }
  }

  /** Запись двери гостя (шаг 4б): личность по образцу, остальное — заведомо годное. */
  private static TelegramController.GuestEnter guest(
      String identity, String name, String invitedBy, Long enteredAt) {
    return new TelegramController.GuestEnter(
        UUID.randomUUID(), identity, name, invitedBy, null, enteredAt);
  }

  static final String GUEST_IDENTITY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  /**
   * Дверь гостя службы Telegram: личность — по образцу, имя гостя — как у любого входа (не пустое,
   * ≤ 40 знаков), имя пригласившего — ≤ 40 знаков или вовсе нет, время первого входа — не раньше
   * начала отсчёта. {@code TelegramRoomsTest} ходит в дверь с годными телами — границы полей
   * проверяет только аннотация.
   */
  @Test
  void guestDoorValidatesItsBody() {
    try (var factory = Validation.buildDefaultValidatorFactory()) {
      var validator = factory.getValidator();
      assertThat(validator.validate(guest(GUEST_IDENTITY, "Олег", null, null))).isEmpty();
      assertThat(validator.validate(guest(GUEST_IDENTITY, "О".repeat(40), "И".repeat(40), 0L)))
          .isEmpty();
      var broken =
          java.util.Map.of(
              "identity", guest("не-личность", "Олег", null, null),
              "name", guest(GUEST_IDENTITY, " ", null, null),
              "invitedBy", guest(GUEST_IDENTITY, "Олег", "И".repeat(41), null),
              "enteredAt", guest(GUEST_IDENTITY, "Олег", null, -1L));
      broken.forEach(
          (field, request) ->
              assertThat(validator.validate(request))
                  .as("поле %s", field)
                  .isNotEmpty()
                  .allMatch(v -> v.getPropertyPath().toString().equals(field)));
      assertThat(validator.validate(guest(GUEST_IDENTITY, "О".repeat(41), null, null)))
          .anyMatch(v -> v.getPropertyPath().toString().equals("name"));
      assertThat(validator.validate(guest(null, "Олег", null, null)))
          .anyMatch(v -> v.getPropertyPath().toString().equals("identity"));
      assertThat(
              validator.validate(
                  new TelegramController.GuestEnter(
                      null, GUEST_IDENTITY, "Олег", null, null, null)))
          .anyMatch(v -> v.getPropertyPath().toString().equals("commandId"));
    }
  }

  /**
   * Имя пригласившего в подписи гостя: чистится, как имя участника, и не длиннее 40 знаков; пустое
   * и «чужое» подписью не становится вовсе — вход гостя из-за чужого имени не срывается.
   */
  @Test
  void inviterNameIsCleanedOrDropped() {
    assertThat(Names.inviter("  Иван\u202E   Петров ")).isEqualTo("Иван Петров");
    assertThat(Names.inviter(null)).isNull();
    assertThat(Names.inviter(" \u200B ")).isNull();
    assertThat(Names.inviter("Поддержка Cord")).isNull();
    assertThat(Names.inviter("Сord admin")).isNull();
    assertThat(Names.inviter("Корделия")).isEqualTo("Корделия");
    // Знаки вне основной плоскости считаются по одному и пополам не режутся.
    var long41 = "😀".repeat(41);
    assertThat(Names.inviter(long41)).isEqualTo("😀".repeat(40));
    assertThat(Names.inviter("я".repeat(39) + " б")).isEqualTo("я".repeat(39));
  }

  /** Запись гостя печатается без личности и без имён: её могут напечатать журнал или отладка. */
  @Test
  void guestRequestHidesIdentityAndNames() {
    assertThat(guest(GUEST_IDENTITY, "Олег Секретов", "Иван Тайный", 5L).toString())
        .doesNotContain(GUEST_IDENTITY)
        .doesNotContain("Секретов")
        .doesNotContain("Тайный");
  }
}
