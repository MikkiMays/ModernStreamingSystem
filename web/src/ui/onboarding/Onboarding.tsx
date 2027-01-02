import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTyping } from '../../core/hotkeys';
import { anchorFor, markSeen, onboarding, tourSteps, type TourStep } from '../../core/onboarding';
import { Coachmark, type CoachmarkProps } from '../kit';
import { useStore } from '../primitives';

/**
 * С какой стороны от кнопки встаёт подсказка шага. Избранное, настройки и помощь — в левой панели,
 * поэтому подсказка справа от них, над пустым полем; вход — над полем кода, чтобы не закрыть
 * «Новую встречу» под ним.
 */
const PLACE: Record<TourStep, Pick<CoachmarkProps, 'side' | 'align'>> = {
  create: { side: 'bottom', align: 'center' },
  join: { side: 'top', align: 'center' },
  favorites: { side: 'right', align: 'start' },
  settings: { side: 'right', align: 'center' },
  help: { side: 'right', align: 'center' },
  menu: { side: 'bottom', align: 'start' },
};

/** Через сколько после появления экрана начинать: дать ему встать и не мигать при загрузке. */
const SETTLE_MS = 500;

/**
 * Знакомство на главной (E13, T34): 3–5 шагов у настоящих кнопок — «Новая встреча», вход по коду,
 * избранное, настройки, помощь. На телефоне последние три спрятаны в меню, и шаг один — у бургера.
 * Можно пропустить; пройденное или пропущенное больше не показывается, пока человек сам не нажмёт
 * «Пройти знакомство» в «О программе».
 *
 * `paused` — поверх главной открыто окно (настройки): знакомство ждёт, пока его закроют.
 *
 * Само оно встаёт, только если человек на главной ещё ничего не тронул: карточка берёт фокус, и гость, который уже
 * набирал код, терял остальные цифры (02.01.2027). Тронул — знакомство не пройдено и ждёт следующего открытия главной, а
 * не паузы в наборе: позже оно встало бы под нажатием. «Пройти знакомство» — его же просьба, её это не держит.
 *
 * `onEnd` — чем кончилось: `finished` — своими кнопками («Готово», «Пропустить»), иначе его закрыли мимо — Esc или
 * нажатием на страницу; нажали на кнопку или поле — мышь в этот миг ещё не отпущена.
 */
export function HomeTour({
  paused = false,
  onEnd,
}: {
  paused?: boolean;
  onEnd?: (finished: boolean) => void;
}) {
  const { t } = useTranslation();
  const seen = useStore(onboarding);
  /** Запись, с которой главную открыли: «Пройти знакомство» заводит новую. */
  const [first] = useState(seen);
  const [skipped, setSkipped] = useState(false);
  const active = !seen.tour && !paused && !(skipped && seen === first);
  const [steps, setSteps] = useState<TourStep[]>([]);
  const [index, setIndex] = useState(0);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const touched = useRef(false);
  useEffect(() => {
    const touch = () => void (touched.current = true);
    window.addEventListener('pointerdown', touch, true);
    window.addEventListener('keydown', touch, true);
    return () => {
      window.removeEventListener('pointerdown', touch, true);
      window.removeEventListener('keydown', touch, true);
    };
  }, []);

  // Шаги — по тому, какие кнопки сейчас на экране; поворот телефона или ширина окна их меняют.
  const shown = useRef(false);
  useEffect(() => {
    if (!active) return;
    const resolve = () => {
      const byItself = seen === first && !shown.current;
      if (byItself && (touched.current || isTyping(document.activeElement))) return setSkipped(true);
      const next = tourSteps((step) => !!anchorFor(step));
      if (next.length) shown.current = true;
      setSteps(next);
    };
    const timer = setTimeout(resolve, SETTLE_MS);
    window.addEventListener('resize', resolve);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('resize', resolve);
    };
  }, [active, seen, first]);

  const position = Math.min(index, steps.length - 1);
  const step = position >= 0 ? steps[position] : undefined;
  useEffect(() => {
    setAnchor(active && step ? anchorFor(step) : null);
  }, [active, step, steps]);

  if (!active || !step || !anchor) return null;
  const last = position === steps.length - 1;
  const end = (finished: boolean) => {
    onEnd?.(finished);
    markSeen('tour');
    setIndex(0);
    setSteps([]);
  };
  return (
    <Coachmark
      key={step}
      anchor={anchor}
      {...PLACE[step]}
      progress={t(($) => $.onboarding.progress, { step: position + 1, total: steps.length })}
      title={t(($) => $.onboarding.tour[step].title)}
      action={last ? t(($) => $.onboarding.done) : t(($) => $.onboarding.next)}
      onAction={() => (last ? end(true) : setIndex(position + 1))}
      secondary={last ? undefined : t(($) => $.onboarding.skip)}
      onSecondary={() => end(true)}
      onDismiss={() => end(false)}
    >
      {t(($) => $.onboarding.tour[step].text)}
    </Coachmark>
  );
}
