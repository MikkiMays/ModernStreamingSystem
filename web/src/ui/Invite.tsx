import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Link, RefreshCw, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Meeting } from '../core/meeting';
import { shareLink } from '../core/meeting-mode';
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
  /** Адрес ядра: «Поделиться в Telegram» отдаёт его чужому сайту, и секрета встречи в нём быть не должно (Р-192). */
  const address = invitation ?? (snapshot.code ? `${location.origin}/join/${snapshot.code}` : null);
  const link = shareLink(address, meeting.admission.roomId);
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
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
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t(($) => $.invite.dialog.title)}
      description={t(($) => $.invite.dialog.description)}
    >
      {snapshot.code && (
        <div className="invite-code">
          <span>{t(($) => $.invite.dialog.code)}</span>
          <strong>{formatCode(snapshot.code)}</strong>
          <small>{t(($) => $.invite.dialog.codeHint)}</small>
        </div>
      )}
      {address && link ? (
        <>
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
          <a
            className="button secondary full"
            href={`https://t.me/share/url?url=${encodeURIComponent(address)}&text=${encodeURIComponent(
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
        <p className="muted">
          {owner ? t(($) => $.invite.dialog.create) : t(($) => $.invite.dialog.askOwner)}
        </p>
      )}
      {owner && (
        <button
          className="button ghost full"
          onClick={async () => {
            try {
              if (invitation) await meeting.command('invite.revoke');
              await meeting.command('invite.create');
              setCopied(false);
            } catch (e) {
              setError(failureText(e, 'invite'));
            }
          }}
        >
          <RefreshCw size={20} />
          {invitation ? t(($) => $.invite.dialog.renew) : t(($) => $.invite.dialog.createButton)}
        </button>
      )}
      <p className="form-footnote">
        {t(($) => $.invite.dialog.validity)}
        <br />
        {t(($) => $.invite.dialog.ownerRights)}
      </p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </Modal>
  );
}
