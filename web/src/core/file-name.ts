import { t } from '../i18n';

/**
 * Имя файла в шифрованной встрече: ядру оно не видно, поэтому чистит его страница — и отправитель, и, заново, каждый
 * получатель: имя чужое. Правила — ядра (`Names.clean`, косая черта — подчёркиванием) и карточки, и сверх них всё, чего
 * глазами не видно. Одно и то же имя стоит в ленте, в кнопке и у сохранённого файла.
 */

/** Управляющее, невидимое, меняющее направление соседнего текста, разрывы строк и половины знаков. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const SPACES = /[\s\u2800]+/gu;
/** Их система отбрасывает при сохранении, и последним расширением стало бы другое. */
const TAIL = /[. ]+$/;
/** Длиннее имя файла не хранит ни одна система; расширение при этом остаётся. */
const NAME_MAX = 200;
const EXTENSION_MAX = 20;

export function fileName(given: string): string {
  const line = given
    .replace(/[\t\n\v\f\r]/g, ' ')
    .replace(HIDDEN, '')
    .normalize('NFC');
  const name = line.replace(SPACES, ' ').replace(/[\\/]/g, '_').trim().replace(TAIL, '');
  return shorter(name).replace(TAIL, '') || t(($) => $.encryption.chat.file.unnamed);
}

function shorter(name: string): string {
  if (name.length <= NAME_MAX) return name;
  const dot = name.lastIndexOf('.');
  const tail = dot > 0 && name.length - dot <= EXTENSION_MAX ? name.slice(dot) : '';
  // Знак из двух половин не режется.
  return name.slice(0, NAME_MAX - tail.length).replace(/[\ud800-\udbff]$/, '') + tail;
}

/** Расширения, с которыми файл запускает программу: тот же список, что у ядра (`AttachmentService.EXECUTABLE`). */
const EXECUTABLE = new Set(
  (
    'exe msi msix msixbundle appx appxbundle bat cmd com scr pif cpl ps1 psm1 vbs vbe js jse wsf wsh hta jar lnk url ' +
    'reg dll sys apk xapk aab iso img vhd vhdx dmg pkg app deb rpm sh run docm xlsm pptm zip rar 7z cab gz tgz tar xz bz2'
  ).split(' '),
);

/** Запускает ли файл с таким именем программу: решает последнее расширение. */
export function executable(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return (
    dot >= 0 &&
    EXECUTABLE.has(
      name
        .slice(dot + 1)
        .trim()
        .toLowerCase(),
    )
  );
}
