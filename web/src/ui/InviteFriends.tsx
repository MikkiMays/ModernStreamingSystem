import { useState } from 'react';
import { Check, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../core/failure';
import type { Meeting } from '../core/meeting';
import { encrypted } from '../core/meeting-encryption';
import { stageOccupant, type StageKind } from '../core/stage-view';
import { TelegramLinkApi, type InviteKind } from '../core/telegram-link';
import { Button } from './kit';
import { useStore } from './primitives';
import './invite-friends.css';

/** Приглашение — по тому, что сейчас на сцене; сцена свободна — просто разговор. */
export function inviteKind(occupant: { kind: StageKind } | null): InviteKind {
  return occupant?.kind ?? 'talk';
}

/** Встреча привязана к беседе Telegram: войти в неё можно только из беседы, туда и зовём. */
export function invitesToChat(meeting: Pick<Meeting, 'telegram'>, titleLocked?: boolean | null): boolean {
  return meeting.telegram || titleLocked === true;
}

/**
 * «Позвать в беседу»: какую карточку Cord опубликует и кнопка. Вид карточки человек не выбирает — она та, чем заняты
 * во встрече сейчас. Прошлое приглашение служба снимает сама, предел частоты — у неё же.
 */
export function InviteFriends({ meeting }: { meeting: Meeting }) {
  const { t, i18n } = useTranslation();
  const snapshot = useStore(meeting.snapshot);
  const kind = inviteKind(stageOccupant(snapshot, false));
  const [state, setState] = useState<'ready' | 'sending' | 'sent'>('ready');
  const [error, setError] = useState('');
  const language = i18n.resolvedLanguage === 'ru' ? 'ru' : 'en';
  const publish = async () => {
    setState('sending');
    setError('');
    try {
      await new TelegramLinkApi(meeting.admission.roomId, meeting.admission.credential).invite(kind);
      setState('sent');
    } catch (failure) {
      setError(failureText(failure, 'invite'));
      setState('ready');
    }
  };
  return (
    <div className="invite-friends">
      <img
        className="invite-friends__card"
        src={`/invites/${kind}-${language}.webp`}
        width={880}
        height={495}
        alt={t(($) => $.invite.friends.card)}
      />
      <Button
        variant="primary"
        full
        icon={state === 'sent' ? <Check /> : <Send />}
        disabled={state !== 'ready'}
        onClick={() => void publish()}
      >
        {state === 'sent' ? t(($) => $.invite.friends.sent) : t(($) => $.invite.friends.publish)}
      </Button>
      {encrypted(meeting.admission) && (
        <p className="invite-friends__note">{t(($) => $.invite.friends.encrypted)}</p>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </div>
  );
}
