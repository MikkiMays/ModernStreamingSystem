package webapp

import (
	"errors"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// Эталон из https://docs.telegram-mini-apps.com/platform/init-data — токен и строка опубликованы там ради проверки
// чужих реализаций; это не настоящий бот. Тот же эталон проверяла прежняя служба Python
// (`services/tests/test_telegram_webapp.py` до 8eba5c70).
const (
	vectorToken = "5768337691:AAH5YkoiEuPk8-FZa32hStHTqXiLPtAEhx8"
	vector      = "query_id=AAHdF6IQAAAAAN0XohDhrOrc&user=%7B%22id%22%3A279058397%2C%22first_name%22%3A%22Vladislav" +
		"%22%2C%22last_name%22%3A%22Kibenko%22%2C%22username%22%3A%22vdkfrost%22%2C%22language_code%22%3A" +
		"%22ru%22%2C%22is_premium%22%3Atrue%7D&auth_date=1662771648" +
		"&hash=c501b71e775f74ce10e377dea85a7ea24ecd640b223ea86dfe453e0eaed2e2b2"
	vectorAuth = 1662771648
	// testToken — токен для строк, подписанных в тесте.
	testToken = webapptest.Token
)

// at — момент через seconds секунд после auth_date эталона.
func at(seconds int64) time.Time { return time.Unix(vectorAuth+seconds, 0) }

// sign — строка initData, подписанная так, как это делает Telegram (по документации, отдельно от службы).
func sign(fields map[string]string, token string) string { return webapptest.Sign(fields, token) }

// fresh — подписанная строка двери беседы: открыта age назад, человек person.
func fresh(now time.Time, age time.Duration, person map[string]any) string {
	return webapptest.Door(testToken, now.Add(-age), person, "pAAAAAAAAAAAAAAAAAAAAAA")
}

func TestInitDataReferenceVector(t *testing.T) {
	data, err := VerifyInitData(vector, vectorToken, at(10))
	if err != nil {
		t.Fatalf("эталон не принят: %v", err)
	}
	want := User{ID: 279058397, FirstName: "Vladislav", LastName: "Kibenko", Username: "vdkfrost", LanguageCode: "ru"}
	if data.User != want {
		t.Fatalf("человек = %+v, ждали %+v", data.User, want)
	}
	if data.StartParam != "" || data.ChatType != "" || data.ChatInstance != "" {
		t.Fatalf("у эталона нет двери, а прочитано %+v", data)
	}
	if !data.AuthDate.Equal(time.Unix(vectorAuth, 0)) {
		t.Fatalf("auth_date = %v, ждали %v", data.AuthDate, time.Unix(vectorAuth, 0))
	}
}

func TestInitDataTamperedField(t *testing.T) {
	for _, forged := range []string{
		strings.Replace(vector, "auth_date=1662771648", "auth_date=1662771649", 1),
		strings.Replace(vector, "Vladislav", "Vladislaw", 1),
		strings.Replace(vector, "hash=c501", "hash=d501", 1),
		strings.Replace(vector, "hash=c501b71e", "hash=C501B71E", 1),
		strings.Replace(vector, "&hash=", "&hash=00", 1),
		// Чужое поле, дописанное к подписанной строке: дверь не подменить.
		vector + "&start_param=pBBBBBBBBBBBBBBBBBBBBBB",
	} {
		if _, err := VerifyInitData(forged, vectorToken, at(10)); !errors.Is(err, ErrSignature) {
			t.Errorf("подделка %q: ошибка %v, ждали ErrSignature", forged, err)
		}
	}
	if _, err := VerifyInitData(vector, "1:other", at(10)); !errors.Is(err, ErrSignature) {
		t.Errorf("чужой токен: ошибка %v, ждали ErrSignature", err)
	}
}

func TestInitDataDuplicateKey(t *testing.T) {
	for _, raw := range []string{
		// Повтор ключа: подпись сошлась бы над одним значением, а читалось бы другое.
		vector + "&auth_date=1662771648",
		vector + "&hash=c501b71e775f74ce10e377dea85a7ea24ecd640b223ea86dfe453e0eaed2e2b2",
		"user=%7B%7D&" + vector,
	} {
		if _, err := VerifyInitData(raw, vectorToken, at(10)); !errors.Is(err, ErrMalformed) {
			t.Errorf("повтор ключа %q: ошибка %v, ждали ErrMalformed", raw, err)
		}
	}
}

func TestInitDataGarbageIsMalformed(t *testing.T) {
	for _, raw := range []string{
		"",
		"not a query",
		"auth_date=1&user=x",
		"auth_date=1662771648&hash=%zz",
		"a=1;b=2&hash=00",
		strings.Repeat("a", 64<<10),
	} {
		if _, err := VerifyInitData(raw, vectorToken, at(10)); !errors.Is(err, ErrMalformed) {
			t.Errorf("мусор %.40q: ошибка %v, ждали ErrMalformed", raw, err)
		}
	}
}

func TestInitDataStale(t *testing.T) {
	for _, seconds := range []int64{3601, 4000, 86400} {
		if _, err := VerifyInitData(vector, vectorToken, at(seconds)); !errors.Is(err, ErrStale) {
			t.Errorf("через %d с: ошибка %v, ждали ErrStale", seconds, err)
		}
	}
	// Ровно час — ещё можно; доля секунды сверх часа — уже нет.
	if _, err := VerifyInitData(vector, vectorToken, at(3600)); err != nil {
		t.Errorf("ровно через час: %v, ждали принять", err)
	}
	if _, err := VerifyInitData(vector, vectorToken, at(3600).Add(time.Millisecond)); !errors.Is(err, ErrStale) {
		t.Errorf("через час и миллисекунду: %v, ждали ErrStale", err)
	}
}

func TestInitDataFuture(t *testing.T) {
	// Часы Telegram и сервера расходятся: минуту вперёд можно, больше — подделка или сбой.
	for _, seconds := range []int64{-61, -120, -3600} {
		if _, err := VerifyInitData(vector, vectorToken, at(seconds)); !errors.Is(err, ErrStale) {
			t.Errorf("за %d с до auth_date: ошибка %v, ждали ErrStale", -seconds, err)
		}
	}
	for _, seconds := range []int64{-60, -59, 0} {
		if _, err := VerifyInitData(vector, vectorToken, at(seconds)); err != nil {
			t.Errorf("за %d с до auth_date: %v, ждали принять", -seconds, err)
		}
	}
}

func TestInitDataSignatureKept(t *testing.T) {
	// Ed25519-подпись `signature` (для третьих сторон) исключается только из своей проверки, но не из HMAC: в
	// строке проверки она есть (core.telegram.org/bots/webapps — «all received fields» кроме hash).
	now := time.Now()
	fields := map[string]string{
		"auth_date": strconv.FormatInt(now.Unix(), 10),
		"signature": "abc-_",
		"user":      `{"id":1,"first_name":"A"}`,
	}
	raw := sign(fields, testToken)
	if _, err := VerifyInitData(raw, testToken, now); err != nil {
		t.Fatalf("строка с signature не принята: %v", err)
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		t.Fatal(err)
	}
	values.Del("signature")
	if _, err := VerifyInitData(values.Encode(), testToken, now); !errors.Is(err, ErrSignature) {
		t.Fatalf("signature вынута из строки: ошибка %v, ждали ErrSignature", err)
	}
	// Подписанная без signature строка с дописанной signature тоже не сходится.
	delete(fields, "signature")
	if _, err := VerifyInitData(sign(fields, testToken)+"&signature=abc-_", testToken, now); !errors.Is(err,
		ErrSignature) {
		t.Fatalf("signature дописана: ошибка %v, ждали ErrSignature", err)
	}
}

func TestInitDataDoorFields(t *testing.T) {
	now := time.Now()
	raw := fresh(now, 10*time.Second, map[string]any{
		"id": 8000000002, "first_name": "Анна+Мария / Ё", "last_name": "", "username": "anna",
		"language_code": "uk", "photo_url": "https://t.me/i/userpic/320/anna.svg", "is_premium": true,
	})
	data, err := VerifyInitData(raw, testToken, now)
	if err != nil {
		t.Fatalf("дверь беседы не принята: %v", err)
	}
	want := InitData{
		User: User{ID: 8000000002, FirstName: "Анна+Мария / Ё", Username: "anna", LanguageCode: "uk",
			PhotoURL: "https://t.me/i/userpic/320/anna.svg"},
		StartParam:   "pAAAAAAAAAAAAAAAAAAAAAA",
		ChatType:     "supergroup",
		ChatInstance: "-4200000000000000001",
		AuthDate:     time.Unix(now.Add(-10*time.Second).Unix(), 0),
	}
	if data != want {
		t.Fatalf("прочитано %+v, ждали %+v", data, want)
	}
}

func TestInitDataNeedsPerson(t *testing.T) {
	now := time.Now()
	auth := strconv.FormatInt(now.Unix(), 10)
	for _, fields := range []map[string]string{
		{"auth_date": auth},
		{"auth_date": auth, "user": "{"},
		{"auth_date": auth, "user": `{"first_name":"A"}`},
		{"auth_date": auth, "user": `{"id":0}`},
		{"auth_date": auth, "user": `{"id":-5}`},
		{"auth_date": "вчера", "user": `{"id":1}`},
	} {
		if _, err := VerifyInitData(sign(fields, testToken), testToken, now); !errors.Is(err, ErrMalformed) {
			t.Errorf("%v: ошибка %v, ждали ErrMalformed", fields, err)
		}
	}
}

func TestInitDataErrorsHideTheData(t *testing.T) {
	// Текст ошибки уходит в журнал: ни строки, ни токена, ни имени в нём нет.
	for _, now := range []time.Time{at(10), at(5000)} {
		forged := strings.Replace(vector, "Vladislav", "Vladislaw", 1)
		for _, raw := range []string{vector, forged, vector + "&a=1&a=2"} {
			_, err := VerifyInitData(raw, vectorToken, now)
			if err == nil {
				continue
			}
			for _, leak := range []string{"Vladisla", "vdkfrost", "279058397", "c501b71e", vectorToken, "AAH5Yk"} {
				if strings.Contains(err.Error(), leak) {
					t.Fatalf("в тексте ошибки %q видно %q", err, leak)
				}
			}
		}
	}
}

func TestInitDataNewlineRefused(t *testing.T) {
	// Строка проверки — пары через `\n`: значение или ключ с переводом строки сами выглядели бы как ещё одна пара.
	// Подпись над такой строкой сходится (Telegram таких не выдаёт), но читать её нельзя — ErrMalformed.
	now := time.Now()
	auth := strconv.FormatInt(now.Unix(), 10)
	user := `{"id":8000000002,"first_name":"Анна"}`
	for name, fields := range map[string]map[string]string{
		"значение места": {"auth_date": auth, "user": user,
			"start_param": "pAAAAAAAAAAAAAAAAAAAAAA\nchat_type=private"},
		"значение в user": {"auth_date": auth, "user": "{\"id\":8000000002,\"first_name\":\"А\nнна\"}"},
		"ключ":            {"auth_date": auth, "user": user, "x\nstart_param": "pBBBBBBBBBBBBBBBBBBBBBB"},
		"перевод каретки": {"auth_date": auth, "user": user, "start_param": "pAAAAAAAAAAAAAAAAAAAAAA\r"},
	} {
		raw := sign(fields, testToken)
		if _, err := VerifyInitData(raw, testToken, now); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: ошибка %v, ждали ErrMalformed", name, err)
		}
	}
	// Перевод строки в JSON человека — экранированный `\n` (два знака), а не сам перевод: такое имя принимается.
	escaped := map[string]string{"auth_date": auth, "user": `{"id":8000000002,"first_name":"А\nнна"}`}
	if _, err := VerifyInitData(sign(escaped, testToken), testToken, now); err != nil {
		t.Errorf("экранированный перевод строки в JSON: %v, ждали принять", err)
	}
}
