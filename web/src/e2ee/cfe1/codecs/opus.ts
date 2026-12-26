import { prefixLayout } from '../layout';

/** Opus: сервер нагрузку не читает (громкость — в расширении заголовка RTP), поэтому открытых байт нет. */
export const opus = prefixLayout(
  () => 0,
  () => false,
);
