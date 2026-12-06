/**
 * Набор пульта. Примитивы без слов (кнопки, поля, переключатели, вкладки) — из набора продукта `ui/kit`, по
 * одному файлу, а не через его общий вход: так в пульт не попадает `react-i18next`, который здесь не поднимается
 * (пульт только по-русски, Р-114). Всё, что говорит словами (крестик «Закрыть», имя полосы уведомлений, лист
 * телефона, заглушка части), — свои копии с подписями из `i18n/admin/ru.ts`. Тест `kit.test.ts` следит, чтобы
 * ни один файл пульта не взял набор продукта целиком и не позвал `react-i18next`.
 */
import '../../ui/kit/kit.css';

export { Button, type ButtonProps } from '../../ui/kit/Button';
export { IconButton } from '../../ui/kit/IconButton';
export { Field, Input, Select, Textarea } from '../../ui/kit/Field';
export { Switch } from '../../ui/kit/Switch';
export { Segmented, type SegmentedOption } from '../../ui/kit/Segmented';
export { Tabs, TabList, Tab, TabPanel } from '../../ui/kit/Tabs';
export { HintIcon } from '../../ui/kit/HintIcon';
export { Flag } from '../../ui/kit/Flag';
export { useMediaQuery, PHONE_QUERY } from '../../ui/kit/useMediaQuery';
export { Dialog, type DialogProps } from './Dialog';
export { Drawer } from './Drawer';
export { ToastProvider, useToast } from './Toast';
export { lazyScreen } from './lazy';
