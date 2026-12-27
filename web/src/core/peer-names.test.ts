import { describe, expect, it } from 'vitest';
import type { Admission, Participant, Snapshot } from '../api/types';
import type { EncryptionState } from './meeting-encryption';
import { noteName } from './meeting-mode';
import { namesIn, namesOf, renamer, told } from './peer-names';
import { Store } from './store';

/*
  Имена зашифрованной встречи, где пометке «имя сообщил сервер» места нет (Р-199): имя из карточки, а до неё —
  «Участник». Сервер здесь зовёт каждого не так, как он назвался сам: чьё слово показано, видно сразу.
*/
const ROOM = 'room';
const CARDS: Record<string, string> = { anna: 'Аня', boris: 'Боря', namesake: 'Аня' };
const people = [
  { id: 'me', name: 'Я', status: 'CONNECTED' },
  { id: 'anna', name: 'S-Анна', status: 'CONNECTED' },
  { id: 'boris', name: 'S-Борис', status: 'CONNECTED' },
  { id: 'new', name: 'S-Новый', status: 'JOINING' },
  { id: 'bot', name: 'Музыка', status: 'CONNECTED', service: 'music' },
] as Participant[];
const peer: EncryptionState['peer'] = (id) => (CARDS[id] ? { name: CARDS[id]!, linked: true } : null);
const meeting = (
  { e2ee, participants = people, ...room }: Record<string, unknown> & { participants?: unknown } = {
    e2ee: 1,
  },
  state: Pick<EncryptionState, 'peer'> | null = { peer },
) => {
  const snapshot = { participants, e2ee, ...room } as unknown as Snapshot;
  return {
    admission: { roomId: ROOM, participantId: 'me', snapshot } as Admission,
    snapshot: new Store(snapshot),
    encryption: new Store(state as EncryptionState | null),
  };
};
const sealed = (room = {}, state?: Pick<EncryptionState, 'peer'> | null) =>
  meeting({ e2ee: 1, ...room }, state);

describe('участники', () => {
  it('открытая встреча — тот же самый снимок и то же самое всё остальное', () => {
    const it = meeting({});
    const names = namesOf(it);
    expect(names.room(it.snapshot.get())).toBe(it.snapshot.get());
    const game = { name: 'S-Анна' };
    expect(names.rename(game)).toBe(game);
  });

  it('карточка есть — имя из неё, нет — «Участник», служебный — тоже; своё — как есть; слово сервера — рядом', () => {
    const it = sealed();
    const shown = namesOf(it).room(it.snapshot.get()).participants;
    expect(shown.map(({ name }) => name)).toEqual(['Я', 'Аня', 'Боря', 'Участник', 'Участник']);
    expect(shown.map(told)).toEqual(people.map(({ name }) => name));
    expect(it.snapshot.get().participants).toEqual(people);
  });

  it('связки ещё нет — «Участник» все, кроме себя', () => {
    const it = sealed({}, null);
    const shown = namesOf(it).room(it.snapshot.get()).participants;
    expect(shown.map(({ name }) => name)).toEqual(['Я', ...Array<string>(4).fill('Участник')]);
  });

  it('себя зовут так, как человек набрал при входе, а не как назвал сервер', () => {
    const it = sealed({}, null);
    noteName(ROOM, ' Гоша\u202e ');
    expect(namesOf(it).room(it.snapshot.get()).participants[0]).toMatchObject({ name: 'Гоша', said: 'Я' });
    expect(namesOf(it).rename([{ memberId: 'me', name: 'Мама' }, { addedBy: 'Я' }])).toEqual([
      { memberId: 'me', name: 'Гоша' },
      { addedBy: 'Гоша' },
    ]);
    // Имя дала служба Telegram: набранного нет, и своё имя — по-прежнему слово сервера.
    noteName(ROOM, null);
    expect(namesOf(it).room(it.snapshot.get()).participants[0]!.name).toBe('Я');
  });

  it('строка, которую сервер назвал служебной, имени не получает нигде: ни за столом, ни в очереди музыки', () => {
    const said = { seats: [{ memberId: 'bot', name: 'Музыка' }], queue: [{ addedBy: 'Музыка' }] };
    expect(namesOf(sealed()).rename(said)).toEqual({
      seats: [{ memberId: 'bot', name: 'Участник' }],
      queue: [{ addedBy: 'Участник' }],
    });
  });

  it('имя в карточке пустое на вид — «Участник»', () => {
    const it = sealed({}, { peer: () => ({ name: '\u2800', linked: true }) });
    expect(namesOf(it).room(it.snapshot.get()).participants[1]!.name).toBe('Участник');
  });

  it('гость беседы: кто пригласил — его именем, а не назвать — не сказано', () => {
    const invited = (invitedBy: string) => [{ ...people[1], via: 'guest', invitedBy }, people[2]];
    const by = (name: string) => {
      const it = sealed({ participants: invited(name) });
      return namesOf(it).room(it.snapshot.get()).participants[0]!.invitedBy;
    };
    expect([by('S-Борис'), by('Кто-то')]).toEqual(['Боря', null]);
  });
});

describe('игры: их ведёт сервер, и имена в них — его слова', () => {
  const rename = <T>(value: T, participants: unknown = people) =>
    namesOf(sealed({ participants })).rename(value);

  it('место, ход, автор — по номеру участника; кого во встрече уже нет — «Участник»', () => {
    const table = {
      seats: [
        { index: 0, memberId: 'anna', name: 'S-Борис', handName: 'Пара' },
        { index: 1, memberId: 'gone', name: 'S-Ушёл' },
        { index: 2, memberId: null, name: '' },
        { index: 3, memberId: 'me', name: 'S-Я' },
      ],
      modeName: 'Обычный',
      albums: [
        {
          ownerId: 'boris',
          ownerName: 'x',
          entries: [{ authorId: 'anna', authorName: 'y', text: 'S-Анна' }],
        },
      ],
    };
    expect(rename(table)).toEqual({
      seats: [
        { index: 0, memberId: 'anna', name: 'Аня', handName: 'Пара' },
        { index: 1, memberId: 'gone', name: 'Участник' },
        { index: 2, memberId: null, name: '' },
        { index: 3, memberId: 'me', name: 'Я' },
      ],
      modeName: 'Обычный',
      // Слова игрока — не имя: их не трогают, что бы в них ни было.
      albums: [
        {
          ownerId: 'boris',
          ownerName: 'Боря',
          entries: [{ authorId: 'anna', authorName: 'Аня', text: 'S-Анна' }],
        },
      ],
    });
  });

  it('номера нет — по имени, которым участника назвал сервер', () => {
    const over = {
      result: { foolName: 'S-Анна', foolSeat: 0, places: ['S-Борис', 'S-Ушёл'] },
      players: [{ name: 'S-Борис', place: 1 }, { name: 'Я' }],
      highlights: [{ id: 'pot', title: 'Банк', name: 'S-Анна', value: '200' }],
      tournament: 'Сит-энд-гоу',
    };
    expect(rename(over)).toEqual({
      result: { foolName: 'Аня', foolSeat: 0, places: ['Боря', 'Участник'] },
      players: [{ name: 'Боря', place: 1 }, { name: 'Я' }],
      highlights: [{ id: 'pot', title: 'Банк', name: 'Аня', value: '200' }],
      tournament: 'Сит-энд-гоу',
    });
  });

  it('одно имя сервера у двоих: зовутся одинаково — оно, по-разному — не угадываем', () => {
    const two = (id: string) => [
      { ...people[1], name: 'S' },
      { ...people[2], id, name: 'S' },
    ];
    expect(rename({ name: 'S' }, two('namesake'))).toEqual({ name: 'Аня' });
    expect(rename({ name: 'S' }, two('boris'))).toEqual({ name: 'Участник' });
    expect(rename({ name: 'S' }, two('new'))).toEqual({ name: 'Участник' });
  });

  it('журнал стола: имя — и в самой фразе ядра', () => {
    const log = [
      { at: 1, kind: 'sit', seat: 0, name: 'S-Анна', text: 'S-Анна садится за стол' },
      { at: 2, kind: 'street', seat: -1, name: '', text: 'Флоп' },
      { at: 3, kind: 'stand', seat: 1, name: 'S-Ушёл', text: 'S-Ушёл выходит из игры' },
    ];
    expect(rename({ log })).toEqual({
      log: [
        { ...log[0], name: 'Аня', text: 'Аня садится за стол' },
        log[1],
        { ...log[2], name: 'Участник', text: 'Участник выходит из игры' },
      ],
    });
  });

  describe('запись шахматной партии: её человек сохранит файлом', () => {
    const pgn = (white: string, black: string) =>
      `[Event "Cord"]\n[Round "-"]\n[White "${white}"]\n[Black "${black}"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n`;
    const seat = (memberId: string, name: string) => ({ memberId, name, away: false });

    it('игроки — теми же именами, что на доске; остальное — знак в знак', () => {
      const chess = {
        ...{ white: seat('anna', 'S-Анна'), black: seat('gone', 'S-Ушёл') },
        pgn: pgn('S-Анна', 'S-Ушёл'),
      };
      expect(rename(chess).pgn).toBe(pgn('Аня', 'Участник'));
    });

    it('одно имя сервера у обоих — различает место; место уже занял другой — не выдаётся за игравшего', () => {
      const twins = { white: seat('anna', 'S'), black: seat('boris', 'S'), pgn: pgn('S', 'S') };
      const people = [
        { id: 'anna', name: 'S' },
        { id: 'boris', name: 'S' },
      ];
      expect(rename(twins, people).pgn).toBe(pgn('Аня', 'Боря'));
      const after = { white: seat('boris', 'S-Борис'), black: null, pgn: pgn('S-Анна', 'S-Ушёл') };
      expect(rename(after).pgn).toBe(pgn('Аня', 'Участник'));
    });

    it('кавычки и черта — по правилам записи, строку имя не рвёт; за пустым местом — «?», как у ядра', () => {
      const odd: Record<string, string> = { anna: 'Аня "Т$&" \\\n[Black "x"]' };
      const people = [{ id: 'anna', name: 'S "1" \\' }];
      const it = sealed({ participants: people }, { peer: (id) => ({ name: odd[id]!, linked: true }) });
      const chess = { white: null, black: null, pgn: pgn('S \\"1\\" \\\\', '?') };
      expect(namesOf(it).rename(chess).pgn).toBe(pgn('Аня \\"Т$&\\" \\\\ [Black \\"x\\"]', '?'));
    });
  });

  it('где имён нет, предмет остаётся тем же: рисунок и колода заново не рисуются', () => {
    const strokes = [{ points: [1, 2, 3] }];
    const table = { seats: [{ memberId: 'anna', name: 'S-Анна' }], strokes };
    const shown = rename(table);
    expect(shown).not.toBe(table);
    expect(shown.strokes).toBe(strokes);
    expect(rename(strokes)).toBe(strokes);
  });

  it('снимок целиком: имена и у участников, и в игре; остальное — прежнее', () => {
    const durak = { seats: [{ memberId: 'anna', name: 'S-Анна' }] };
    const it = sealed({ durak, poker: null, title: 'S-Анна', code: '1', watch: { title: 'S-Борис' } });
    expect(namesOf(it).room(it.snapshot.get())).toMatchObject({
      durak: { seats: [{ name: 'Аня' }] },
      ...{ poker: null, title: 'S-Анна', code: '1', watch: { title: 'S-Борис' } },
    });
  });
});

it('справочник — простые данные: по нему видно, те же ли имена, что и были', () => {
  const known = namesIn(people, { id: 'me', typed: null }, { peer });
  const again = JSON.parse(JSON.stringify(known)) as typeof known;
  expect(again).toEqual(known);
  expect(
    renamer(again, 'Guest').rename([
      { memberId: 'anna', name: 'S' },
      { memberId: 'new', name: 'S' },
    ]),
  ).toEqual([
    { memberId: 'anna', name: 'Аня' },
    { memberId: 'new', name: 'Guest' },
  ]);
});
