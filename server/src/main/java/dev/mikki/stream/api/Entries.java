package dev.mikki.stream.api;

import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.Identity;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.activity.Audit;
import dev.mikki.stream.activity.ClientKind;
import dev.mikki.stream.activity.InsightFacts;
import dev.mikki.stream.activity.MeetingStats;
import dev.mikki.stream.activity.Metrics;
import dev.mikki.stream.activity.Participants;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.room.Contracts;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.shared.Problem;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Locale;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.stereotype.Component;

/**
 * Вход во встречу глазами статистики и журнала (E10-B): двери ядра — создать, по ссылке, по коду,
 * вернуться, из избранного, личностью через службу Telegram, гостем по её пропуску — проходят
 * здесь, и каждый исход ложится одним способом.
 *
 * <p>УДАЧА — строка журнала ({@code room.created} или {@code participant.joined}) с отпечатком
 * адреса, хэшем профиля, именем на момент входа и кодом встречи; шаг счётчика уникальных устройств;
 * метр {@code cord_joins_total{result="ok"}}.
 *
 * <p>ОТКАЗ — метр с кодом отказа и строка журнала с исходом {@code denied}, но не чаще раза в
 * минуту на адрес и код: скрипт, получающий тысячу 429 в минуту, не должен писать тысячу строк.
 *
 * <p>ЖУРНАЛ УЧАСТНИКОВ (Р-134) — строка удачного входа с полным адресом, клиентом, узлом и
 * названием встречи ({@link Participants}): после фиксации входа, в буфер, — вход его не ждёт.
 *
 * <p>АНАЛИТИКА (R239) — факт {@code join} удачному входу и {@code join_fail} отказу двери ({@link
 * InsightFacts}, {@code contracts/insight.md} §2): в буфер, после того как дверь ответила, — вне
 * транзакции встречи. Отказ больше никого не делает «посетителем»: человека в аналитике создаёт
 * только его собственное действие, это решает служба. Фактов об отказах с одного адреса — не больше
 * {@link #FAILS} в минуту: поток отказов скрипту считается итогом минуты ({@code refusal}), а не
 * фактом на каждый.
 */
@Component
public class Entries {
  private static final Rate DENIALS = Rate.perMinute(1);

  /** Фактов {@code join_fail} с одного адреса в минуту — столько же, сколько входов ему можно. */
  static final Rate FAILS = Rate.perMinute(30);

  private final Audit audit;
  private final InsightFacts facts;
  private final Metrics metrics;
  private final MeetingStats stats;
  private final Secrets secrets;
  private final RateLimits limits;
  private final ClientAddress address;
  private final Participants participants;
  private final RoomService rooms;
  private final StreamProperties config;

  public Entries(
      Audit audit,
      InsightFacts facts,
      Metrics metrics,
      MeetingStats stats,
      Secrets secrets,
      RateLimits limits,
      ClientAddress address,
      Participants participants,
      RoomService rooms,
      StreamProperties config) {
    this.rooms = rooms;
    this.config = config;
    this.participants = participants;
    this.audit = audit;
    this.facts = facts;
    this.metrics = metrics;
    this.stats = stats;
    this.secrets = secrets;
    this.limits = limits;
    this.address = address;
  }

  /**
   * {@code door}: {@code create}, {@code link}, {@code code}, {@code rejoin}, {@code saved}, {@code
   * telegram} — вход личностью через службу Telegram (её создание встречи — {@code create}), {@code
   * guest} — гость беседы по пропуску службы (шаг 4б).
   */
  public Contracts.Admission admit(
      String door, HttpServletRequest http, Supplier<Contracts.Admission> enter) {
    return admit(door, http, Identity.profileHash(http.getHeader(Identity.PROFILE)), enter);
  }

  /** Дверь встречи, названной до входа ({@link #answer}): по ссылке, вернуться, из избранного. */
  public Contracts.Admission admit(
      String door, HttpServletRequest http, UUID room, Supplier<Contracts.Admission> enter) {
    return admit(door, http, Identity.profileHash(http.getHeader(Identity.PROFILE)), room, enter);
  }

  /**
   * То же, но профиль входящего называет сама дверь, а не {@code X-Cord-Profile}: у входа личностью
   * Telegram профиль — хэш личности (им же встреча помнит участника и создателя).
   */
  public Contracts.Admission admit(
      String door, HttpServletRequest http, String profile, Supplier<Contracts.Admission> enter) {
    return admit(door, http, profile, null, enter);
  }

  /** Дверь со своим профилем входящего и названной встречей; {@code room} — null у остальных. */
  public Contracts.Admission admit(
      String door,
      HttpServletRequest http,
      String profile,
      UUID room,
      Supplier<Contracts.Admission> enter) {
    var key = address.entrant(http);
    var ip = secrets.address(key);
    // Полный адрес — для журнала и журнала участников (Р-134); отпечаток `ip` — для блоков.
    var full = address.ip(http);
    var action = door.equals("create") ? "room.created" : "participant.joined";
    // Клиент Telegram — бот с актором или сама служба Telegram, назвавшая клиента заголовком.
    var kind =
        key != null && key.startsWith("actor:")
            ? ClientKind.of(http).telegram()
            : ClientKind.of(http);
    var client = kind.client().equals("telegram") ? "telegram" : null;
    Contracts.Admission admission;
    try {
      admission = enter.get();
    } catch (Problem cause) {
      var refused = answer(door, room, key, cause);
      metrics.joined(door, refused.code().toLowerCase(Locale.ROOT));
      if (facts.enabled() && (ip == null || !limits.exceeded("insight-join-fail:" + ip, FAILS)))
        facts
            .fact("join_fail")
            .profile(profile)
            .put("how", door)
            .put("code", refused.code())
            .publish();
      if (!limits.exceeded("audit-denied:" + ip + ":" + refused.code(), DENIALS))
        audit.record(
            Audit.Entry.of(action)
                .denied(refused.code())
                .actor("anonymous", null, null)
                .from(ip, profile)
                .ip(full)
                .detail("door", door)
                .detail("client", client));
      throw refused;
    }
    metrics.joined(door, "ok");
    stats.device(profile != null ? profile : ip);
    participants.joined(door, admission, full, profile, kind);
    var snapshot = admission.snapshot();
    if (facts.enabled())
      facts
          .fact("join")
          .put("room", admission.roomId())
          .profile(profile)
          .put("member", admission.participantId())
          .put("how", door)
          .put("node", snapshot.mediaNode())
          .put("client", kind.client())
          // Повтор того же входа (та же расписка — тот же участник) — тот же факт, а не второй.
          .once(admission.roomId() + ":" + admission.participantId())
          .publish();
    var name =
        snapshot.participants().stream()
            .filter(p -> p.id().equals(admission.participantId()))
            .map(Contracts.Participant::name)
            .findFirst()
            .orElse(null);
    audit.record(
        Audit.Entry.of(action)
            .room(admission.roomId(), snapshot.code())
            .target(admission.participantId())
            .actor(
                door.equals("create") ? "creator" : "participant", admission.participantId(), name)
            .from(ip, profile)
            .ip(full)
            .detail("door", door)
            .detail("client", client));
    return admission;
  }

  /**
   * Отказ, который получит человек, — и шаги пределов адреса, которые он ему не стоит.
   *
   * <p>СЕРВЕРЫ ЗАНЯТЫ (Р-167) — не вина человека: шаг предела входов адреса возвращается, иначе он
   * повторял бы вход по нашему же {@code Retry-After} и упёрся бы в «слишком часто». Предела новых
   * встреч отказ и не касался: там шаг — после удачи. У избранного предел свой, на все его запросы.
   *
   * <p>ИЗ ВАШЕЙ СЕТИ СЛИШКОМ ЧАСТО ВХОДЯТ (Р-189) — отказ одной встречи, и повторять его человеку
   * сказали мы сами: возвращаются все шаги, отказы которых считает автоблок. Повтор не должен ни
   * закрыть адрес, ни занять входы соседей в другие встречи. По той же причине предел адреса,
   * исчерпанный соседями, не отвечает за встречу, которая отсюда сейчас всё равно никого не
   * впустит: отвечает она сама, без пометки «по адресу».
   */
  private Problem answer(String door, UUID room, String key, Problem refused) {
    if (key == null) return refused;
    var abuse = config.abuse().perIp();
    boolean entryRate = refused.code().equals(RoomService.ENTRY_RATE);
    if (entryRate || refused.code().equals(RoomService.SERVERS_FULL))
      switch (door) {
        case "saved" -> {
          if (entryRate)
            limits.refund("favorite-ip:" + key, Rate.perMinute(FavoriteController.PER_ADDRESS));
        }
        case "code" -> {
          limits.refund("code-admission:" + key, abuse.codeJoins());
          // Каждый вход по коду приходит с новой задачей «не бот», а выдача задач — тоже предел.
          if (entryRate)
            limits.refund("proof-issue:" + key, Rate.perMinute(ApiController.PROOFS_PER_ADDRESS));
        }
        default -> limits.refund("admission:" + key, abuse.admissions());
      }
    return refused.addressScoped()
            && room != null
            && rooms.entriesSpent(room.toString(), Entrant.UNKNOWN.from(key))
        ? RoomService.entryRate()
        : refused;
  }
}
