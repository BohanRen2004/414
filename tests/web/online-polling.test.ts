import { describe, expect, it } from 'vitest';
import { RoomRequest, RoomResponse } from '../../client/assets/scripts/online/protocol';
import { OnlineSession, OnlineTimers, RoomTransport } from '../../web/src/online-session';
import { handleRoomRequest } from '../../server/room/handler';
import { MemoryRoomStore } from '../../server/room/memory-store';

/** Timers that only fire when the test says so, so each poll can be counted. */
class ManualTimers implements OnlineTimers {
  public time = 1_700_000_000_000;
  private nextId = 1;
  public readonly pending = new Map<number, { at: number; ms: number; handler: () => void }>();

  public setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.pending.set(id, { at: this.time + ms, ms, handler });
    return id;
  }

  public clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  public now(): number {
    return this.time;
  }

  /** The delays of the timers waiting now. */
  public delays(): number[] {
    return [...this.pending.values()].map((timer) => timer.ms);
  }

  /** Fire the earliest timer and let the promises it starts settle. */
  public async fireNext(): Promise<void> {
    const next = [...this.pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (next === undefined) throw new Error('no timer is waiting');
    const [id, timer] = next;
    this.pending.delete(id);
    this.time = Math.max(this.time, timer.at);
    timer.handler();
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function web(store: MemoryRoomStore, id: string, counter: { calls: number }): RoomTransport {
  let seed = 0x1357_9bdf;
  return {
    call: async (request: RoomRequest): Promise<RoomResponse> => {
      counter.calls += 1;
      return handleRoomRequest(store, {
        openid: id,
        now: () => 1_700_000_000_000,
        randomUint32: () => { seed = (seed * 1_103_515_245 + 12_345) >>> 0; return seed; },
      }, JSON.parse(JSON.stringify(request))) as Promise<RoomResponse>;
    },
    watch: () => { throw new Error('no realtime listener on the web'); },
  };
}

async function lobby(): Promise<{ session: OnlineSession; timers: ManualTimers; counter: { calls: number }; host: RoomTransport; roomId: string }> {
  const store = new MemoryRoomStore();
  const counter = { calls: 0 };
  const host = web(store, 'web:host', { calls: 0 });
  const created = await host.call({ type: 'create', nickname: '房主', playerCount: 2, deckCount: 1 });
  if (!created.ok) throw new Error(created.code);
  const guest = web(store, 'web:guest', counter);
  const joined = await guest.call({ type: 'join', code: created.room.code, nickname: '朋友' });
  if (!joined.ok) throw new Error(joined.code);
  const timers = new ManualTimers();
  const session = new OnlineSession(guest, timers, joined, { animationDelayMs: 0, pollMs: 1500, idlePollMs: 3000 });
  return { session, timers, counter, host, roomId: created.room.roomId };
}

describe('web polling', () => {
  it('polls quickly in the lobby and during a hand', async () => {
    const { session, timers, host, roomId } = await lobby();
    expect(timers.delays()).toEqual([1500]);

    const started = await host.call({ type: 'start', roomId, cursor: null });
    expect(started.ok).toBe(true);
    await timers.fireNext();
    expect(session.view.status).toBe('playing');
    expect(timers.delays()).toEqual([1500]);
    session.close();
  });

  it('polls slowly on the result screen, where only the way back to the lobby can come', async () => {
    const { session, timers, host, roomId } = await lobby();
    await host.call({ type: 'start', roomId, cursor: null });
    await timers.fireNext();
    // Both seats on 托管: the AI plays the whole hand out.
    await host.call({ type: 'auto', roomId, on: true, cursor: null });
    await session.setAuto(true);
    await timers.fireNext();
    expect(session.state.phase).toBe('ROUND_RESULT');
    expect(timers.delays()).toEqual([3000]);

    await host.call({ type: 'lobby', roomId, cursor: null });
    await timers.fireNext();
    expect(session.view.status).toBe('lobby');
    expect(timers.delays()).toEqual([1500]);
    session.close();
  });

  it('stops polling in the background and catches up at once on return', async () => {
    const { session, timers, counter, host, roomId } = await lobby();
    session.pause();
    expect(timers.pending.size).toBe(0);

    await host.call({ type: 'start', roomId, cursor: null });
    const before = counter.calls;
    session.resume();
    await settle();
    expect(counter.calls).toBe(before + 1);
    expect(session.view.status).toBe('playing');
    expect(timers.delays()).toEqual([1500]);

    // A second resume while already polling changes nothing.
    session.resume();
    await settle();
    expect(counter.calls).toBe(before + 1);
    expect(timers.pending.size).toBe(1);
    session.close();
  });

  it('never keeps two poll timers, even when paused and resumed during a poll', async () => {
    const { session, timers } = await lobby();
    const [id, timer] = [...timers.pending.entries()][0] ?? [];
    if (id === undefined || timer === undefined) throw new Error('no poll is waiting');
    timers.pending.delete(id);
    timer.handler(); // the poll is in flight
    session.pause();
    session.resume();
    await settle();
    expect(timers.pending.size).toBe(1);
    session.close();
    expect(timers.pending.size).toBe(0);
  });
});
