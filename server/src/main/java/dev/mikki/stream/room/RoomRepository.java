package dev.mikki.stream.room;

import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class RoomRepository {
  private final JdbcClient jdbc;

  public RoomRepository(JdbcClient jdbc) {
    this.jdbc = jdbc;
  }

  public void lockGlobal() {
    jdbc.sql("SELECT id FROM system_lock WHERE id=1 FOR UPDATE").query(Integer.class).single();
  }

  public RoomState get(String id, boolean lock) {
    return jdbc.sql("SELECT state, e2ee FROM rooms WHERE id=:id" + (lock ? " FOR UPDATE" : ""))
        .param("id", id)
        .query(RoomRepository::room)
        .optional()
        .orElseThrow(() -> new Problem(404, "ROOM_NOT_FOUND", "Комната не найдена"));
  }

  /**
   * Запись комнаты вместе с её режимом: он живёт в столбце {@code rooms.e2ee} (V22), а не в самой
   * записи, — прежний образ ядра при откате стёр бы неизвестное ему поле. Комната, разобранная мимо
   * этого места, режима не знает и на вопрос о нём отвечает исключением ({@link RoomState#mode}).
   */
  private static RoomState room(ResultSet row, int index) throws SQLException {
    var room = Json.read(row.getString("state"), RoomState.class);
    room.e2ee = row.getInt("e2ee");
    return room;
  }

  /** Новая встреча — вместе с режимом: он пишется только здесь и дальше не меняется. */
  public void insert(RoomState room, long now) {
    jdbc.sql(
            "INSERT INTO rooms(id,state,updated_at,room_code,last_seen_at,e2ee)"
                + " VALUES(?,?,?,?,?,?)")
        .params(room.id, Json.write(room), now, room.code, room.lastSeenAt(now), room.mode())
        .update();
  }

  /** Режим встречи сюда не входит: что бы ни стояло в {@code room.e2ee}, столбец прежний. */
  public void save(RoomState room, long now) {
    jdbc.sql("UPDATE rooms SET state=?, updated_at=?, room_code=?, last_seen_at=? WHERE id=?")
        .params(Json.write(room), now, room.code, room.lastSeenAt(now), room.id)
        .update();
  }

  public List<RoomState> all() {
    return jdbc.sql("SELECT state, e2ee FROM rooms").query(RoomRepository::room).list();
  }

  /**
   * Только идентификаторы.
   *
   * <p>Проход сроков ходит по комнатам раз в секунду и каждую всё равно перечитывает под замком —
   * разбирать ради списка снимок каждой из них значит разобрать его дважды. На тридцати комнатах
   * это тридцать лишних разборов JSON в секунду, и самый большой снимок здесь — пятьдесят килобайт.
   */
  public List<String> ids() {
    return jdbc.sql("SELECT id FROM rooms").query(String.class).list();
  }

  /**
   * Поправить отметку последнего входа, не трогая снимок.
   *
   * <p>{@code <>} в условии — не украшение: без него запуск переписывал бы каждую комнату, а
   * приводить в порядок нужно только те, у которых значение разошлось. Обычно это ноль строк.
   */
  public void touch(String roomId, long lastSeenAt) {
    jdbc.sql("UPDATE rooms SET last_seen_at=? WHERE id=? AND last_seen_at<>?")
        .params(lastSeenAt, roomId, lastSeenAt)
        .update();
  }

  public String roomForCode(String code) {
    return jdbc.sql("SELECT id FROM rooms WHERE room_code=?")
        .param(code)
        .query(String.class)
        .optional()
        .orElseThrow(() -> new Problem(404, "CODE_INVALID", "Проверьте код встречи"));
  }

  /** Комната с этим кодом, если она есть, — без отказа: промах решает тот, кто спрашивает. */
  public Optional<String> findForCode(String code) {
    return jdbc.sql("SELECT id FROM rooms WHERE room_code=?")
        .param(code)
        .query(String.class)
        .optional();
  }

  public boolean codeExists(String code) {
    return jdbc.sql("SELECT COUNT(*) FROM rooms WHERE room_code=?")
            .param(code)
            .query(Long.class)
            .single()
        > 0;
  }

  /**
   * Встречу создала личность Telegram ({@code rooms.place_founded}, V21) — её создатель входит
   * только через службу, как все участники беседы ({@link RoomService#keepsOwnDoor}). Столбец, а не
   * поле записи комнаты: прежний образ ядра при откате стёр бы неизвестное ему поле первой же
   * записью, а столбец он не трогает.
   */
  public boolean placeFounded(String roomId) {
    return jdbc.sql("SELECT place_founded FROM rooms WHERE id=?")
        .param(roomId)
        .query(Boolean.class)
        .optional()
        .orElse(false);
  }

  /** Отметить встречу созданной личностью Telegram — один раз, при создании. */
  public void markPlaceFounded(String roomId) {
    jdbc.sql("UPDATE rooms SET place_founded=TRUE WHERE id=?").param(roomId).update();
  }

  public JdbcClient jdbc() {
    return jdbc;
  }

  /**
   * Держит ли завершённую встречу кто-то: она в чьём-то избранном или в неё входили личностью
   * Telegram (V20). Такая встреча живёт срок сохранённой от последнего входа ({@link Lifecycle}),
   * остальные уходят вместе с разговором.
   *
   * <p>Одним запросом и через {@code EXISTS}, а не двумя подсчётами: проход сроков спрашивает это у
   * каждой завершённой комнаты раз в секунду.
   */
  public boolean saved(String roomId) {
    return jdbc.sql(
                "SELECT CASE WHEN EXISTS(SELECT 1 FROM favorites WHERE room_id=:id)"
                    + " OR EXISTS(SELECT 1 FROM room_identities WHERE room_id=:id)"
                    + " THEN 1 ELSE 0 END")
            .param("id", roomId)
            .query(Integer.class)
            .single()
        == 1;
  }
}
