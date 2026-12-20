import { useRef, type ReactNode } from 'react';
import { ArrowLeft, Clapperboard, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { linkOf } from '../../../core/cinema/link';
import { StageExitButton } from '../../IntegrationBar';
import { IconButton } from '../../primitives';

/**
 * Как браузер называет вставку целиком (`InputEvent.inputType`): из буфера, перетаскиванием, выбором
 * подсказки клавиатуры. Набор по букве — `insertText`.
 */
const WHOLE = new Set([
  'insertFromPaste',
  'insertFromPasteAsQuotation',
  'insertFromDrop',
  'insertFromYank',
  'insertReplacementText',
]);
/**
 * Столько знаков одним изменением поля по букве не набрать: это вставка, даже если браузер (или
 * клавиатура телефона с буфером в подсказках) назвал её набором (`insertText` с длинным `data`).
 */
const INSERTED_AT_ONCE = 5;

/**
 * Кинотеатр: каталог площадки на сцене встречи, а не строчка в боковой панели.
 *
 * ПОЧЕМУ НЕ В ПАНЕЛИ. Там он и был: узкая колонка, список в один столбец, обложка размером с
 * ноготь. Выбирают кино глазами — по кадру, по названию, по тому, сколько людей это смотрит
 * прямо сейчас, — и триста пикселей ширины отбирают ровно это. Поэтому выбор площадки сразу
 * открывает зал: широкая сетка, поиск сверху, страница канала и страница видео. Панель
 * интеграций осталась там, где ей и место, — это выключатель, а не витрина.
 *
 * ЧТО ЗДЕСЬ ЧЬЁ. Каталог — личное дело смотрящего: пока один листает, комната продолжает
 * смотреть то, что уже открыто, и звук никуда не девается. Общим становится только нажатие
 * «Смотреть вместе», и это обычная команда комнате.
 *
 * ОТКУДА ДАННЫЕ. Всё до последней обложки — с нашего сервера: у площадок браузер спросить не
 * может (из сети человека они недоступны), да и не должен — чужие адреса на странице означают
 * дырки в CSP.
 *
 * Здесь — общая оболочка любой сцены кинозала: тёмный корень и полоса сверху с «Назад» (или
 * знаком кинозала), поиском и закрытием. Между знаком и поиском сцена ставит своё — у YouTube и
 * Twitch это переключатель площадок.
 */
export function Shell({
  onBack,
  tabs,
  query,
  placeholder,
  maxLength,
  onSearch,
  onSubmit,
  onClear,
  watching,
  onClose,
  locked,
  error,
  children,
}: {
  /** Назад по стопке; пока идти некуда, на месте кнопки стоит знак кинозала. */
  onBack?: () => void;
  /** Что стоит в полосе между знаком и поиском. */
  tabs?: ReactNode;
  query: string;
  placeholder: string;
  /**
   * Сколько знаков можно набрать: у поиска площадки — сколько принимает служба (`QUERY_LONGEST`), у
   * поля «По ссылке» предела нет. Ссылку длиннее предела, вставленную целиком, поле всё равно берёт
   * целиком: это не слова для поиска, и обрезанная браузером она вела бы на другую страницу.
   */
  maxLength?: number;
  /**
   * Поле поиска изменилось. `whole` — в него вставили целиком (буфер, перетаскивание, подсказка), а не
   * набрали по букве: вставленную ссылку спрашивают сразу, набранную — только по Enter (`onSubmit`).
   */
  onSearch: (query: string, whole: boolean) => void;
  /** Enter в поле поиска: набранное — целиком и сейчас. */
  onSubmit?: (query: string) => void;
  /** Крестик в поле поиска. */
  onClear: () => void;
  /** Комната уже что-то смотрит: значит, закрытие каталога возвращает к плееру, а не в разговор. */
  watching: boolean;
  onClose: () => void;
  /** Включать комнате нельзя — ведущий оставил интеграции себе. */
  locked: boolean;
  /** Почему не включилось то, что нажали. */
  error: string;
  children: ReactNode;
}) {
  /** Следующее изменение поля — вставка: перед ним было `paste` или `drop`. */
  const pasted = useRef(false);
  const { t } = useTranslation();
  return (
    <section className="cinema-browser" aria-label={t(($) => $.cinema.shell.label)}>
      <header className="cinema-bar">
        {onBack ? (
          <IconButton label={t(($) => $.cinema.shell.back)} onClick={onBack}>
            <ArrowLeft size={20} />
          </IconButton>
        ) : (
          <span className="cinema-mark" aria-hidden="true">
            <Clapperboard size={20} />
          </span>
        )}
        {tabs}
        <label className="cinema-search">
          <Search size={16} />
          <input
            value={query}
            autoFocus
            // Клавиатура телефона: «Найти» вместо «Ввод», без подсказок автозаполнения поверх каталога.
            enterKeyHint="search"
            autoComplete="off"
            placeholder={placeholder}
            maxLength={maxLength}
            onPaste={(event) => {
              pasted.current = true;
              if (!maxLength) return;
              // Предел поля — для слов. Ссылку длиннее него браузер обрезал бы по `maxLength`, поэтому
              // такую вставку поле берёт само, целиком (значение из кода пределу не подчиняется).
              const field = event.currentTarget;
              const text = event.clipboardData?.getData('text') ?? '';
              const next =
                field.value.slice(0, field.selectionStart ?? field.value.length) +
                text +
                field.value.slice(field.selectionEnd ?? field.value.length);
              if (next.length <= maxLength || !linkOf(next)) return;
              event.preventDefault();
              pasted.current = false;
              onSearch(next, true);
            }}
            onDrop={() => {
              pasted.current = true;
            }}
            onKeyDown={(event) => {
              // Вставка, которая ничего не изменила, не делает вставкой следующую букву.
              pasted.current = false;
              if (event.key === 'Enter' && !event.nativeEvent.isComposing)
                onSubmit?.(event.currentTarget.value);
            }}
            onChange={(event) => {
              const value = event.target.value;
              const input = event.nativeEvent as Partial<InputEvent>;
              // Сколько вставлено разом: `data` у набора, а без него — насколько поле выросло. Слово,
              // которое клавиатура телефона ещё составляет по букве (composition), — набор, а не вставка.
              const inserted =
                typeof input.data === 'string' ? input.data.length : value.length - query.length;
              const composing = !!input.isComposing || input.inputType === 'insertCompositionText';
              const whole =
                pasted.current ||
                WHOLE.has(input.inputType ?? '') ||
                (!composing && inserted >= INSERTED_AT_ONCE);
              pasted.current = false;
              onSearch(value, whole);
            }}
          />
          {query && (
            <button
              className="icon-button"
              aria-label={t(($) => $.cinema.shell.clear)}
              onClick={() => onClear()}
            >
              <X size={16} />
            </button>
          )}
        </label>
        {/* Выход к участникам (R121): каталог и фильм под ним остаются как были. */}
        <StageExitButton variant="catalog" />
        <IconButton
          label={watching ? t(($) => $.cinema.shell.backToWatch) : t(($) => $.cinema.shell.close)}
          onClick={onClose}
        >
          <X size={20} />
        </IconButton>
      </header>

      <div className="cinema-body">
        {locked && <p className="cinema-notice">{t(($) => $.cinema.shell.locked)}</p>}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {children}
      </div>
    </section>
  );
}
