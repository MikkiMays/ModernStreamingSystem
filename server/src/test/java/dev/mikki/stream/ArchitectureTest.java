package dev.mikki.stream;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.constructors;
import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.methods;
import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;

import com.tngtech.archunit.core.domain.JavaCodeUnit;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.lang.ArchCondition;
import com.tngtech.archunit.lang.ConditionEvents;
import com.tngtech.archunit.lang.SimpleConditionEvent;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.media.MediaService;
import dev.mikki.stream.room.Contracts.Admission;
import dev.mikki.stream.room.Contracts.Create;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.room.RoomState;
import java.util.Arrays;
import java.util.Set;
import java.util.UUID;
import java.util.function.BiConsumer;
import java.util.function.Predicate;
import java.util.stream.Collectors;
import org.junit.jupiter.api.Test;

class ArchitectureTest {
  @Test
  void domainDoesNotDependOnWebOrMediaTransport() {
    var classes = new ClassFileImporter().importPackages("dev.mikki.stream");
    noClasses()
        .that()
        .resideInAPackage("..room..")
        .should()
        .dependOnClassesThat()
        .resideInAnyPackage(
            "..api..", "..events..", "..media..", "io.livekit..", "org.springframework.web..")
        .check(classes);
    noClasses()
        .that()
        .resideInAnyPackage("..room..", "..media..", "..attachment..", "..access..")
        .should()
        .dependOnClassesThat()
        .resideInAnyPackage("..api..", "..events..")
        .check(classes);
  }

  /**
   * Умение клиента шифровать (Р-176) спрашивают в двух местах, и мимо них во встречу не попасть:
   * токен медиасервера выдаёт {@code MediaService}, а ответ входа собирает {@code
   * RoomService.admission}. Создание встречи только дополняет готовый ответ заменой узла.
   *
   * <p>Тесты сюда не входят: им подделать ответ входа можно.
   */
  @Test
  void theCapabilityChecksCannotBeWalkedAround() {
    var core =
        new ClassFileImporter()
            .withImportOption(ImportOption.Predefined.DO_NOT_INCLUDE_TESTS)
            .importPackages("dev.mikki.stream");
    methods()
        .that()
        .areDeclaredIn(MediaGateway.class)
        .and()
        .haveName("token")
        .should(
            onlyBeUsedBy(
                "MediaService", unit -> unit.getOwner().isEquivalentTo(MediaService.class)))
        .because("умение клиента перед выдачей токена спрашивает MediaService.token")
        .check(core);

    var makers =
        Set.of(
            member(
                "admission",
                RoomState.class,
                RoomState.Member.class,
                UUID.class,
                String.class,
                Entrant.class),
            member(
                "create",
                Create.class,
                Entrant.class,
                String.class,
                boolean.class,
                BiConsumer.class));
    constructors()
        .that()
        .areDeclaredIn(Admission.class)
        .should(
            onlyBeUsedBy(
                "RoomService.admission и дополняющее его RoomService.create",
                unit ->
                    unit.getOwner().isEquivalentTo(Admission.class)
                        || makers.contains(unit.getFullName())))
        .because("умение клиента в ответе входа сверяет RoomService.admission")
        .check(core);
  }

  /** Полное имя метода {@code RoomService} — как его пишет ArchUnit. */
  private static String member(String name, Class<?>... parameters) {
    return RoomService.class.getName()
        + "."
        + name
        + Arrays.stream(parameters).map(Class::getName).collect(Collectors.joining(", ", "(", ")"));
  }

  /**
   * Не {@code onlyBeCalled()}: тот смотрит только на вызовы, а ссылка на метод ({@code
   * Admission::new}) — тоже дорога.
   */
  private static ArchCondition<JavaCodeUnit> onlyBeUsedBy(
      String whom, Predicate<JavaCodeUnit> allowed) {
    return new ArchCondition<>("использоваться только из: " + whom) {
      @Override
      public void check(JavaCodeUnit unit, ConditionEvents events) {
        for (var access : unit.getAccessesToSelf())
          if (!allowed.test(access.getOrigin()))
            events.add(SimpleConditionEvent.violated(access, access.getDescription()));
      }
    };
  }
}
