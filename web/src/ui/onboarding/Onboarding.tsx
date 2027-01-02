import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTyping } from '../../core/hotkeys';
import { anchorFor, markSeen, onboarding, tourSteps, type TourStep } from '../../core/onboarding';
import { Coachmark, type CoachmarkProps } from '../kit';
import { useStore } from '../primitives';

type Place = Pick<CoachmarkProps, 'side' | 'align' | 'stay'>;

/**
 * С какой стороны от кнопки встаёт подсказка шага. Избранное, настройки и помощь — в левой панели,
 * поэтому подсказка справа от них, над пустым полем; вход — над полем кода, чтобы не закрыть
 * «Новую встречу» под ним.
 */
const PLACE: Record<TourStep, Place> = {
  create: { side: 'bottom', align: 'center' },
  sealed: { side: 'bottom', align: 'center' },
  join: { side: 'top', align: 'center' },
  favorites: { side: 'right', align: 'start' },
  settings: { side: 'right', align: 'center' },
  help: { side: 'right', align: 'center' },
  menu: { side: 'bottom', align: 'start' },
};
/**
 * То же, когда под «Новой встречей» стоит плита «Шифрованная встреча» или место под неё (Р-210): знакомство не закрывает
 * плиту, о которой сейчас не говорит. Первая карточка — сверху, а мало места — краем на самой «Новой встрече»; вход по
 * коду — снизу: столбиком над ним как раз эта плита.
 */
const BESIDE_SEALED: Partial<Record<TourStep, Place>> = {
  create: { side: 'top', align: 'center', stay: true },
  join: { side: 'bottom', align: 'center', stay: true },
};

/** Через сколько после появления экрана начинать: дать ему встать и не мигать при загрузке. */
const SETTLE_MS = 500;

/**
 * Знакомство на главной (E13, T34): 3–6 шагов у настоящих кнопок — «Новая встреча», «Шифрованная
 * встреча», если она на экране, вход по коду, избранное, настройки, помощь. На телефоне последние три
 * спрятаны в меню, и шаг один — у бургера.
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

  // Шаги — по тому, какие кнопки сейчас на экране; поворот телефона или ширина окна их меняют. Плита «Шифрованная
  // встреча» проступает и с ответом сервера (Р-210) — начатому знакомству шага она не прибавит: счёт «N из M» прежний.
  const shown = useRef(false);
  useEffect(() => {
    if (!active) return;
    const resolve = () => {
      const byItself = seen === first && !shown.current;
      if (byItself && (touched.current || isTyping(document.activeElement))) return setSkipped(true);
      const next = tourSteps((step) => !!anchorFor(step));
      if (next.length) shown.current = true;
      setSteps((now) =>
        now.length && !now.includes('sealed') ? next.filter((step) => step !== 'sealed') : next,
      );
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
      {...((anchor.closest('[data-sealed]') && BESIDE_SEALED[step]) || PLACE[step])}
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
