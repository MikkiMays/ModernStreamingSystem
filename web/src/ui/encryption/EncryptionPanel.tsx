import { EyeOff, KeyRound, Lock, ShieldCheck, ShieldQuestionMark } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { EncryptionState, EncryptionView } from '../../core/meeting-encryption';
import { shownName } from '../../core/participant-name';
import { Button } from '../kit';
import { AdmitButton } from './AdmitButton';
import type { Moments } from './desk';
import { CardFace, CardName, cardName, named, Parted, Phrase, type Named } from './names';
import { useSteady } from './steady';
import { panelOf, type PanelView } from './view';

/** Что сервер видит и в зашифрованной встрече. */
const SEEN = ['people', 'name', 'chat', 'media', 'games', 'traffic'] as const;

/**
 * Панель «Шифрование»: кто получает мой ключ, кто нет, и что сервер видит всё равно. Разделы идут подряд, без
 * сворачивания: «Сервер Cord видит» не прячется за нажатием.
 */
export function EncryptionPanel({
  state,
  moments,
  people,
  chat = false,
  onAdmit,
  onPeople,
}: {
  state: EncryptionState;
  moments: Moments;
  /** Участники в порядке списка и их имена со слов сервера. */
  people: readonly Named[];
  /** Во встрече есть чат: он шифруется вместе с голосом. */
  chat?: boolean;
  onAdmit: (id: string) => void;
  /** «Все участники»: вкладка панели встречи. */
  onPeople: () => void;
}) {
  const { t } = useTranslation();
  const panel = panelOf(
    state,
    moments.elapsed,
    people.map(({ id }) => id),
  );
  if (!panel) return null;
  const peer = (id: string) => ({
    state,
    moments,
    id,
    name: people.find((person) => person.id === id)?.name ?? '',
  });
  const level = (linked: boolean) =>
    linked ? (
      <span className="encryption-panel__level">
        {t(($) => $.encryption.trust.link)}
        <ShieldCheck aria-hidden="true" />
      </span>
    ) : (
      <span className="encryption-panel__level" data-tone={panel.alarming ? 'warning' : undefined}>
        {t(($) => $.encryption.trust.unchecked)}
        <ShieldQuestionMark aria-hidden="true" />
      </span>
    );

  return (
    <div className="encryption-panel">
      {panel.hidden.length > 0 && (
        <Section
          title={t(($) => $.encryption.tile.hidden)}
          icon={<EyeOff aria-hidden="true" />}
          tone="warning"
        >
          <ul className="encryption-panel__facts">
            {panel.hidden.map((warning) => (
              <li key={`${warning.sender} ${warning.hid}`}>
                <HiddenReason warning={warning} sender={named(t, peer(warning.sender))} />
              </li>
            ))}
            {panel.hiddenMore > 0 && <li>{t(($) => $.encryption.hidden.others, { n: panel.hiddenMore })}</li>}
          </ul>
        </Section>
      )}

      {[...new Set(panel.renewing.map(({ sender }) => sender))].map((id) => {
        const sender = named(t, peer(id));
        return (
          <Section
            key={id}
            title={
              <Phrase text={(slots) => t(($) => $.encryption.renewing.title, slots)} parts={{ sender }} />
            }
            icon={<KeyRound aria-hidden="true" />}
          >
            <ul className="encryption-panel__facts">
              {panel.renewing
                .filter((warning) => warning.sender === id)
                .map(({ hid, name }) => (
                  <li key={hid}>
                    <Parted sender={sender} name={name} />
                  </li>
                ))}
            </ul>
          </Section>
        );
      })}

      <div className="encryption-panel__section encryption-panel__state">
        {panel.kind === 'nokey' ? <KeyRound aria-hidden="true" /> : <Lock aria-hidden="true" />}
        <div>
          {panel.kind === 'nokey' ? (
            <>
              <h3>{t(($) => $.encryption.nokey.title)}</h3>
              <p>{t(($) => $.encryption.nokey.text)}</p>
              <Button size="sm" onClick={() => state.rejoin()}>
                {t(($) => $.encryption.nokey.action)}
              </Button>
            </>
          ) : panel.kind === 'settling' ? (
            <h3>{t(($) => $.encryption.mark.settling)}</h3>
          ) : panel.kind === 'asking' ? (
            <h3>
              {panel.hear ? t(($) => $.encryption.panel.askingHeard) : t(($) => $.encryption.panel.asking)}
            </h3>
          ) : (
            <>
              <h3>{t(($) => $.encryption.panel.on.title)}</h3>
              <p>{chat ? t(($) => $.encryption.panel.on.withChat) : t(($) => $.encryption.panel.on.text)}</p>
            </>
          )}
        </div>
      </div>

      {(panel.hear || panel.deaf.length > 0 || panel.note) && (
        <div className="encryption-panel__section">
          {panel.hear && (
            <Section title={t(($) => $.encryption.panel.hear.title)} count={panel.hear.count} nested>
              {panel.hear.rows.length > 0 ? (
                <ul className="encryption-panel__people">
                  {panel.hear.rows.map(({ id, linked }) => (
                    <li key={id}>
                      <CardFace {...peer(id)} />
                      <CardName {...peer(id)} />
                      {level(linked)}
                    </li>
                  ))}
                </ul>
              ) : panel.hear.count === 0 ? (
                <p>{t(($) => $.encryption.panel.hear[panel.deaf.length ? 'none' : 'empty'])}</p>
              ) : null}
            </Section>
          )}
          {panel.deaf.length > 0 && (
            <Section title={t(($) => $.encryption.panel.deaf)} nested>
              <ul className="encryption-panel__people">
                {panel.deaf.map(({ id, reason }, place) => (
                  <DeafRow key={id} place={place} peer={peer(id)} reason={reason} onAdmit={onAdmit} />
                ))}
              </ul>
            </Section>
          )}
          {panel.all && (
            <Button size="sm" variant="quiet" className="encryption-panel__all" onClick={onPeople}>
              {t(($) => $.encryption.panel.all)}
            </Button>
          )}
          {panel.note && (
            <p className="encryption-panel__note">{t(($) => $.encryption.panel.note[panel.note!])}</p>
          )}
        </div>
      )}

      <Section title={t(($) => $.encryption.panel.server.title)}>
        <ul className="encryption-panel__facts">
          {SEEN.filter((fact) => chat || fact !== 'chat').map((fact) => (
            <li key={fact}>{t(($) => $.encryption.panel.server[fact])}</li>
          ))}
        </ul>
      </Section>

      <Section title={t(($) => $.encryption.panel.off.title)}>
        <ul className="encryption-panel__facts">
          {([chat ? 'files' : 'chat', 'board', 'preview'] as const).map((thing) => (
            <li key={thing}>{t(($) => $.encryption.panel.off[thing])}</li>
          ))}
        </ul>
      </Section>

      <div className="encryption-panel__section">
        {!state.telegram && <p>{t(($) => $.encryption.panel.link)}</p>}
        <p>{t(($) => $.encryption.panel.app.browser)}</p>
      </div>
    </div>
  );
}

/** Кто меня не слышит и почему; просящегося можно впустить отсюда. */
function DeafRow({
  place,
  peer,
  reason,
  onAdmit,
}: {
  place: number;
  peer: Named & { state: EncryptionState; moments: Moments };
  reason: PanelView['deaf'][number]['reason'];
  onAdmit: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [row, steady] = useSteady<HTMLLIElement>(place);
  const { id, moments } = peer;
  const failed = moments.failed.has(id);
  return (
    <li ref={row}>
      <CardFace {...peer} />
      <CardName {...peer} />
      <span className="encryption-panel__level" data-tone={failed ? 'warning' : undefined}>
        {failed ? t(($) => $.encryption.door.failed) : t(($) => $.encryption.reason[reason])}
      </span>
      {reason === 'asks' && (
        <AdmitButton
          id={id}
          name={cardName(t, peer)}
          moments={moments}
          steady={steady}
          size="sm"
          onAdmit={onAdmit}
        />
      )}
    </li>
  );
}

/** Раздел с заголовком; `nested` — внутри общего раздела, без своего волоска. */
function Section({
  title,
  count,
  icon,
  tone,
  nested = false,
  children,
}: {
  title: ReactNode;
  count?: number;
  icon?: ReactNode;
  tone?: 'warning';
  nested?: boolean;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section className={nested ? undefined : 'encryption-panel__section'} aria-labelledby={heading}>
      <div className="encryption-panel__heading" data-tone={tone}>
        {icon}
        <h3 id={heading}>{title}</h3>
        {count !== undefined && count > 0 && <span className="encryption-panel__count">{count}</span>}
      </div>
      {children}
    </section>
  );
}

/** Для кого ещё шифрует участник. Имя получателя — из карточки, которую прислал сам отправитель, а не сервер. */
function HiddenReason({
  warning,
  sender,
}: {
  warning: EncryptionView['warnings'][number];
  sender: ReturnType<typeof named>;
}) {
  const { t } = useTranslation();
  const name = { name: shownName(warning.name) ?? t(($) => $.encryption.name.empty) };
  return (
    <Phrase text={(slots) => t(($) => $.encryption.hidden[warning.reason], slots)} parts={{ sender, name }} />
  );
}
