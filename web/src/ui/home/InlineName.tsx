import { useEffect, useRef, useState } from 'react';
import { TITLE_MAX } from '../../core/favorite-groups';

/**
 * Поле имени прямо в строке списка: переименовать группу или комнату «у себя», создать группу.
 * Enter — сохранить, Esc — отказаться; уход фокуса сохраняет, как в ChatGPT. Пустое имя у комнаты
 * значит «вернуть название встречи», у новой группы — передумать.
 *
 * Ушли из поля нажатием — оно остаётся на месте, пока кнопку мыши не отпустят: без него строки ниже сдвинулись бы,
 * отпускание пришлось бы на соседа, и встреча, на которую нажали, не открылась бы (02.01.2027).
 */
export function InlineName({
  initial,
  label,
  placeholder,
  onCommit,
  onCancel,
  className,
}: {
  initial: string;
  label: string;
  placeholder?: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
  className?: string;
}) {
  const [value, setValue] = useState(initial);
  const [done, setDone] = useState(false);
  const pressed = useRef(false);
  useEffect(() => {
    const down = () => void (pressed.current = true);
    const up = () => void (pressed.current = false);
    window.addEventListener('mousedown', down, true);
    window.addEventListener('mouseup', up, true);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('mouseup', up, true);
    };
  }, []);
  const finish = (commit: boolean) => {
    if (done) return;
    setDone(true);
    if (commit && value.trim() !== initial.trim()) onCommit(value.trim());
    else onCancel();
  };
  return (
    <input
      className={className ? `home-inline-name ${className}` : 'home-inline-name'}
      aria-label={label}
      value={value}
      placeholder={placeholder}
      maxLength={TITLE_MAX}
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        // Отпускание мог забрать браузер — правая кнопка открыла его меню «Вставить»; с клавиатуры ждать уже нечего.
        pressed.current = false;
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true);
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finish(false);
        }
      }}
      onBlur={() => {
        if (pressed.current)
          window.addEventListener('mouseup', () => finish(true), { capture: true, once: true });
        else finish(true);
      }}
    />
  );
}
