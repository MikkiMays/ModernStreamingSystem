import type { KeyLimit } from './messages';

/** Номер поколения: беззнаковое 32-битное. */
export const isGeneration = (value: number) => Number.isInteger(value) && value >= 0 && value < 2 ** 32;

/**
 * Пределы вместе с новым — без тех, что покрыты другим: у него больше поколений и миг не позже. Наступившие между собой
 * мигом уже не различаются, и остаётся один — с наибольшим поколением: память о пределах не растёт со сменой ключей. Миг,
 * который не число, — наступивший.
 */
export function withLimit(known: readonly KeyLimit[], limit: KeyLimit, now: number): KeyLimit[] {
  const when = ({ at }: KeyLimit) => (typeof at === 'number' && now < at ? at : Number.NEGATIVE_INFINITY);
  const covers = (a: KeyLimit, b: KeyLimit) => a.upTo >= b.upTo && when(a) <= when(b);
  let kept: KeyLimit[] = [];
  for (const one of [...known, limit])
    if (!kept.some((other) => covers(other, one)))
      kept = [...kept.filter((other) => !covers(one, other)), one];
  return kept;
}
