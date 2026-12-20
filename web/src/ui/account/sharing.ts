import { createContext } from 'react';

/**
 * Идёт показ экрана во встрече (шаг 6.1, ревью безопасности): окно входа по коду прячет QR и код — их увидели бы
 * зрители показа и подтвердили бы своим аккаунтом. Ставят настройки встречи (`SettingsWindow`); вне встречи — `false`.
 */
export const ScreenSharing = createContext(false);
