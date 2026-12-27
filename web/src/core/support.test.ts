import { describe, expect, it } from 'vitest';
import {
  browserName,
  callReportText,
  diagnosticsText,
  noteError,
  problemReport,
  recentErrors,
  reportProblem,
  systemName,
  ticket,
  ticketProblem,
} from './support';

const CHROME_WIN =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const EDGE =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';

describe('support form', () => {
  it('refuses a message too short to act on', () => {
    expect(ticketProblem('  ой  ')).toBe('tooShort');
    expect(ticketProblem('Не слышно собеседника')).toBeNull();
    expect(ticketProblem('x'.repeat(4001))).toBe('tooLong');
  });

  it('sends diagnostics only with consent, and no empty contact', () => {
    expect(ticket('camera', ' Камера чёрная ', '  ', false, 'cord: 1')).toEqual({
      topic: 'camera',
      message: 'Камера чёрная',
      contact: null,
      diagnostics: null,
      consent: false,
    });
    expect(ticket('other', 'Текст обращения', ' @me ', true, 'cord: 1')).toMatchObject({
      contact: '@me',
      diagnostics: 'cord: 1',
      consent: true,
    });
  });
});

describe('problem report (R79)', () => {
  it('needs something marked, not a sentence', () => {
    expect(reportProblem([], 'Всё плохо, очень плохо')).toBe('noIssues');
    expect(reportProblem(['sound'], '')).toBeNull();
    expect(reportProblem(['sound'], 'x'.repeat(4001))).toBe('tooLong');
  });

  it('goes as the «report» topic with issues in list order and the report only with consent', () => {
    expect(problemReport(['music', 'sound'], '  ', '', false, 'call: 1 s')).toEqual({
      topic: 'report',
      message: '',
      contact: null,
      diagnostics: null,
      consent: false,
      issues: ['sound', 'music'],
    });
    expect(problemReport(['other'], 'С утра', '@me', true, 'call: 1 s')).toMatchObject({
      diagnostics: 'call: 1 s',
      consent: true,
    });
  });

  it('a call report is numbers and enum words only', () => {
    expect(
      callReportText({
        seconds: 312,
        rttMs: 57,
        lossPercent: 0.2,
        jitterMs: null,
        bitrateKbps: 160,
        freezes: 1,
        freezeSeconds: 2,
        lossySeconds: 0,
        path: 'relay-tcp',
        codec: null,
        publishCodec: 'h265',
      }).split('\n'),
    ).toEqual([
      'call: 312 s',
      'path: relay-tcp',
      'rtt: 57 ms',
      'loss: 0.2 %',
      'jitter: n/a',
      'bitrate: 160 kbps',
      'lossy: 0 s',
      'freezes: 1 (2 s)',
      'codec: n/a',
      'publish codec: h265',
    ]);
    expect(callReportText(null)).toBe('call: none');
  });
});

describe('diagnostics', () => {
  it('names the browser and the system without guessing versions it cannot know', () => {
    expect(browserName(CHROME_WIN)).toBe('Chrome 141');
    expect(browserName(EDGE)).toBe('Edge 141');
    expect(browserName(IPHONE)).toBe('Safari 18');
    expect(systemName(CHROME_WIN)).toBe('Windows');
    expect(systemName(IPHONE)).toBe('iOS');
    expect(systemName(ANDROID)).toBe('Android');
  });

  it('is exactly what the preview shows: client, browser, system and recent errors', () => {
    const text = diagnosticsText(
      { userAgent: ANDROID, language: 'ru-RU', screen: '412×915 @2.6x', network: '4g', desktop: undefined },
      ['20:01:02 403 PROOF_INVALID'],
    );
    expect(text.split('\n')).toEqual([
      // Только версия: коммит человеку не показываем — он видит этот текст в «Что будет отправлено».
      expect.stringMatching(/^cord: \d+\.\d+\.\d+$/),
      'client: web',
      'browser: Chrome 141',
      'os: Android',
      'language: ru-RU',
      'screen: 412×915 @2.6x',
      'network: 4g',
      'errors:',
      '  20:01:02 403 PROOF_INVALID',
    ]);
    expect(
      diagnosticsText({ userAgent: CHROME_WIN, language: 'ru', screen: 's', desktop: '1.0.0' }, []),
    ).toContain('client: windows 1.0.0\n');
  });

  it('keeps ten recent errors without addresses', () => {
    for (let i = 0; i < 12; i++) noteError(`failed https://meet.example.com/api/v1/rooms/${i} #${i}`);
    const log = recentErrors();
    expect(log).toHaveLength(10);
    expect(log.at(-1)).toMatch(/failed … #11$/);
    expect(log.join('\n')).not.toContain('example.com');
  });

  describe('приглашение и секрет ссылки в недавние ошибки не ложатся', () => {
    const INVITE = 'i'.repeat(43);
    const SECRET = 'S3cretOfTheLink_-0123A';
    const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
    const tail = `cord.example/join/${ROOM}#invite=${INVITE}&k=${SECRET}`;
    /** Что осталось от текста — без времени в начале строки. */
    const kept = (text: string) => {
      noteError(text);
      return recentErrors().at(-1)!.slice('00:00:00 '.length);
    };
    const parts = [SECRET, SECRET.slice(-8), INVITE, INVITE.slice(-8), ROOM, 'kg=7'];

    it.each([
      ['Firefox', `URL constructor: https:// ${tail} is not a valid URL.`],
      ['WebKit', `"https:// ${tail}" cannot be parsed as a URL.`],
      ['без схемы', `URL constructor: ${tail} is not a valid URL.`],
      ['по форме', `Failed to open https://${tail}&kg=7`],
      [
        'пробел в приглашении',
        `x https://cord.example/join/${ROOM}#invite=iii ${INVITE.slice(3)}&k=${SECRET}`,
      ],
      ['пробел в секрете', `x https://cord.example/#k=S3cret ${SECRET.slice(6)}&kg=7`],
      ['перенос строки в секрете', `x https://cord.example/#k=S3cret\n${SECRET.slice(6)}`],
      ['только фрагмент', `x #invite=${INVITE}&k=${SECRET}`],
      ['секрет первым', `x #k=${SECRET}&kg=7&invite=${INVITE}`],
      ['знаком вопроса и с пробелами', `x ? k = ${SECRET} & kg=7`],
      ['процентами', `x cord.example%2Fjoin%2F${ROOM}%23invite%3D${INVITE}%26k%3D${SECRET}`],
      ['заглавными', `x HTTPS:// CORD.EXAMPLE/JOIN/1#INVITE=${INVITE}&K=${SECRET}`],
    ])('%s', (_, text) => {
      const line = kept(text);
      for (const part of parts) expect(line).not.toContain(part);
      expect(line).toContain('…');
    });

    it('обычных строк правило не трогает', () => {
      for (const line of [
        '409 ROOM_FULL POST /rooms/:id/join',
        '429 RATE_LIMITED POST /rooms/join-by-code',
        'app bug TypeError: x is undefined (kind=1, k=2)',
        'cinema other Error: tracks=2&key=3 #4',
      ])
        expect(kept(line)).toBe(line);
    });
  });
});
