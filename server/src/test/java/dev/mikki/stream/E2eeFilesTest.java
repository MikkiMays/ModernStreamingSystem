package dev.mikki.stream;

import static dev.mikki.stream.E2eeMeetings.ABLE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.access.ClientCaps;
import dev.mikki.stream.access.Entrant;
import dev.mikki.stream.access.InternalKeys;
import dev.mikki.stream.attachment.AttachmentService;
import dev.mikki.stream.attachment.TusGateway;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.config.StreamProperties.Chat.Executables;
import dev.mikki.stream.config.StreamProperties.E2eeChat;
import dev.mikki.stream.config.StreamProperties.E2eeFiles;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.Contracts.*;
import dev.mikki.stream.room.RoomService;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

/**
 * Файлы в чате шифрованной встречи (Р-208): ядро держит шифртекст и знает о нём только, кто, когда
 * и сколько байт. Имени оно не берёт, не хранит и остальным о файле не говорит — говорит сообщение.
 * Файлы открытой встречи — как были.
 *
 * <p>Путь файла здесь настоящий, по HTTP: место, крючок tusd на начало, разрешение куска, крючок на
 * конец, отдача; сам tusd заменяет запись на диск.
 */
@SpringBootTest(
    properties = {
      "spring.datasource.url=jdbc:h2:mem:e2eefiles;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads",
      "stream.abuse.human-check=off",
      "stream.e2ee=optin",
      "stream.e2ee-chat=on",
      "stream.e2ee-files=on"
    })
@ActiveProfiles("local")
class E2eeFilesTest {
  static final long LIMIT = 104_857_600;
  static final long HOUR = 3_600_000;
  static final byte[] BYTES = {(byte) 0xff, 0, 7, (byte) 0x9c};
  static final AtomicInteger people = new AtomicInteger();

  @Autowired RoomService rooms;
  @Autowired AttachmentService files;
  @Autowired JdbcClient jdbc;
  @Autowired WebApplicationContext web;
  @MockitoSpyBean StreamProperties config;
  @MockitoBean MediaGateway gateway;
  @MockitoBean TusGateway tus;
  @MockitoBean Clock clock;
  final AtomicLong now = new AtomicLong(System.currentTimeMillis());

  /** Свой адрес у каждого теста: пределы адреса соседей не касаются. */
  final String ip = "198.51.100." + (people.incrementAndGet() % 250);

  MockMvc mvc;

  @BeforeEach
  void setUp() {
    jdbc.sql("DELETE FROM command_receipts").update();
    jdbc.sql("DELETE FROM rooms").update();
    when(clock.millis()).thenAnswer(_ -> now.get());
    when(tus.terminate(any())).thenReturn(true);
    mvc = MockMvcBuilders.webAppContextSetup(web).build();
  }

  // Встреча и запросы

  /** Встреча режима: 0 — открытая, 1 — шифрованная без чата, 2 — с ним. */
  Admission meeting(int mode) {
    var host =
        rooms.create(
            new Create(
                UUID.randomUUID(), "Планёрка", "Анна", false, null, null, null, null, mode > 0),
            mode == 1 ? Entrant.UNKNOWN.able(Set.of(ClientCaps.E2EE1)) : ABLE);
    assertThat(rooms.read(host.roomId()).mode()).isEqualTo(mode);
    return host;
  }

  void filesSetting(E2eeFiles value) {
    doReturn(value).when(config).e2eeFiles();
  }

  ResultActions call(MockHttpServletRequestBuilder request, Admission who) throws Exception {
    return mvc.perform(
        request
            .header("Authorization", "Bearer " + who.credential())
            .with(
                r -> {
                  r.setRemoteAddr(ip);
                  return r;
                }));
  }

  ResultActions reserve(Admission who, UUID command, String name, long size) throws Exception {
    var body = new LinkedHashMap<String, Object>();
    body.put("commandId", command);
    if (name != null) body.put("name", name);
    body.put("size", size);
    return call(
        post("/api/v1/rooms/{id}/attachments", who.roomId())
            .contentType(MediaType.APPLICATION_JSON)
            .content(Json.write(body)),
        who);
  }

  ResultActions reserve(Admission who, String name, long size) throws Exception {
    return reserve(who, UUID.randomUUID(), name, size);
  }

  static JsonNode body(ResultActions answer) throws Exception {
    return Json.tree(answer.andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8));
  }

  /** Место под шифртекст; номер файла. */
  String place(Admission who) throws Exception {
    return body(reserve(who, null, BYTES.length).andExpect(status().isOk())).path("id").asText();
  }

  JsonNode hook(String type, Admission who, String file, Map<String, String> meta)
      throws Exception {
    return body(
        mvc.perform(
            post("/internal/tus")
                .header("X-Service-Secret", InternalKeys.service(config.internalSecret()))
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    Json.write(
                        Map.of(
                            "Type",
                            type,
                            "Event",
                            Map.of(
                                "Upload",
                                Map.of("ID", file, "Size", BYTES.length, "MetaData", meta),
                                "HTTPRequest",
                                Map.of(
                                    "Header",
                                    Map.of(
                                        "Authorization",
                                        List.of("Bearer " + who.credential())))))))));
  }

  JsonNode begin(Admission who, String file) throws Exception {
    return hook("pre-create", who, file, Map.of("attachmentId", file));
  }

  ResultActions chunk(Admission who, String file) throws Exception {
    return call(
        get("/internal/upload-auth")
            .header("X-Original-Uri", "/uploads/" + file)
            .header("X-Original-Method", "PATCH")
            .header("X-Service-Secret", InternalKeys.service(config.internalSecret())),
        who);
  }

  JsonNode finish(Admission who, String file) throws Exception {
    var path = files.path(file);
    Files.createDirectories(path.getParent());
    Files.write(path, BYTES);
    return hook("post-finish", who, file, Map.of("attachmentId", file));
  }

  String uploaded(Admission who) throws Exception {
    var file = place(who);
    assertThat(begin(who, file).path("ChangeFileInfo").path("ID").asText()).isEqualTo(file);
    chunk(who, file).andExpect(status().isOk());
    assertThat(finish(who, file).isEmpty()).isTrue();
    return file;
  }

  ResultActions download(Admission who, String file) throws Exception {
    return call(get("/api/v1/attachments/{id}/content", file), who);
  }

  ResultActions cancel(Admission who, String file) throws Exception {
    return call(delete("/api/v1/attachments/{id}", file), who);
  }

  ResultActions list(Admission who) throws Exception {
    return call(get("/api/v1/rooms/{id}/attachments", who.roomId()), who);
  }

  void command(Admission by, String type, String target) {
    rooms.command(
        by.roomId(), by.credential(), new Command(UUID.randomUUID(), type, null, target, 0));
  }

  long count(String table) {
    return jdbc.sql("SELECT COUNT(*) FROM " + table).query(Long.class).single();
  }

  /** Расписки о файлах: у самой встречи есть и своя, о создании. */
  long receipts() {
    return jdbc.sql("SELECT COUNT(*) FROM command_receipts WHERE scope LIKE 'file:%'")
        .query(Long.class)
        .single();
  }

  /** Запись встречи и её журнал: что увидел бы всякий, кто во встрече. */
  List<Map<String, Object>> meetingTrace(Admission who) {
    var trace = new ArrayList<Map<String, Object>>();
    for (var sql :
        List.of(
            "SELECT state, updated_at FROM rooms WHERE id=?",
            "SELECT sequence, body FROM room_events WHERE room_id=? ORDER BY sequence"))
      trace.addAll(jdbc.sql(sql).param(who.roomId()).query().listOfRows());
    return trace;
  }

  static void refused(ResultActions answer, int status, String code) throws Exception {
    answer.andExpect(status().is(status)).andExpect(jsonPath("$.code").value(code));
  }

  // Место под файл

  /** Режим встречи × настройка × названо ли имя. {@code OK} — место дано, иначе код отказа. */
  @ParameterizedTest
  @CsvSource({
    "0, OFF, true,  200, OK",
    "0, ON,  true,  200, OK",
    "0, OFF, false, 400, INVALID_REQUEST",
    "0, ON,  false, 400, INVALID_REQUEST",
    "1, OFF, true,  409, E2EE_CONTENT",
    "1, ON,  true,  409, E2EE_CONTENT",
    "1, OFF, false, 409, E2EE_CONTENT",
    "1, ON,  false, 409, E2EE_CONTENT",
    "2, OFF, true,  409, E2EE_CONTENT",
    "2, OFF, false, 409, E2EE_CONTENT",
    "2, ON,  true,  400, INVALID_REQUEST",
    "2, ON,  false, 200, OK",
  })
  void whoGetsAPlace(int mode, E2eeFiles setting, boolean named, int status, String code)
      throws Exception {
    var host = meeting(mode);
    filesSetting(setting);
    var before = meetingTrace(host);
    var answer = reserve(host, named ? "договор.pdf" : null, 4).andExpect(status().is(status));
    if (code.equals("OK")) {
      assertThat(body(answer).path("name").asText()).isEqualTo(named ? "договор.pdf" : "");
      assertThat(count("attachments")).isEqualTo(1);
    } else {
      refused(answer, status, code);
      // Отказ не оставляет ни строки, ни расписки — и имени, разумеется, тоже.
      assertThat(count("attachments")).isZero();
      assertThat(receipts()).isZero();
    }
    assertThat(meetingTrace(host)).isEqualTo(before);
  }

  /** Настройка чата выключена — файлам говорить о себе нечем, и новых мест нет. */
  @Test
  void filesNeedTheChatSetting() throws Exception {
    var host = meeting(2);
    doReturn(E2eeChat.OFF).when(config).e2eeChat();
    refused(reserve(host, null, 4), 409, "E2EE_CONTENT");
  }

  /** Имя — любое, и пустое, и длиннее предела: в шифрованной встрече его быть не может. */
  @ParameterizedTest
  @ValueSource(strings = {"", " ", "договор.pdf", "файл", "\u202E"})
  void anEncryptedMeetingTakesNoName(String name) throws Exception {
    var host = meeting(2);
    var answer = reserve(host, name, 4);
    refused(answer, 400, "INVALID_REQUEST");
    if (!name.isBlank())
      assertThat(answer.andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
          .doesNotContain(name);
    refused(reserve(host, "ж".repeat(256), 4), 400, "INVALID_REQUEST");
    assertThat(count("attachments")).isZero();
    assertThat(receipts()).isZero();
  }

  /** Кто бы ни напечатал просьбу целиком, имени в ней не видно. */
  @Test
  void aPrintedRequestHidesTheName() {
    assertThat(new AttachmentService.Reserve(UUID.randomUUID(), "договор.pdf", 4).toString())
        .contains("size=4")
        .doesNotContain("договор");
  }

  /** Имя в открытой встрече — как прежде: пустое — отказ, из одних невидимых знаков — «файл». */
  @Test
  void anOpenMeetingStillNeedsAName() throws Exception {
    var host = meeting(0);
    for (var name : List.of("", " ", "ж".repeat(256)))
      refused(reserve(host, name, 4), 400, "INVALID_REQUEST");
    assertThat(body(reserve(host, "\u202E", 4).andExpect(status().isOk())).path("name").asText())
        .isEqualTo("файл");
  }

  /** Ответы открытой встречи — знак в знак прежние: и место, и список. */
  @Test
  void theAnswersOfAnOpenMeetingAreTheSameToTheByte() throws Exception {
    var host = meeting(0);
    var answer = reserve(host, "архив.zip", 4).andExpect(status().isOk()).andReturn();
    var id = jdbc.sql("SELECT id FROM attachments").query(String.class).single();
    var expected =
        """
        {"id":"%s","roomId":"%s","ownerId":"%s","name":"архив.zip","size":4,"createdAt":%d,\
        "uploadId":null,"completedAt":null,"sha256":null,"expiresAt":%d,"cancelledAt":null,\
        "executable":true}"""
            .formatted(
                id,
                host.roomId(),
                host.participantId(),
                now.get(),
                now.get() + config.uploadTimeoutSeconds() * 1000L);
    assertThat(answer.getResponse().getContentAsString(StandardCharsets.UTF_8)).isEqualTo(expected);
    assertThat(list(host).andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8))
        .isEqualTo("[" + expected + "]");
  }

  /** Предел файла — по шифртексту: ровно он — можно, байтом больше — нет. */
  @Test
  void theLimitOfAFileIsCountedInCiphertext() throws Exception {
    refused(reserve(meeting(2), null, LIMIT + 1), 413, "FILE_TOO_LARGE");
    refused(reserve(meeting(2), null, 0), 400, "INVALID_REQUEST");
    reserve(meeting(2), null, LIMIT).andExpect(status().isOk());
  }

  /** Место встречи и место сервера — тоже по шифртексту, до байта. */
  @Test
  void theQuotasOfTheMeetingAndOfTheServerAreCountedInCiphertext() throws Exception {
    var host = meeting(2);
    uploaded(host);
    doReturn(10L).when(config).roomMaxBytes();
    refused(reserve(host, null, 7), 413, "QUOTA_EXCEEDED");
    var rest = body(reserve(host, null, 6).andExpect(status().isOk())).path("id").asText();
    cancel(host, rest).andExpect(status().isOk());
    files.sweep();

    // Место сервера — мимо двери: у неё раньше сказала бы своё квота адреса.
    doReturn(1000L).when(config).roomMaxBytes();
    doReturn(10L).when(config).totalMaxBytes();
    assertThatThrownBy(() -> placeOf(host, 7))
        .isInstanceOfSatisfying(
            Problem.class, full -> assertThat(full.code()).isEqualTo("QUOTA_EXCEEDED"));
    assertThat(placeOf(host, 6).size()).isEqualTo(6);
  }

  private AttachmentService.Attachment placeOf(Admission who, long size) {
    return files.reserve(
        who.roomId(),
        who.credential(),
        new AttachmentService.Reserve(UUID.randomUUID(), null, size));
  }

  /** Вторая загрузка, пока идёт первая, и квота адреса — как у открытой встречи. */
  @Test
  void theOtherLimitsStay() throws Exception {
    var host = meeting(2);
    place(host);
    refused(reserve(host, null, 4), 409, "UPLOAD_BUSY");
    doReturn(40L).when(config).totalMaxBytes(); // пятая часть — восемь байт на адрес
    refused(reserve(meeting(2), null, 5), 413, "UPLOAD_QUOTA_IP");
  }

  /** Повтор запроса, чей ответ потерялся, — то же место; с другим размером — чужая команда. */
  @Test
  void aRepeatedRequestGetsTheSamePlace() throws Exception {
    var host = meeting(2);
    var command = UUID.randomUUID();
    var first = body(reserve(host, command, null, 4).andExpect(status().isOk()));
    assertThat(body(reserve(host, command, null, 4).andExpect(status().isOk()))).isEqualTo(first);
    refused(reserve(host, command, null, 5), 409, "COMMAND_REUSED");
    assertThat(count("attachments")).isEqualTo(1);
  }

  // Путь файла

  /** От места до чужого экрана: байты целы, а имени и вида нет нигде. */
  @Test
  void ciphertextGoesThroughWithoutAName() throws Exception {
    var host = meeting(2);
    var guest = E2eeMeetings.join(rooms, host, "Борис");
    var file = place(host);
    // Имя в данных tus прислала бы только чужая страница; дальше ответа ядра оно не идёт.
    var begun =
        hook("pre-create", host, file, Map.of("attachmentId", file, "filename", "договор.pdf"));
    assertThat(begun)
        .isEqualTo(
            Json.tree(
                "{\"ChangeFileInfo\":{\"ID\":\"%s\",\"MetaData\":{\"attachmentId\":\"%s\"}}}"
                    .formatted(file, file)));
    chunk(host, file).andExpect(status().isOk());
    refused(download(guest, file), 410, "FILE_EXPIRED");
    finish(host, file);

    var seen = body(list(guest).andExpect(status().isOk())).path(0);
    assertThat(seen.path("id").asText()).isEqualTo(file);
    assertThat(seen.path("name").asText("нет")).isEmpty();
    assertThat(seen.path("executable").asBoolean(true)).isFalse();
    var answer =
        download(guest, file)
            .andExpect(status().isOk())
            .andExpect(header().string("Content-Disposition", "attachment"))
            .andExpect(header().string("Content-Type", "application/octet-stream"))
            .andExpect(header().longValue("Content-Length", BYTES.length))
            .andExpect(header().string("X-Content-Type-Options", "nosniff"))
            .andExpect(header().string("Cache-Control", "no-store"))
            .andReturn();
    assertThat(answer.getResponse().getContentAsByteArray()).isEqualTo(BYTES);
    assertThat(jdbc.sql("SELECT name FROM attachments").query(String.class).single()).isEmpty();
  }

  /** У открытой встречи имя — в заголовке, как было. */
  @Test
  void anOpenFileIsServedUnderItsName() throws Exception {
    var host = meeting(0);
    var file = body(reserve(host, "отчёт.txt", BYTES.length)).path("id").asText();
    begin(host, file);
    finish(host, file);
    download(host, file)
        .andExpect(status().isOk())
        .andExpect(
            header()
                .string(
                    "Content-Disposition",
                    org.springframework.http.ContentDisposition.attachment()
                        .filename("отчёт.txt", StandardCharsets.UTF_8)
                        .build()
                        .toString()));
  }

  /**
   * Готовый и отменённый файл шифрованной встречи ленты не трогают: о файле говорит сообщение, а
   * событие заставило бы каждую страницу перечитать снимок. Запись встречи — та же до байта.
   */
  @Test
  void aFileOfAnEncryptedMeetingIsNotAnnounced() throws Exception {
    var host = meeting(2);
    now.addAndGet(1000);
    var before = meetingTrace(host);
    var file = uploaded(host);
    assertThat(meetingTrace(host)).isEqualTo(before);
    cancel(host, file).andExpect(status().isOk());
    assertThat(meetingTrace(host)).isEqualTo(before);
    refused(download(host, file), 410, "FILE_EXPIRED");
    assertThat(body(list(host)).isEmpty()).isTrue();
  }

  @Test
  void aFileOfAnOpenMeetingIsAnnouncedAsBefore() throws Exception {
    var host = meeting(0);
    var sequence = rooms.read(host.roomId()).sequence;
    var file = body(reserve(host, "отчёт.txt", BYTES.length)).path("id").asText();
    begin(host, file);
    finish(host, file);
    cancel(host, file).andExpect(status().isOk());
    assertThat(
            jdbc.sql(
                    "SELECT body FROM room_events WHERE room_id=? AND sequence>? ORDER BY sequence")
                .params(host.roomId(), sequence)
                .query(String.class)
                .list())
        .hasSize(2)
        .allSatisfy(
            event -> assertThat(Json.tree(event).path("type").asText()).isEqualTo("files.changed"));
    assertThat(rooms.read(host.roomId()).sequence).isEqualTo(sequence + 2);
  }

  /** Крючок tusd приходит повторно, а размер обещан заранее — правила прежние. */
  @Test
  void theUploadKeepsItsPromises() throws Exception {
    var host = meeting(2);
    var file = place(host);
    chunk(host, file).andExpect(status().isForbidden()); // не начата
    begin(host, file);
    assertThat(begin(host, file).path("RejectUpload").asBoolean()).isTrue();
    Files.createDirectories(files.path(file).getParent());
    Files.write(files.path(file), new byte[] {1, 2, 3});
    assertThat(hook("post-finish", host, file, Map.of()).path("code").asText())
        .isEqualTo("FORBIDDEN");
    assertThat(files.get(file).completedAt()).isNull();
    finish(host, file);
    var done = files.get(file);
    assertThat(done.completedAt()).isNotNull();
    now.addAndGet(1000);
    finish(host, file);
    assertThat(files.get(file)).isEqualTo(done);
    chunk(host, file).andExpect(status().isForbidden()); // готовый не дописывают
  }

  // Кто

  enum Who {
    WAITING,
    LEFT,
    REMOVED
  }

  /** Гость шифрованной встречи, который не внутри: ждёт допуска, вышел или исключён. */
  Admission outsider(Admission host, Who who) {
    var guest = E2eeMeetings.join(rooms, host, "Борис");
    if (who != Who.WAITING) command(host, "participant.approve", guest.participantId());
    switch (who) {
      case WAITING -> {}
      case LEFT -> command(guest, "leave", null);
      case REMOVED -> command(host, "participant.remove", guest.participantId());
    }
    return guest;
  }

  @ParameterizedTest
  @EnumSource(Who.class)
  void onlyThoseInsideSendAndRead(Who who) throws Exception {
    var host = E2eeMeetings.create(rooms, true);
    var file = uploaded(host);
    var guest = outsider(host, who);
    reserve(guest, null, 4).andExpect(status().is4xxClientError());
    assertThat(count("attachments")).isEqualTo(1);
    download(guest, file).andExpect(status().isForbidden());
    if (who == Who.REMOVED) list(guest).andExpect(status().isForbidden());
    else assertThat(body(list(guest).andExpect(status().isOk())).isEmpty()).isTrue();
  }

  /** Вышел, не догрузив: продолжить нельзя, а готовое остаётся тем, кто внутри. */
  @Test
  void whoLeftDoesNotFinishTheUpload() throws Exception {
    var host = meeting(2);
    var guest = E2eeMeetings.join(rooms, host, "Борис");
    var ready = uploaded(guest);
    var begun = place(guest);
    begin(guest, begun);
    command(guest, "leave", null);
    chunk(guest, begun).andExpect(status().is4xxClientError());
    download(host, ready).andExpect(status().isOk());
  }

  /** Вошедший по коду внутри, и шифртекст ему отдают: без ключа из сообщения он нечитаем. */
  @Test
  void aNewcomerByCodeMayFetchCiphertext() throws Exception {
    var host = meeting(2);
    var file = uploaded(host);
    var code = rooms.read(host.roomId()).code;
    var guest = rooms.joinCode(new JoinCode(UUID.randomUUID(), code, "Вера"), ABLE);
    download(guest, file).andExpect(status().isOk());
  }

  /** Номер чужого файла ничего не открывает: ни соседу по встрече, ни человеку из другой. */
  @Test
  void aFileBelongsToItsOwnerAndToItsMeeting() throws Exception {
    var host = meeting(2);
    var neighbour = E2eeMeetings.join(rooms, host, "Борис");
    var stranger = meeting(2);
    var file = place(host);
    for (var other : List.of(neighbour, stranger)) {
      var answer = begin(other, file);
      assertThat(answer.path("RejectUpload").asBoolean()).isTrue();
      assertThat(answer.path("HTTPResponse").path("StatusCode").asInt()).isEqualTo(403);
    }
    begin(host, file);
    for (var other : List.of(neighbour, stranger)) {
      chunk(other, file).andExpect(status().isForbidden());
      cancel(other, file).andExpect(status().isForbidden());
    }
    finish(host, file);
    download(neighbour, file).andExpect(status().isOk());
    download(stranger, file).andExpect(status().isForbidden());
    assertThat(body(list(stranger)).isEmpty()).isTrue();
  }

  // Настройку выключили посреди встречи

  @ParameterizedTest
  @ValueSource(strings = {"files", "chat"})
  void whatWasBegunIsFinishedAfterTheSettingIsOff(String setting) throws Exception {
    var host = meeting(2);
    var guest = E2eeMeetings.join(rooms, host, "Борис");
    var ready = uploaded(host);
    var begun = place(guest);
    begin(guest, begun);
    var command = UUID.randomUUID();
    var reserved = body(reserve(host, command, null, BYTES.length).andExpect(status().isOk()));
    var place = reserved.path("id").asText();

    if (setting.equals("files")) filesSetting(E2eeFiles.OFF);
    else doReturn(E2eeChat.OFF).when(config).e2eeChat();

    download(guest, ready).andExpect(status().isOk());
    chunk(guest, begun).andExpect(status().isOk());
    assertThat(finish(guest, begun).isEmpty()).isTrue();
    download(host, begun).andExpect(status().isOk());
    // Место дано до выключения: и ответ на повтор, и сама загрузка — прежние.
    assertThat(body(reserve(host, command, null, BYTES.length).andExpect(status().isOk())))
        .isEqualTo(reserved);
    assertThat(begin(host, place).path("ChangeFileInfo").path("ID").asText()).isEqualTo(place);
    assertThat(finish(host, place).isEmpty()).isTrue();
    download(guest, place).andExpect(status().isOk());
    refused(reserve(guest, null, 4), 409, "E2EE_CONTENT");
    cancel(host, place).andExpect(status().isOk());
  }

  // Сроки

  /** Сутки от загрузки — и файла нет ни в базе, ни на диске. */
  @Test
  void ciphertextLivesADayAtMost() throws Exception {
    var host = meeting(2);
    var file = uploaded(host);
    now.addAndGet(24 * HOUR - 1000);
    files.sweep();
    assertThat(Files.exists(files.path(file))).isTrue();
    now.addAndGet(1000);
    files.sweep();
    assertThat(Files.exists(files.path(file))).isFalse();
    assertThat(count("attachments")).isZero();
  }

  /** Встреча кончилась: новых мест нет, а готовое те, кто был до конца, берут ещё час. */
  @Test
  void ciphertextOutlivesTheMeetingByAnHour() throws Exception {
    var host = meeting(2);
    var file = uploaded(host);
    var begun = place(host);
    begin(host, begun);
    command(host, "close", null);
    reserve(host, null, 4).andExpect(status().is4xxClientError());
    chunk(host, begun).andExpect(status().is4xxClientError());
    now.addAndGet(HOUR - 1000);
    download(host, file).andExpect(status().isOk());
    now.addAndGet(1000);
    refused(download(host, file), 410, "HISTORY_EXPIRED"); // вместе с историей, как в открытой
    files.sweep();
    assertThat(count("attachments")).isZero();
  }

  // Журнал действий и возможности

  /** Крупная загрузка — в журнале действий: сколько байт, но не что это. */
  @Test
  void theAuditKnowsTheSizeAndNothingElse() throws Exception {
    jdbc.sql("DELETE FROM audit_events").update();
    reserve(meeting(2), null, 10L * 1024 * 1024).andExpect(status().isOk());
    var entry =
        jdbc.sql("SELECT details FROM audit_events WHERE action='attachment.reserved'")
            .query(String.class)
            .single();
    assertThat(Json.tree(entry)).isEqualTo(Json.tree("{\"bytes\":10485760}"));
  }

  /** Файлы есть, только если включён и чат; что делать с опасным, решает страница. */
  @ParameterizedTest
  @CsvSource({
    "ON,  ON,  WARN,  true,  warn",
    "ON,  OFF, BLOCK, false, block",
    "OFF, ON,  ALLOW, false, allow",
    "OFF, OFF, WARN,  false, warn",
  })
  void capabilitiesSayWhatIsPossible(
      E2eeChat chat, E2eeFiles setting, Executables executables, boolean files, String word)
      throws Exception {
    doReturn(chat).when(config).e2eeChat();
    filesSetting(setting);
    doReturn(new StreamProperties.Chat(1000, 4_194_304, executables)).when(config).chat();
    mvc.perform(get("/api/v1/capabilities"))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.e2eeFiles").value(files))
        .andExpect(jsonPath("$.executableAttachments").value(word));
  }

  /** {@code block} проверяет имя, а его здесь нет: место дают, решает страница. */
  @Test
  void aBlockedKindIsNotTheCoresBusinessHere() throws Exception {
    doReturn(new StreamProperties.Chat(1000, 4_194_304, Executables.BLOCK)).when(config).chat();
    reserve(meeting(2), null, 4).andExpect(status().isOk());
    refused(reserve(meeting(0), "вирус.exe", 4), 415, "FILE_TYPE_BLOCKED");
  }
}
