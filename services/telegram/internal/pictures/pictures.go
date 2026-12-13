// Package pictures — картинки Telegram у себя (шаг 4а): служба добывает их у Bot API (фото человека —
// `getUserProfilePhotos`, беседы — `getChat`, эмодзи темы — `getCustomEmojiStickers`; затем `getFile` → файл),
// проверяет и кладёт в свою базу (store.PutMedia), а браузер берёт их со своего домена по ключу (`internal/api`,
// `media/<ключ>`). Здесь — добыча: когда спрашивать Telegram, сколько ждать, сколько добыч разом и пауза после
// неудачи; учёт картинок — в store.
//
// Источник — только Bot API: один доверенный узел, который служба уже зовёт, а `file_unique_id` показывает смену фото
// без скачивания. Байты — как есть, без перекодирования: вид проверяется по подписи (Sniff), размеры и длина — по
// пределам, а отдаёт их служба с `nosniff` и своим типом.
//
// В журнал — вид картинки (`person`, `chat`, `emoji`), метод Bot API (`file` — скачивание) и код отказа: ни номеров
// людей и бесед, ни номеров эмодзи, ни file_id, ни пути файла (в адресе файла — токен бота), ни ключа картинки (адрес
// с ключом — и есть доступ к ней).
package pictures

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

const (
	// PersonFresh — столько фото человека считается сверенным с Telegram: новое фото попадает во встречу со
	// следующим входом после этого срока. Цена — сменивший фото видит прежнее до суток.
	PersonFresh = 24 * time.Hour
	// FirstWait — дольше вход не ждёт первую добычу человека: Telegram, что ответил медленнее, — инициалы в этот раз,
	// а картинка доводится в фоне.
	FirstWait = 2500 * time.Millisecond
	// FetchWait — срок одной добычи целиком: вызовы Bot API, скачивание и запись в учёт.
	FetchWait = 8 * time.Second
	// MaxPicture — больше картинку не скачивают: тот же предел, что у базы (store.MediaMaxBytes), — 512 КиБ.
	MaxPicture = store.MediaMaxBytes
)

const (
	// fetchesAtOnce — больше добыч разом не идёт: встреча, куда входят двадцать человек, не шлёт Telegram двадцать
	// запросов в одну секунду. Остальные ждут очереди не дольше FetchWait.
	fetchesAtOnce = 4
	// failPause — пауза человека после неудачи: вход за входом не повторяет отказ Telegram или негодный файл.
	failPause = 10 * time.Minute
	// chatFailPause — пауза фото беседы после неудачи: беседу спрашивает каждое открытие Mini App в ней, а отказ
	// getChat обычно значит, что бота в беседе уже нет.
	chatFailPause = time.Hour
	// emojiFailPause — пауза эмодзи после неудачи: негодный эмодзи (видео без миниатюры, не картинка) завтра будет
	// таким же, а тема без него — цветной кружок с буквой.
	emojiFailPause = 24 * time.Hour
	// checkedFor — сверенная беседа без отпечатка фото (ChatOpened) не сверяется снова до перезапуска службы.
	checkedFor = 100 * 365 * 24 * time.Hour
	// emojiMax — больше файл эмодзи не скачивают: миниатюра эмодзи — единицы КиБ, а значок темы — кружок в 20 точек.
	emojiMax = 256 << 10
	// holdMax — дольше пауза всех добыч после 429 не длится, что бы ни сказал retry_after.
	holdMax = 5 * time.Minute
	// pausesMax — больше пауз в памяти нет: память контейнера мала.
	pausesMax = 4096
	// pruneEvery — как часто Run чистит картинки: снимает эмодзи без тем, стирает заменённые старше store.MediaKeep.
	pruneEvery = time.Hour
	// sideMax — больше сторона картинки не бывает: аватарка Telegram — до 640, своя (шаг 5) — до 1024.
	sideMax = 2048
)

// Telegram — то, что службе картинок нужно от Bot API (*botapi.Client): вызов метода и скачивание файла по пути из
// `getFile` не больше limit байт.
type Telegram interface {
	Call(ctx context.Context, method string, params, out any) error
	Download(ctx context.Context, filePath string, limit int64) ([]byte, error)
}

// Service — добыча картинок. Безопасна для одновременных вызовов. Фоновые добычи живут не дольше Run: его конец
// отменяет их и ждёт.
type Service struct {
	tg  Telegram
	st  *store.Store
	now func() time.Time
	log *slog.Logger

	// life — срок фоновых добыч, stop его отменяет; slots — места добыч разом.
	life  context.Context
	stop  context.CancelFunc
	slots chan struct{}

	mu      sync.Mutex
	closed  bool
	running sync.WaitGroup
	flights map[string]*flight
	paused  pauses
	// checkedChats — беседы без отпечатка фото, уже сверенные с Telegram (ChatOpened): «пауза» до перезапуска, с тем
	// же пределом памяти.
	checkedChats pauses
	// heldUntil — до какого времени Telegram велел не спрашивать (429, retry_after).
	heldUntil time.Time
}

// flight — добыча предмета, что идёт сейчас: спросы того же предмета ждут её, а не начинают свою. key и ok —
// итог (читать после done): ok — добыча удалась, key — ключ действующей картинки (пусто — её нет). waiting — сколько
// спросов ждут её (тесты).
type flight struct {
	done    chan struct{}
	key     string
	ok      bool
	waiting int
}

// New — добыча картинок через tg в учёт st; now — часы (time.Now в службе), log — журнал (nil — slog.Default()).
// Добыча работает и до Run, а после его конца новых добыч нет.
func New(tg Telegram, st *store.Store, now func() time.Time, log *slog.Logger) *Service {
	if now == nil {
		now = time.Now
	}
	if log == nil {
		log = slog.Default()
	}
	life, stop := context.WithCancel(context.Background())
	return &Service{tg: tg, st: st, now: now, log: log, life: life, stop: stop,
		slots: make(chan struct{}, fetchesAtOnce), flights: map[string]*flight{},
		paused: pauses{until: map[string]time.Time{}}, checkedChats: pauses{until: map[string]time.Time{}}}
}

// Run чистит картинки — сразу и потом раз в pruneEvery, — пока ctx не отменён: снимает эмодзи, что не стоит ни у
// одной темы, и стирает заменённые старше store.MediaKeep. Затем новых добыч нет, идущие отменяются, и Run ждёт их
// конца: после него учёт службы никто не трогает.
func (s *Service) Run(ctx context.Context) {
	defer s.close()
	ticker := time.NewTicker(pruneEvery)
	defer ticker.Stop()
	for {
		if ctx.Err() != nil {
			return
		}
		s.prune(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// prune — одна чистка: эмодзи без тем становятся заменёнными (store.RetireOrphanEmoji; стёрты будут через
// store.MediaKeep), затем стираются заменённые старше store.MediaKeep. В журнал — только числа.
func (s *Service) prune(ctx context.Context) {
	retired, err := s.st.RetireOrphanEmoji(ctx)
	switch {
	case err != nil && ctx.Err() == nil:
		s.log.Warn("картинки: эмодзи без тем не сняты", "error", err.Error())
	case retired > 0:
		s.log.Info("картинки: эмодзи без тем сняты", "retired", retired)
	}
	pruned, err := s.st.PruneMedia(ctx, s.now().Add(-store.MediaKeep))
	switch {
	case err != nil && ctx.Err() == nil:
		s.log.Warn("картинки: чистка не удалась", "error", err.Error())
	case pruned > 0:
		s.log.Info("картинки: заменённые вычищены", "pruned", pruned)
	}
}

// close — новых добыч больше нет; идущие отменяются, и close ждёт их конца.
func (s *Service) close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.stop()
	s.running.Wait()
}

// start — добыча предмета item вида kind: идущая — она же; иначе новая в фоне, если можно спрашивать Telegram (нет
// паузы предмета, паузы всех добыч и Run не кончился). nil — добычи нет и не будет. fetch — сама добыча: ключ
// действующей картинки после неё.
func (s *Service) start(item, kind string, fetch func(ctx context.Context) (string, error)) *flight {
	s.mu.Lock()
	defer s.mu.Unlock()
	if f, ok := s.flights[item]; ok {
		return f
	}
	now := s.now()
	if s.closed || now.Before(s.heldUntil) || s.paused.active(item, now) {
		return nil
	}
	f := &flight{done: make(chan struct{})}
	s.flights[item] = f
	s.running.Add(1)
	go s.fly(item, kind, f, fetch)
	return f
}

// fly — добыча f: место среди fetchesAtOnce (ждёт не дольше FetchWait), потом fetch не дольше FetchWait. Итог — в f;
// неудача — в журнал и, если это неудача предмета, пауза failPause.
func (s *Service) fly(item, kind string, f *flight, fetch func(ctx context.Context) (string, error)) {
	defer s.running.Done()
	defer func() {
		s.mu.Lock()
		delete(s.flights, item)
		s.mu.Unlock()
		close(f.done)
	}()
	queue := time.NewTimer(FetchWait)
	defer queue.Stop()
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-s.life.Done():
		return
	case <-queue.C:
		s.log.Warn("картинка не добыта", "kind", kind, "reason", "все добычи заняты")
		return
	}
	ctx, cancel := context.WithTimeout(s.life, FetchWait)
	defer cancel()
	key, err := fetch(ctx)
	if err != nil {
		s.failed(item, kind, err)
		return
	}
	f.key, f.ok = key, true
}

// wait — ждать итога добычи f не дольше FirstWait и не дольше ctx: ключ и удалась ли она к этому сроку.
func (s *Service) wait(ctx context.Context, f *flight) (string, bool) {
	s.mu.Lock()
	f.waiting++
	s.mu.Unlock()
	timer := time.NewTimer(FirstWait)
	defer timer.Stop()
	select {
	case <-f.done:
		return f.key, f.ok
	case <-timer.C:
	case <-ctx.Done():
	}
	return "", false
}

// errHeld — Telegram велел подождать (429), и пауза всех добыч ещё идёт: вызова не было.
var errHeld = errors.New("картинка: Telegram велел подождать")

// failure — добыча не удалась не по отказу Telegram: на каком шаге (метод Bot API, `file` — скачивание и проверка
// файла) и почему — словами, без данных.
type failure struct {
	method, reason string
}

func (f failure) Error() string { return "картинка: " + f.method + " — " + f.reason }

// failPauseOf — пауза предмета вида kind после неудачи.
func failPauseOf(kind string) time.Duration {
	switch kind {
	case store.MediaChat:
		return chatFailPause
	case store.MediaEmoji:
		return emojiFailPause
	}
	return failPause
}

// rest — предмет item не добывать ещё d.
func (s *Service) rest(item string, d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.paused.set(item, now.Add(d), now)
}

// failed — добыча предмета item не удалась (err): в журнал — вид, метод и код отказа или причина словами; пауза
// предмета по его виду (failPauseOf). Без паузы и без журнала — остановка службы и пауза всех добыч; 429 — пауза всех
// (её уже поставил call), а не предмета.
func (s *Service) failed(item, kind string, err error) {
	if errors.Is(err, errHeld) || s.life.Err() != nil {
		return
	}
	attrs := []any{"kind", kind}
	var refusal *botapi.Error
	var own failure
	switch {
	case errors.As(err, &refusal):
		// Описание отказа Telegram не пишется: в нём бывает то, что ему прислали.
		attrs = append(attrs, "method", refusal.Method, "code", refusal.Code)
		if refusal.RetryAfter > 0 {
			s.log.Warn("картинка не добыта: Telegram велел подождать", append(attrs, "after",
				min(refusal.RetryAfter, holdMax).String())...)
			return
		}
	case errors.As(err, &own):
		attrs = append(attrs, "method", own.method, "reason", own.reason)
	default:
		// Сбой сети или учёта: тексты ошибок botapi и store — без адресов, путей, ключей и владельцев.
		attrs = append(attrs, "error", err.Error())
	}
	s.rest(item, failPauseOf(kind))
	s.log.Warn("картинка не добыта", attrs...)
}

// call — вызов Bot API от добычи: в паузе всех добыч — errHeld без вызова; 429 с retry_after ставит паузу всех.
func (s *Service) call(ctx context.Context, method string, params, out any) error {
	if s.held() {
		return errHeld
	}
	err := s.tg.Call(ctx, method, params, out)
	s.hold(err)
	return err
}

// held — идёт ли пауза всех добыч.
func (s *Service) held() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now().Before(s.heldUntil)
}

// hold — Telegram ответил 429 с retry_after: пауза всех добыч до now + retry_after, не дольше holdMax (уже стоящую
// дальнюю не укорачивает).
func (s *Service) hold(err error) {
	var refusal *botapi.Error
	if !errors.As(err, &refusal) || refusal.RetryAfter <= 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if until := s.now().Add(min(refusal.RetryAfter, holdMax)); until.After(s.heldUntil) {
		s.heldUntil = until
	}
}

// telegramFile — ответ `getFile` (File): размер (0 — Telegram не назвал) и путь для скачивания (пусто — скачать
// нельзя).
type telegramFile struct {
	FileSize int64  `json:"file_size"`
	FilePath string `json:"file_path"`
}

// file — байты файла fileID не длиннее limit: `getFile`, затем скачивание. Названный размер больше limit — неудача
// без скачивания; файл длиннее названного (или limit, если размера нет) — неудача.
func (s *Service) file(ctx context.Context, fileID string, limit int64) ([]byte, error) {
	var got telegramFile
	if err := s.call(ctx, "getFile", map[string]string{"file_id": fileID}, &got); err != nil {
		return nil, err
	}
	if got.FilePath == "" {
		return nil, failure{"getFile", "нет пути файла"}
	}
	if got.FileSize > limit {
		return nil, failure{"getFile", "файл больше предела"}
	}
	if got.FileSize > 0 {
		limit = got.FileSize
	}
	if s.held() {
		return nil, errHeld
	}
	data, err := s.tg.Download(ctx, got.FilePath, limit)
	s.hold(err)
	return data, err
}

// pauses — паузы предметов после неудачи: до какого времени предмет не добывают. Живут в памяти: перезапуск службы
// их забывает — одна лишняя попытка на предмет. Не больше pausesMax: полные — сначала уходят истёкшие, потом те, что
// кончаются раньше всех. Защищены Service.mu.
type pauses struct {
	until map[string]time.Time
}

// active — идёт ли пауза предмета в момент now.
func (p *pauses) active(item string, now time.Time) bool {
	return now.Before(p.until[item])
}

// set — пауза предмета до until (now — сейчас: по нему видно истёкшие).
func (p *pauses) set(item string, until, now time.Time) {
	if _, ok := p.until[item]; !ok && len(p.until) >= pausesMax {
		for other, end := range p.until {
			if !now.Before(end) {
				delete(p.until, other)
			}
		}
		for len(p.until) >= pausesMax {
			soonest, first := "", true
			for other, end := range p.until {
				if first || end.Before(p.until[soonest]) {
					soonest, first = other, false
				}
			}
			delete(p.until, soonest)
		}
	}
	p.until[item] = until
}
