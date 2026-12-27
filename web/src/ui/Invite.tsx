import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Link, RefreshCw, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Meeting } from '../core/meeting';
import { encrypted } from '../core/meeting-encryption';
import { inviteLink } from '../core/invite-copy';
import { secretFor } from '../core/meeting-mode';
import { allowed } from '../core/permissions';
import { InviteFriends, invitesToChat } from './InviteFriends';
import { Modal, useStore } from './primitives';
import { formatCode } from './Home';
import { failureText } from '../core/failure';
import { noteInvite } from '../core/insight';

export function Invite({
  meeting,
  open,
  onOpenChange,
}: {
  meeting: Meeting;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const invitation = useStore(meeting.invite);
  const snapshot = useStore(meeting.snapshot);
  const { roomId } = meeting.admission;
  /*
    Шифрованная встреча (Р-196): ссылкой зовётся только ссылка с секретом проверки. У создавшего это приглашение, у
    остальных, кто секрет знает, — вход по коду с ним же. Без секрета та и другая выглядели бы проверенными, а впускать
    пришедших пришлось бы вручную.
  */
  const secured = encrypted(meeting.admission);
  const verified = secured && secretFor(roomId) !== null;
  const link = secured && !verified ? null : inviteLink({ roomId, inviteUrl: invitation, snapshot });
  /** Показано приглашение, а не вход по коду. */
  const invited = !!link && !!invitation && link.startsWith(invitation);
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  /** Приглашение отозвано, а новой ссылки на экране нет: иначе нажатие выглядело бы пустым. */
  const [revoked, setRevoked] = useState(false);
  const toChat = invitesToChat(meeting, snapshot.titleLocked);
  const owner = allowed(snapshot, meeting.admission.participantId, 'invite.manage');
  useEffect(() => {
    let active = true;
    setQr('');
    /*
      Рисунком, а не растром: PNG в 256 px на телефоне с плотностью 2–3 растягивался вдвое и мылился
      (аудит чёткости E15-B на 360), а камера читает код по резким краям модулей. SVG чёткий при
      любой плотности экрана и масштабе.
    */
    if (link)
      void QRCode.toString(link, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }).then((svg) => {
        if (active) setQr(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      });
    return () => {
      active = false;
    };
  }, [link]);
  /*
    Встречу беседы код и ссылка не открывают: вместо них — приглашение, которое Cord публикует в самой беседе.
  */
  if (toChat)
    return (
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        title={t(($) => $.invite.friends.title)}
        description={t(($) => $.invite.friends.description, { chat: snapshot.title })}
      >
        {open && <InviteFriends meeting={meeting} />}
      </Modal>
    );
  const code = snapshot.code && (
    <div className="invite-code">
      <span>{t(($) => $.invite.dialog.code)}</span>
      <strong>{formatCode(snapshot.code)}</strong>
      {secured ? (
        <small className="invite-code__hint">{t(($) => $.invite.dialog.encrypted.code)}</small>
      ) : (
        <small>{t(($) => $.invite.dialog.codeHint)}</small>
      )}
    </div>
  );
  const missing = owner ? t(($) => $.invite.dialog.create) : t(($) => $.invite.dialog.askOwner);
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t(($) => $.invite.dialog.title)}
      // Ссылки с секретом нет — вместо слов о QR сказано, почему и что делать.
      description={
        !secured || link
          ? t(($) => $.invite.dialog.description)
          : verified
            ? missing
            : t(($) => $.invite.dialog.encrypted.none)
      }
    >
      {!secured && code}
      {link ? (
        <>
          {secured && <p className="invite-note">{t(($) => $.invite.dialog.encrypted.link)}</p>}
          <div className="invite-qr">
            {qr && <img src={qr} width={232} height={232} alt={t(($) => $.invite.dialog.qr)} />}
          </div>
          <div className="invite-link">
            <Link size={16} />
            <input
              aria-label={t(($) => $.invite.dialog.link)}
              value={link}
              readOnly
              onFocus={(e) => e.target.select()}
            />
          </div>
          <button
            className="button primary full"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(link);
                noteInvite('copy');
                setCopied(true);
              } catch {
                setError(t(($) => $.invite.dialog.copyManually));
              }
            }}
          >
            {copied ? <Check size={20} /> : <Copy size={20} />}{' '}
            {copied ? t(($) => $.invite.dialog.copied) : t(($) => $.invite.dialog.copy)}
          </button>
          {/* Окно Telegram открывает само устройство, сервер Cord этого адреса не видит: ссылка — целиком (Р-196). */}
          <a
            className="button secondary full"
            href={`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(
              t(($) => $.invite.friends.shareText, { title: snapshot.title }),
            )}`}
            target="_blank"
            rel="noreferrer"
            onClick={() => noteInvite('copy')}
          >
            <Send size={20} /> {t(($) => $.invite.friends.share)}
          </a>
        </>
      ) : (
        !secured && <p className="muted">{missing}</p>
      )}
      {/* Без секрета новое приглашение показать нельзя, но прежнее, если оно утекло, отзывают и отсюда. */}
      {owner && (!secured || verified || invitation) && (
        <button
          className="button ghost full"
          onClick={async () => {
            try {
              if (invitation) await meeting.command('invite.revoke');
              await meeting.command('invite.create');
              setCopied(false);
              if (secured && !verified) {
                setRevoked(true);
                setError('');
              }
            } catch (e) {
              setError(failureText(e, 'invite'));
            }
          }}
        >
          <RefreshCw size={20} />
          {invitation ? t(($) => $.invite.dialog.renew) : t(($) => $.invite.dialog.createButton)}
        </button>
      )}
      {revoked && (
        <p role="status" className="invite-note">
          {t(($) => $.invite.dialog.encrypted.revoked)}
        </p>
      )}
      {secured && code}
      {/* Срок и права — о приглашении; вход по коду живёт, пока идёт встреча, и прав у него нет. */}
      {(!secured || invited) && (
        <p className="form-footnote">
          {t(($) => $.invite.dialog.validity)}
          <br />
          {t(($) => $.invite.dialog.ownerRights)}
        </p>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </Modal>
  );
}
