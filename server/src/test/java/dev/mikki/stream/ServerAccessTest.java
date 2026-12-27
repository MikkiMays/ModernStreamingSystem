package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.*;

import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.access.ServerAccess;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.api.RequestGuard;
import dev.mikki.stream.api.SessionController;
import dev.mikki.stream.config.Rate;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.shared.Problem;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.*;

class ServerAccessTest {
  private static final String SESSION_SECRET = "a-test-session-secret-of-32-chars+";
  private static final String INTERNAL_SECRET = "a-test-internal-secret-of-32-chars";

  private static StreamProperties settings(String password) {
    var config = mock(StreamProperties.class);
    when(config.sessionSecret()).thenReturn(SESSION_SECRET);
    when(config.internalSecret()).thenReturn(INTERNAL_SECRET);
    when(config.accessPassword()).thenReturn(password);
    when(config.serverName()).thenReturn("Наш Cord");
    when(config.publicUrl()).thenReturn("https://meet.example.com");
    when(config.abuse()).thenReturn(abuse());
    return config;
  }

  /** Пределы антибота — те же, что в {@code application.yml} по умолчанию. */
  static StreamProperties.Abuse abuse() {
    var minute = Rate.perMinute(60);
    return new StreamProperties.Abuse(
        StreamProperties.Abuse.HumanCheck.PROOF_OF_WORK,
        250000,
        new StreamProperties.Abuse.PerIp(
            Rate.parse("10 per hour"),
            3,
            Rate.parse("30 per minute"),
            Rate.parse("10 per minute"),
            Rate.parse("20 per hour"),
            30,
            minute,
            Rate.parse("10 per hour"),
            minute,
            dev.mikki.stream.config.Allowance.parse("2GB per 1 day"),
            2,
            Rate.parse("60 per minute"),
            Rate.parse("12 per minute")),
        new StreamProperties.Abuse.PerProfile(Rate.parse("6 per hour"), 2),
        new StreamProperties.Abuse.PerMember(
            Rate.parse("20 per minute"), java.time.Duration.ofSeconds(30), 3),
        new StreamProperties.Abuse.Server(Rate.parse("300 per minute")),
        new StreamProperties.Abuse.Blocks(
            java.time.Duration.ofDays(1),
            Rate.parse("10 per 10 minutes"),
            java.time.Duration.ofMinutes(30)));
  }

  private static ServerAccess access(String password) {
    var config = settings(password);
    return new ServerAccess(new Secrets(config), config);
  }

  @Test
  void aServerWithoutAPasswordStaysOpenAndStillIssuesASession() {
    var access = access("  ");
    assertThat(access.required()).isFalse();
    var issued = access.connect(null);
    assertThat(access.valid(issued.token())).isTrue();
    assertThat(issued.expiresAt())
        .isGreaterThan(System.currentTimeMillis() / 1000 + ServerAccess.LIFETIME_SECONDS - 60);
  }

  @Test
  void theRightPasswordOpensAndTheWrongOneDoesNot() {
    var access = access("тайна");
    assertThat(access.required()).isTrue();
    assertThat(access.valid(access.connect("тайна").token())).isTrue();
    assertThatThrownBy(() -> access.connect("тайна "))
        .isInstanceOfSatisfying(
            Problem.class, problem -> assertThat(problem.status()).isEqualTo(401));
    assertThatThrownBy(() -> access.connect(null)).isInstanceOf(Problem.class);
  }

  @Test
  void aTokenCannotBeExtendedOrInvented() {
    var access = access("тайна");
    var secrets = new Secrets(settings("тайна"));
    long expired = System.currentTimeMillis() / 1000 - 5;
    long future = System.currentTimeMillis() / 1000 + 900;
    // Correctly signed but past its time.
    assertThat(access.valid(expired + "." + secrets.derive("server-session:" + expired))).isFalse();
    // Same signature moved onto a later expiry: the expiry is what is signed.
    assertThat(access.valid(future + "." + secrets.derive("server-session:" + expired))).isFalse();
    assertThat(access.valid(future + "." + secrets.derive("server-session:" + future))).isTrue();
    for (var nonsense : new String[] {"", ".", "abc", "abc.def", "12345", "12345."})
      assertThat(access.valid(nonsense)).isFalse();
    assertThat(access.valid(null)).isFalse();
  }

  /**
   * A shared office address opening Cord after lunch must not look like an attack, and a server
   * with nothing to guess must not count guesses at all.
   */
  @Test
  void onlyAServerWithAPasswordCountsHandshakes() {
    var limits = mock(RateLimits.class);
    var request = new MockHttpServletRequest("POST", "/api/v1/session");
    var open = settings("");
    new SessionController(
            new ServerAccess(new Secrets(open), open), limits, new ClientAddress(open), open)
        .connect(new SessionController.Connect(null), request);
    verifyNoInteractions(limits);

    var closed = settings("тайна");
    new SessionController(
            new ServerAccess(new Secrets(closed), closed),
            limits,
            new ClientAddress(closed),
            closed)
        .connect(new SessionController.Connect("тайна"), request);
    verify(limits).address(startsWith("session:"), eq(60));
  }

  /**
   * Промахи паролем — десять в час (A15): одиннадцатая попытка — отказ до конца окна, даже с верным
   * паролем. Верный пароль промахом не считается.
   */
  @Test
  void tenWrongPasswordsCloseTheDoorForTheHour() {
    var closed = settings("тайна");
    var session =
        new SessionController(
            new ServerAccess(new Secrets(closed), closed),
            RateLimits.inMemory(),
            new ClientAddress(closed),
            closed);
    var request = new MockHttpServletRequest("POST", "/api/v1/session");
    request.setRemoteAddr("203.0.113.15");
    for (int i = 0; i < 5; i++) session.connect(new SessionController.Connect("тайна"), request);
    for (int i = 0; i < 10; i++)
      assertThatThrownBy(() -> session.connect(new SessionController.Connect("угадал?"), request))
          .isInstanceOfSatisfying(
              Problem.class, p -> assertThat(p.code()).isEqualTo("SERVER_PASSWORD_INVALID"));
    assertThatThrownBy(() -> session.connect(new SessionController.Connect("тайна"), request))
        .isInstanceOfSatisfying(
            Problem.class,
            p -> {
              assertThat(p.status()).isEqualTo(429);
              assertThat(p.code()).isEqualTo("PASSWORD_MISSES");
            });
    var neighbour = new MockHttpServletRequest("POST", "/api/v1/session");
    neighbour.setRemoteAddr("203.0.113.16");
    assertThat(session.connect(new SessionController.Connect("тайна"), neighbour).token())
        .isNotBlank();
  }

  @Test
  void aSignatureFromAnotherServerIsNotAccepted() {
    var other = mock(StreamProperties.class);
    when(other.sessionSecret()).thenReturn("a-different-session-secret-32char");
    long future = System.currentTimeMillis() / 1000 + 900;
    var foreign = future + "." + new Secrets(other).derive("server-session:" + future);
    assertThat(access("тайна").valid(foreign)).isFalse();
  }

  private static MockHttpServletResponse through(String password, MockHttpServletRequest request)
      throws Exception {
    var config = settings(password);
    var guard = new RequestGuard(config, new ServerAccess(new Secrets(config), config));
    var response = new MockHttpServletResponse();
    var chain = new MockFilterChain();
    guard.doFilter(request, response, chain);
    request.setAttribute("reached", chain.getRequest() != null);
    return response;
  }

  private static MockHttpServletRequest get(String uri) {
    var request = new MockHttpServletRequest("GET", uri);
    request.setRequestURI(uri);
    return request;
  }

  @Test
  void theFleetKeyIsRefusedWhenTheRequestCameThroughTheGateway() throws Exception {
    // R207, Р-115: ключ пульта — только мимо шлюза (туннель, магистраль). Пришёл через шлюз —
    // значит снаружи.
    var outside = get("/api/v1/admin/activity");
    outside.addHeader("X-Cord-Admin", "fleet.ключ-пульта");
    outside.addHeader("X-Internal-Secret", INTERNAL_SECRET);
    assertThat(through("", outside).getStatus()).isEqualTo(401);
    assertThat(outside.getAttribute("reached")).isEqualTo(false);
    var tunnel = get("/api/v1/admin/activity");
    tunnel.addHeader("X-Cord-Admin", "fleet.ключ-пульта");
    assertThat(through("", tunnel).getStatus()).isEqualTo(200);
    assertThat(tunnel.getAttribute("reached")).isEqualTo(true);
    // Сессия владельца через шлюз — как раньше.
    var owner = get("/api/v1/admin/activity");
    owner.addHeader("X-Cord-Admin", "1794000000.подпись");
    owner.addHeader("X-Internal-Secret", INTERNAL_SECRET);
    assertThat(through("", owner).getStatus()).isEqualTo(200);
  }

  @Test
  void anOpenServerGuardsNothing() throws Exception {
    var request = get("/api/v1/favorites");
    assertThat(through("", request).getStatus()).isEqualTo(200);
    assertThat(request.getAttribute("reached")).isEqualTo(true);
  }

  @Test
  void theConnectScreenCanReachWhatItNeedsBeforeTheHandshake() throws Exception {
    for (var open :
        new String[] {
          "/api/v1/ping",
          "/api/v1/capabilities",
          "/api/v1/session",
          "/api/v1/events",
          "/api/v1/catalog"
        }) {
      var request = get(open);
      assertThat(through("тайна", request).getStatus()).as(open).isEqualTo(200);
      assertThat(request.getAttribute("reached")).as(open).isEqualTo(true);
    }
  }

  @Test
  void aGuardedRequestWithoutASessionIsRefusedInAWayTheClientCanRead() throws Exception {
    var request = get("/api/v1/favorites");
    var response = through("тайна", request);
    assertThat(response.getStatus()).isEqualTo(401);
    assertThat(response.getContentAsString()).contains("SERVER_PASSWORD_REQUIRED");
    assertThat(request.getAttribute("reached")).isEqualTo(false);
  }

  @Test
  void aSessionTokenOpensTheGuardedApi() throws Exception {
    var request = get("/api/v1/favorites");
    request.addHeader("X-Cord-Session", access("тайна").connect("тайна").token());
    assertThat(through("тайна", request).getStatus()).isEqualTo(200);
    assertThat(request.getAttribute("reached")).isEqualTo(true);
  }

  /**
   * The property that decides whether the gate is worth anything: the gateway stamps
   * X-Internal-Secret on every browser request it forwards, so that header alone must never mean
   * "trusted caller". Only a caller that sets the secret itself — which no browser can — is one of
   * our services.
   */
  @Test
  void theGatewayStampOnABrowserRequestIsNotAPass() throws Exception {
    var browser = get("/api/v1/favorites");
    browser.addHeader("X-Internal-Secret", INTERNAL_SECRET);
    assertThat(through("тайна", browser).getStatus()).isEqualTo(401);

    var guessing = get("/api/v1/favorites");
    guessing.addHeader("X-Internal-Secret", INTERNAL_SECRET);
    guessing.addHeader("X-Service-Secret", "not-the-secret");
    assertThat(through("тайна", guessing).getStatus()).isEqualTo(401);

    // Сам секрет в заголовке службы больше не пропуск (A14): служба шлёт ключ службы.
    var raw = get("/api/v1/favorites");
    raw.addHeader("X-Service-Secret", INTERNAL_SECRET);
    assertThat(through("тайна", raw).getStatus()).isEqualTo(401);

    var service = get("/api/v1/favorites");
    service.addHeader("X-Service-Secret", InternalKeys.service(INTERNAL_SECRET));
    assertThat(through("тайна", service).getStatus()).isEqualTo(200);
    assertThat(service.getAttribute("reached")).isEqualTo(true);
  }

  /**
   * Внутренние пути открывают двое: шлюз своим заголовком (сам секрет — Caddy ключей не выводит) и
   * служба ключом службы. Сам секрет в заголовке службы — нет (A14).
   */
  @Test
  void internalPathsAcceptTheGatewayAndTheServiceKeyOnly() throws Exception {
    var gateway = get("/internal/services/x");
    gateway.addHeader("X-Internal-Secret", INTERNAL_SECRET);
    assertThat(through("", gateway).getStatus()).isEqualTo(200);

    var service = get("/internal/services/x");
    service.addHeader("X-Service-Secret", InternalKeys.service(INTERNAL_SECRET));
    assertThat(through("", service).getStatus()).isEqualTo(200);

    var raw = get("/internal/services/x");
    raw.addHeader("X-Service-Secret", INTERNAL_SECRET);
    assertThat(through("", raw).getStatus()).isEqualTo(403);

    var stranger = get("/internal/services/x");
    stranger.addHeader("X-Internal-Secret", InternalKeys.service(INTERNAL_SECRET));
    assertThat(through("", stranger).getStatus()).isEqualTo(403);
  }

  /**
   * Двери личности ({@code /internal/telegram/*}, SEC-005) — только ключу службы: секрет шлюза их
   * не открывает ни один, ни в записи пути, которую Spring ведёт в ту же ручку (%-код буквы,
   * параметр сегмента {@code ;}).
   */
  @Test
  void identityDoorsAcceptTheServiceKeyOnly() throws Exception {
    for (var path :
        new String[] {
          "/internal/telegram/rooms",
          "/internal/%74elegram/rooms",
          "/internal/telegram;v=1/rooms",
          "/%69nternal/telegram/rooms"
        }) {
      var gateway = get(path);
      gateway.addHeader("X-Internal-Secret", INTERNAL_SECRET);
      assertThat(through("", gateway).getStatus()).as(path).isEqualTo(403);
      assertThat(gateway.getAttribute("reached")).as(path).isEqualTo(false);

      var both = get(path);
      both.addHeader("X-Internal-Secret", INTERNAL_SECRET);
      both.addHeader("X-Service-Secret", InternalKeys.service(INTERNAL_SECRET));
      assertThat(through("", both).getStatus()).as(path).isEqualTo(200);

      var service = get(path);
      service.addHeader("X-Service-Secret", InternalKeys.service(INTERNAL_SECRET));
      assertThat(through("", service).getStatus()).as(path).isEqualTo(200);

      var raw = get(path);
      raw.addHeader("X-Service-Secret", INTERNAL_SECRET);
      assertThat(through("", raw).getStatus()).as(path).isEqualTo(403);
    }
  }

  /**
   * Внутренний путь узнаётся так, как его сопоставит Spring: {@code /%69nternal/services/x} ведёт в
   * ту же ручку, что {@code /internal/services/x}, и без секрета шлюза или ключа службы закрыт так
   * же.
   */
  @Test
  void anInternalPathIsInternalInAnySpelling() throws Exception {
    for (var path : new String[] {"/%69nternal/services/x", "/internal;v=1/services/x"}) {
      var bare = get(path);
      assertThat(through("", bare).getStatus()).as(path).isEqualTo(403);
      assertThat(bare.getAttribute("reached")).as(path).isEqualTo(false);

      var gateway = get(path);
      gateway.addHeader("X-Internal-Secret", INTERNAL_SECRET);
      assertThat(through("", gateway).getStatus()).as(path).isEqualTo(200);
    }
  }

  private static MockHttpServletRequest put(String uri, byte[] body) {
    var request = new MockHttpServletRequest("PUT", uri);
    request.setRequestURI(uri);
    request.setContent(body);
    return request;
  }

  /**
   * Пароль сервера — по пути, который маршрутизирует Spring (задача 3a). Шлюз сопоставляет {@code
   * @api} по раскодированному пути, а ядру отдаёт сырой: {@code /%61pi/v1/rooms/x} — та же ручка,
   * что {@code /api/v1/rooms/x}, и без сессии получает тот же {@code 401}. Открытые ручки и страница
   * владельца в любой записи — как в прямой.
   */
  @Test
  void encodedApiPathNeedsServerPassword() throws Exception {
    for (var path :
        new String[] {
          "/%61pi/v1/rooms/x", "/api/%761/rooms/x", "/api/v1/%72ooms/x", "/api/v1/rooms;x=1/x"
        }) {
      var request = get(path);
      var response = through("тайна", request);
      assertThat(response.getStatus()).as(path).isEqualTo(401);
      assertThat(response.getContentAsString()).as(path).contains("SERVER_PASSWORD_REQUIRED");
      assertThat(request.getAttribute("reached")).as(path).isEqualTo(false);
    }
    for (var path :
        new String[] {
          "/api/v1/%70ing", "/%61pi/v1/capabilities", "/api/v1/ping;x=1", "/api/v1/%61dmin/activity"
        }) {
      var request = get(path);
      assertThat(through("тайна", request).getStatus()).as(path).isEqualTo(200);
      assertThat(request.getAttribute("reached")).as(path).isEqualTo(true);
    }
  }

  /**
   * Предел тела картинки доски — тоже по маршруту Spring: файл доски в любой записи пути получает
   * свой предел ({@code stream.board.max-file-bytes}), а не общие 16 КиБ; сверх своего — {@code
   * 413}. Не файл доски — общий предел.
   */
  @Test
  void boardFileLimitByRoutedPath() throws Exception {
    var room = java.util.UUID.randomUUID();
    var picture = new byte[20_000];
    for (var path :
        new String[] {
          "/api/v1/rooms/" + room + "/board/files/pic",
          "/api/v1/rooms/" + room + "/%62oard/files/pic",
          "/%61pi/v1/rooms/" + room + "/board/files/pic;v=1"
        }) {
      var request = put(path, picture);
      assertThat(through("", request).getStatus()).as(path).isEqualTo(200);
      assertThat(request.getAttribute("reached")).as(path).isEqualTo(true);
    }
    var tooBig =
        put(
            "/api/v1/rooms/" + room + "/%62oard/files/pic",
            new byte[dev.mikki.stream.board.BoardProperties.defaults().maxFileBytes() + 1]);
    assertThat(through("", tooBig).getStatus()).isEqualTo(413);
    assertThat(through("", put("/api/v1/rooms/" + room + "/files/pic", picture)).getStatus())
        .isEqualTo(413);
  }
}
