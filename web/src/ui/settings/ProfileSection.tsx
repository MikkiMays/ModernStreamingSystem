import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, ImageUp, Trash2 } from 'lucide-react';
import type { Preferences } from '../../core/preferences';
import { openPicture } from '../../core/avatar';
import { AvatarCropper } from '../AvatarCropper';
import { Avatar } from '../primitives';
import { Button } from '../kit';
import { SettingGroup, SettingRow, useRowFlash } from './Row';
import { rowDomId, rowText } from './sections';
import { failureText } from '../../core/failure';
import { ProfileAccountLine } from '../account/AccountPanel';

type Change = (patch: Partial<Preferences>) => Promise<void>;

/**
 * Картинка профиля: выбрать, обрезать, заменить или убрать.
 *
 * ЗДЕСЬ ЖЕ И ОТКАЗ. Комната картинку **проверяет**, и отказ — такая же часть этого разговора,
 * как согласие. Раньше он проглатывался (`catch(() => {})`), и выглядело это хуже любой
 * ошибки: в настройках новая картинка стоит, у комнаты — старая или никакой. Теперь отказ
 * виден, а местная картинка возвращается к прежней: два места не должны расходиться молча.
 *
 * Выбор доступен и на телефоне: неудобно было кадрирование, а не выбор, и кадрирование давно
 * работает пальцем; телефон же — ровно то место, где лежат все фотографии человека.
 */
function ProfileCard({ preferences, change }: { preferences: Preferences; change: Change }) {
  const { t } = useTranslation();
  const flash = useRowFlash('profile-avatar');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Выбранная картинка до того, как выбран кадр: пока она здесь, открыто окно кадрирования.
  const [chosen, setChosen] = useState<ImageBitmap | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const forget = () => {
    chosen?.close();
    setChosen(null);
  };
  /** Поставить картинку и сказать правду о том, чем это кончилось. */
  const apply = async (avatar: string) => {
    const previous = preferences.avatar;
    setError('');
    setBusy(true);
    try {
      await change({ avatar });
    } catch (problem) {
      await change({ avatar: previous }).catch(() => {});
      setError(
        failureText(
          problem,
          'profile',
          t(($) => $.settings.profile.refused),
        ),
      );
    } finally {
      setBusy(false);
    }
  };
  const pick = () => file.current?.click();
  const name = preferences.name.trim();
  return (
    <div className="profile-card" id={rowDomId('profile-avatar')} data-flash={flash || undefined}>
      <div className="profile-card__top">
        {/* Сам кружок — тоже «выбрать картинку»: так меняют фото у Discord и Телеграма. */}
        <button
          type="button"
          className="profile-card__avatar"
          disabled={busy}
          aria-label={t(($) => $.settings.profile.pickLabel)}
          onClick={pick}
        >
          <Avatar name={name || t(($) => $.settings.you)} src={preferences.avatar || null} />
          <span className="profile-card__badge" aria-hidden="true">
            <Camera />
          </span>
        </button>
        <div className="profile-card__text">
          <span className="profile-card__name" data-empty={!name || undefined}>
            {name || t(($) => $.settings.profile.namePlaceholder)}
          </span>
          <span className="profile-card__hint">{rowText(t, 'profile-avatar').hint}</span>
          <div className="profile-card__actions">
            <Button size="sm" icon={<ImageUp />} loading={busy} onClick={pick}>
              {preferences.avatar ? t(($) => $.settings.profile.replace) : t(($) => $.settings.profile.pick)}
            </Button>
            {preferences.avatar && (
              <Button
                size="sm"
                variant="quiet"
                icon={<Trash2 />}
                disabled={busy}
                onClick={() => void apply('')}
              >
                {t(($) => $.settings.profile.remove)}
              </Button>
            )}
          </div>
        </div>
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          aria-label={t(($) => $.settings.profile.pickLabel)}
          onChange={async (e) => {
            const picked = e.target.files?.[0];
            e.target.value = '';
            if (!picked) return;
            setBusy(true);
            setError('');
            try {
              // Кадр выбирается после чтения файла, а не вместо него: в кружок попадёт то, что
              // человек увидит в рамке, а не то, что оказалось в середине снимка.
              setChosen(await openPicture(picked));
            } catch (problem) {
              setError(
                failureText(
                  problem,
                  'profile',
                  t(($) => $.avatar.errors.unreadable),
                ),
              );
            } finally {
              setBusy(false);
            }
          }}
        />
      </div>
      {error && (
        <p className="setting-note" data-tone="danger" role="alert">
          {error}
        </p>
      )}
      {chosen && (
        <AvatarCropper
          bitmap={chosen}
          onCancel={forget}
          onSave={(avatar) => {
            void apply(avatar);
            forget();
          }}
        />
      )}
    </div>
  );
}

/**
 * «Профиль» устройства: учётной записи Cord нет, имя и картинка живут здесь. Под карточкой — вход через Telegram
 * (шаг 6): «Войти через Telegram» или «Вы вошли как …» и «Выйти» (только на сайте; во встрече — без кнопки входа).
 *
 * Сверху — карточка (R140): крупный кружок, имя так, как его видят во встрече, и «Выбрать
 * картинку» рядом; ниже — поле имени обычной строкой. Поля те же, что и прежде, — переделан вид:
 * прежде кружок 40 px стоял в правом столбце строки и упирался в волосок соседней.
 *
 * `avatar: false` — Mini App Telegram: встреча беседы картинку устройства не шлёт, и карточки с ней нет.
 */
export function ProfileSection({
  preferences,
  change,
  avatar = true,
  inMeeting = false,
}: {
  preferences: Preferences;
  change: Change;
  avatar?: boolean;
  inMeeting?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <SettingGroup title={t(($) => $.settings.profile.about)}>
      {avatar && <ProfileCard preferences={preferences} change={change} />}
      {avatar && <ProfileAccountLine inMeeting={inMeeting} />}
      <SettingRow id="profile-name" stack>
        {(a11y) => (
          <input
            className="ui-input setting-text"
            {...a11y}
            maxLength={40}
            value={preferences.name}
            autoComplete="nickname"
            placeholder={t(($) => $.settings.profile.namePlaceholder)}
            onChange={(e) => void change({ name: e.target.value })}
          />
        )}
      </SettingRow>
    </SettingGroup>
  );
}
