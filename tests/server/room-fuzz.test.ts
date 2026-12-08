import { describe, expect, it } from 'vitest';
import { PlayerId } from '../../client/assets/scripts/core/cards/card';
import { GameState } from '../../client/assets/scripts/core/state/game-state';
import { RoomResponse, SeatMove, SyncCursor, TURN_TIME_MS, seatMove } from '../../client/assets/scripts/online/protocol';
import { fromWireState } from '../../client/assets/scripts/online/wire';
import { rankedHintActions } from '../../client/assets/scripts/ui/hints';
import { replayGame } from '../../server/room/engine';
import { handleRoomRequest } from '../../server/room/handler';
import { MemoryRoomStore } from '../../server/room/memory-store';

/**
 * Many clients hitting one room at once with a mix of sensible and hostile requests: moves in and out of
 * turn, stale cursors, seat and size changes mid-game, leaving and rejoining, time running out, and junk.
 * After every reply the room must still replay, and no reply may carry a card the viewer may not see.
 */

const ERROR_CODES = new Set([
  'BAD_REQUEST', 'ROOM_NOT_FOUND', 'ROOM_FULL', 'GAME_IN_PROGRESS', 'NOT_IN_ROOM', 'NOT_HOST', 'SEAT_TAKEN',
  'WRONG_STATUS', 'BUSY', 'RULE_REJECTED', 'TOO_MANY_PLAYERS',
]);

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

interface FuzzClient {
  readonly openid: string;
  cursor: SyncCursor | null;
  state: GameState | null;
  seat: PlayerId | null;
}

class Fuzz {
  public readonly store = new MemoryRoomStore();
  public time = 1_700_000_000_000;
  public finishedGames = 0;
  private counter: number;
  private readonly seenFinished = new Set<string>();
  public readonly random: () => number;

  public constructor(seed: number) {
    this.random = rng(seed);
    this.counter = (seed * 2654435761) >>> 0 || 1;
  }

  public pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)]!;
  }

  /** `strict` checks the reply against the store, which only holds while no other request is in flight. */
  public async call(openid: string, request: unknown, strict = true): Promise<RoomResponse> {
    const context = {
      openid,
      now: () => this.time,
      randomUint32: () => {
        let x = this.counter;
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
        this.counter = x >>> 0;
        return this.counter;
      },
    };
    let response: RoomResponse;
    try {
      response = await handleRoomRequest(this.store, context, JSON.parse(JSON.stringify(request ?? null)));
    } catch (error) {
      throw new Error(`${openid} ${JSON.stringify(request)} threw: ${String(error)}`);
    }
    const text = JSON.stringify(response);
    if (!response.ok) {
      expect(ERROR_CODES.has(response.code), text).toBe(true);
    } else if (strict) {
      this.checkReply(openid, response, text);
    }
    return JSON.parse(text) as RoomResponse;
  }

  /** What `openid` was sent must only hold what that seat may see, and the room must still make sense. */
  private checkReply(openid: string, response: Extract<RoomResponse, { ok: true }>, text: string): void {
    const record = this.store.rooms.get(response.room.roomId);
    expect(record, 'reply names a stored room').toBeDefined();
    const room = record!;
    const playerCount = room.playerCount ?? 4;
    // Seats past the table size stay empty, and the viewer's seat matches the record.
    response.room.seats.forEach((seat, index) => {
      if (index >= playerCount) expect(seat.kind, `seat ${index} of a ${playerCount}-seat room`).toBe('empty');
    });
    const recorded = room.seats.findIndex((seat) => seat !== null && seat.kind === 'human' && seat.openid === openid);
    expect(response.room.mySeat, 'mySeat').toBe(recorded === -1 ? null : recorded);
    if (room.status === 'playing') expect(room.game, 'a playing room has a game').not.toBeNull();
    if (room.game === null) return;

    const truth = replayGame(room.game).state;
    if (truth.phase === 'ROUND_RESULT') {
      const key = `${room.id}#${room.game.gameNo}`;
      if (!this.seenFinished.has(key)) { this.seenFinished.add(key); this.finishedGames += 1; }
    }
    for (const player of truth.players.slice(0, truth.playerCount)) {
      if (player.playerId === recorded) continue;
      for (const card of player.hand) expect(text.includes(`"${card.id}"`), `${openid} sees ${card.id} of seat ${player.playerId}`).toBe(false);
    }
    for (const id of truth.buriedCardIds) expect(text.includes(`"${id}"`), `${openid} sees set-aside ${id}`).toBe(false);
    for (const frame of response.game?.frames ?? []) {
      const state = frame.state;
      expect(state.randomState, 'random state').toBeNull();
      expect(state.buriedCardIds, 'set-aside cards').toEqual([]);
      if (state.phase !== 'ROUND_RESULT') expect(state.rootSeed, 'seed before the end').toBeNull();
      for (const player of state.players) {
        if (player.playerId !== recorded) expect(player.hand, `hand of seat ${player.playerId}`).toEqual([]);
      }
    }
  }

  public absorb(client: FuzzClient, response: RoomResponse): void {
    if (!response.ok) return;
    client.seat = response.room.mySeat;
    const game = response.game;
    if (game === null || client.seat === null) return;
    const last = game.frames[game.frames.length - 1];
    if (last !== undefined) client.state = fromWireState(last.state, client.seat);
    client.cursor = { gameNo: game.gameNo, frames: game.from + game.frames.length };
  }
}

/** A move for this client: usually a sensible one from its own view, sometimes nonsense. */
function chooseMove(fuzz: Fuzz, client: FuzzClient): unknown {
  const state = client.state;
  const roll = fuzz.random();
  if (state === null || client.seat === null || roll < 0.08) {
    return fuzz.pick<unknown>([
      { kind: 'PASS' }, { kind: 'DECLINE_GOUCHA' }, { kind: 'PLAY_CARDS', cardIds: [] },
      { kind: 'PLAY_CARDS', cardIds: ['0:0:0', '0:0:0'] }, { kind: 'ADD_GOUCHA', addition: 'CHA', cardIds: ['x'] },
      { kind: 'PLAY_CARDS', cardIds: 'nope' }, { kind: 'START_GAME' }, null, 7,
    ]);
  }
  const hand = state.players[client.seat]!.hand;
  if (roll < 0.14 && hand.length > 0) {
    // Random cards from the hand: mostly not a legal play.
    const count = 1 + Math.floor(fuzz.random() * Math.min(4, hand.length));
    return { kind: 'PLAY_CARDS', cardIds: Array.from({ length: count }, () => fuzz.pick(hand).id) };
  }
  if (state.phase === 'GOUCHA_QUERY') {
    const options = rankedHintActions(state, client.seat).filter((action) => action.kind === 'ADD_GOUCHA');
    return options.length > 0 && fuzz.random() < 0.5 ? seatMove(options[0]!) : { kind: 'DECLINE_GOUCHA' } satisfies SeatMove;
  }
  const plays = rankedHintActions(state, client.seat).filter((action) => action.kind === 'PLAY_CARDS');
  if (state.phase === 'RESPONDING' && (plays.length === 0 || fuzz.random() < 0.25)) return { kind: 'PASS' } satisfies SeatMove;
  return plays.length > 0 ? seatMove(fuzz.pick(plays.slice(0, 3))) : { kind: 'PASS' };
}

async function runFuzz(seed: number, steps: number): Promise<Fuzz> {
  const fuzz = new Fuzz(seed);
  const clients: FuzzClient[] = ['host', 'amy', 'bo', 'cai', 'stranger'].map((openid) => ({ openid, cursor: null, state: null, seat: null }));
  const host = clients[0]!;
  const created = await fuzz.call('host', { type: 'create', nickname: '房主', deckCount: fuzz.pick([1, 2]), playerCount: fuzz.pick([2, 3, 4]) });
  expect(created.ok).toBe(true);
  if (!created.ok) return fuzz;
  const { roomId, code } = created.room;
  fuzz.absorb(host, created);

  const requestFor = (client: FuzzClient): unknown => {
    const roll = fuzz.random();
    const cursor = fuzz.random() < 0.1 ? fuzz.pick<unknown>([null, { gameNo: 99, frames: 3 }, { gameNo: 1, frames: -5 }, 'x']) : client.cursor;
    if (roll < 0.30) return { type: 'move', roomId, move: chooseMove(fuzz, client), cursor };
    if (roll < 0.50) return { type: 'sync', roomId, cursor };
    if (roll < 0.56) return { type: 'start', roomId, cursor };
    if (roll < 0.60) return { type: 'join', code, nickname: fuzz.pick(['小明', '  ', 'a\u0000b', '很长很长很长很长很长很长的名字']) };
    if (roll < 0.64) return { type: 'seat', roomId, seat: fuzz.pick([0, 1, 2, 3, 4, -1]) };
    if (roll < 0.67) return { type: 'players', roomId, playerCount: fuzz.pick([2, 3, 4, 5]) };
    if (roll < 0.70) return { type: 'deck', roomId, deckCount: fuzz.pick([1, 2, 3]) };
    if (roll < 0.75) return { type: 'auto', roomId, on: fuzz.random() < 0.5, cursor };
    if (roll < 0.83) return { type: 'tick', roomId, cursor };
    if (roll < 0.87) return { type: 'lobby', roomId, cursor };
    if (roll < 0.89) return { type: 'leave', roomId };
    return fuzz.pick<unknown>([
      null, 'sync', { type: 'sync' }, { type: 'move', roomId }, { type: 'sync', roomId: 'x'.repeat(65) },
      { type: 'sync', roomId: 'missing' }, { type: 'create', nickname: '', deckCount: 2 }, { type: 'join', code: '12' },
      { type: 'seat', roomId, seat: '1' }, { type: 'move', roomId, move: { kind: 'PLAY_CARDS', cardIds: Array(80).fill('a') } },
      { type: '__proto__', roomId }, { type: 'constructor', roomId }, [], { type: 'sync', roomId, cursor: { gameNo: 1.5, frames: 0 } },
    ]);
  };

  for (let step = 0; step < steps; step += 1) {
    if (fuzz.random() < 0.04) fuzz.time += TURN_TIME_MS + 1; // someone stopped looking at their phone
    else fuzz.time += Math.floor(fuzz.random() * 3000);
    const batch = fuzz.random() < 0.15 ? 3 : 1;
    const picked = Array.from({ length: batch }, () => fuzz.pick(clients));
    const replies = await Promise.all(picked.map((client) => fuzz.call(client.openid, requestFor(client), batch === 1)));
    picked.forEach((client, index) => fuzz.absorb(client, replies[index]!));
    if (batch > 1) {
      // Racing writes settle; now every racer's view is checked.
      for (const client of picked) fuzz.absorb(client, await fuzz.call(client.openid, { type: 'sync', roomId, cursor: client.cursor }));
    }
    // Keep the players in the room most of the time so games get played to the end.
    for (const client of clients.slice(0, 3)) {
      if (client.seat === null && fuzz.random() < 0.2) fuzz.absorb(client, await fuzz.call(client.openid, { type: 'join', code, nickname: client.openid }));
    }
  }
  return fuzz;
}

describe('room fuzz', () => {
  it('survives many clients sending mixed and hostile requests, and never leaks a hidden card', async () => {
    const steps = Number(process.env.ROOM_FUZZ_STEPS ?? 400);
    const seeds = Number(process.env.ROOM_FUZZ_SEEDS ?? 8);
    let finished = 0;
    for (let seed = 1; seed <= seeds; seed += 1) finished += (await runFuzz(seed, steps)).finishedGames;
    if (process.env.ROOM_FUZZ_STEPS !== undefined) console.log(`room fuzz: ${seeds} rooms, ${steps} steps each, ${finished} rounds finished`);
    // The clients play sensibly often enough that rounds really do get finished.
    expect(finished).toBeGreaterThan(0);
  }, 60_000);
});
