import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Word } from '@/types';
import { shuffle } from '@/lib/utils';

const memory = new Map<string, string>();
globalThis.localStorage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
} as Storage;
// The real sound manager needs a browser AudioContext
mock.module('@/lib/sound', () => ({
  soundManager: new Proxy({}, { get: () => () => {} }),
}));
const track = mock(() => {});
const sendTelemetry = mock(() => {});
mock.module('@/lib/analytics', () => ({ track }));
mock.module('@/lib/telemetry', () => ({ sendTelemetry }));
const { useGameStore } = await import('./useGameStore');

const words: Word[] = [
  { term: 'a', hint: '', difficulty: 1 },
  { term: 'b', hint: '', difficulty: 2 },
  { term: 'c', hint: '', difficulty: 3 },
];
const store = () => useGameStore.getState();

beforeEach(() => {
  track.mockClear();
  sendTelemetry.mockClear();
  store().resetGame();
  store().setTeamCount(2, { adjectives: ['Red'], nouns: ['Fox'] });
  store().startGame(words);
  store().startTurn();
});

describe('useGameStore', () => {
  test('setTeamCount terminates when there are fewer names than teams', () => {
    expect(store().teams).toHaveLength(2);
  });

  test('guessing every word scores difficulty and grants bonus time', () => {
    store().handleCorrect();
    store().handleCorrect();
    store().handleCorrect();
    expect(store().teams[0].score).toBe(6);
    expect(store().gameStatus).toBe('turn-summary');
    expect(store().turnEndReason).toBe('words-exhausted');
    expect(store().bonusTime).toBe(store().turnDuration);

    store().proceedToNextTurn();
    expect(store().round).toBe(2);
    expect(store().currentTeamIndex).toBe(0); // bonus turn keeps the same team
    expect(store().unseenWords).toHaveLength(3);
  });

  test('undo restores a guessed word and its points', () => {
    const word = store().currentWord!;
    store().handleCorrect();
    store().undoLastAction();
    expect(store().currentWord).toEqual(word);
    expect(store().teams[0].score).toBe(0);
    expect(store().totalUndos).toBe(1);
  });

  test('reopening the app mid-turn restores progress paused (#8)', async () => {
    store().handleCorrect();
    const { round, teams, unseenWords } = store();
    expect(store().isPaused).toBe(false);
    await useGameStore.persist.rehydrate();
    expect(store().gameStatus).toBe('playing');
    expect(store().isPaused).toBe('visibility');
    expect(store().round).toBe(round);
    expect(store().teams).toEqual(teams);
    expect(store().unseenWords).toEqual(unseenWords);

    store().resetGame(); // "End game" leaves nothing to resume
    expect(store().gameStatus).toBe('setup');
    expect(store().teams).toHaveLength(0);
  });

  test('undo with nothing to undo is a no-op', () => {
    store().undoLastAction();
    expect(store().totalUndos).toBe(0);
  });

  test('pass keeps every word in play', () => {
    store().handlePass();
    const inPlay = [store().currentWord!, ...store().unseenWords].map((w) => w.term).sort();
    expect(inPlay).toEqual(['a', 'b', 'c']);
    expect(store().totalPasses).toBe(1);
  });

  test('game ends after round 3', () => {
    for (let round = 1; round <= 3; round++) {
      while (store().currentWord) store().handleCorrect();
      if (round < 3) {
        store().proceedToNextTurn();
        store().startTurn();
      }
    }
    // Sent as soon as the last word is guessed, before the scoreboard is opened
    expect(store().gameStatus).toBe('turn-summary');
    expect(sendTelemetry).toHaveBeenCalledTimes(1);
    store().proceedToNextTurn();
    expect(store().gameStatus).toBe('game-over');
    expect(store().teams[0].score).toBe(18);

    expect(sendTelemetry).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenLastCalledWith('game_complete', expect.objectContaining({
      winner_team: 1,
      team_count: 2,
      word_count: 3,
    }));

    // Calling it again after game over must not resend
    store().proceedToNextTurn();
    expect(sendTelemetry).toHaveBeenCalledTimes(1);
  });

  test('starting a game tracks game_start without team names', () => {
    expect(track).toHaveBeenCalledTimes(1);
    const [name, props] = track.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(name).toBe('game_start');
    expect(props).toMatchObject({ team_count: 2, word_count: 3, custom_deck: false });
    expect(JSON.stringify(props)).not.toContain('Red Fox');
  });

  test('startGame works without crypto.randomUUID (http:// on a LAN)', () => {
    const original = crypto.randomUUID;
    // @ts-expect-error simulate an insecure context
    crypto.randomUUID = undefined;
    try {
      store().startGame(words);
    } finally {
      crypto.randomUUID = original;
    }
    expect(store().gameStatus).toBe('get-ready');
    expect(store().gameId).toMatch(/^ygr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

test('shuffle is a permutation and does not mutate its input', () => {
  const input = [1, 2, 3, 4, 5];
  const out = shuffle(input);
  expect(input).toEqual([1, 2, 3, 4, 5]);
  expect([...out].sort()).toEqual(input);
});

test('isSameRoot catches same-root adjective/noun pairs', async () => {
  const { isSameRoot } = await import('./useGameStore');
  expect(isSameRoot('Deli', 'Deliler')).toBe(true);
  expect(isSameRoot('Stajyer', 'Stajyerler')).toBe(true);
  expect(isSameRoot('Ghostly', 'Ghosts')).toBe(true);
  expect(isSameRoot('Emekli', 'Ninjalar')).toBe(false);
  expect(isSameRoot('Uçan', 'Uçurtmalar')).toBe(false);
});
