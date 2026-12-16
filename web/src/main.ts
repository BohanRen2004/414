import { Card, PlayerId, Rank } from '../../client/assets/scripts/core/cards/card';
import { createDoubleDeck, DEFAULT_DECK_COUNT, DeckCount, PlayerCount } from '../../client/assets/scripts/core/cards/deck';
import { recognize } from '../../client/assets/scripts/core/patterns/recognize';
import { NICKNAME_MAX_LENGTH, ROOM_CODE_LENGTH, RoomResponse, RoomView } from '../../client/assets/scripts/online/protocol';
import { DECK_OPTIONS, PLAYER_OPTIONS, deckOption, playerOption } from '../../client/assets/scripts/ui/deck-options';
import { dragSelection } from '../../client/assets/scripts/ui/hand-selection';
import {
  SUIT_GLYPH, errorMessage, formatSeed, isRedCard, phaseMessage, playerName, rankLabel, sortCardsForDisplay,
} from '../../client/assets/scripts/ui/labels';
import { SeatActionViewModel } from '../../client/assets/scripts/ui/table-view-model';
import { BrowserGameSession, BrowserSessionSnapshot } from './browser-session';
import { onlineAvailable, webTransport } from './cloud-transport';
import { OnlineSession, OnlineSnapshot, RoomTransport } from './online-session';
import { isMuted, playSound, setMuted, unlockAudio } from './sound';
import './style.css';

type Position = 'top' | 'left' | 'right' | 'bottom';

const root = document.querySelector<HTMLDivElement>('#app');
if (root === null) throw new Error('Missing #app root');

// One deck uses the same card IDs as the first of two decks, so this map serves both versions.
const allCards = new Map(createDoubleDeck().map((card) => [card.id, card]));

/** Pause after each shown move, long enough to follow the AIs' plays. */
const MOVE_DELAY_MS = 520;
/** How long a new play takes to land in front of its seat, and how long the bomb banner stays. */
const LAND_MS = 380;
const FLASH_MS = 1100;

let helpOpen = false;
let counterOpen = false;
/** Screen too short for the roomy table (set by applyLayout). */
let shortScreen = false;
/** The table left between bar and hand is too short for the partner's play above your own (set by render). */
let crampedStage = false;
let notice = '';
let noticeTimer: number | undefined;
/** Version picked on the start screen; "同种子重开" and "新开一局" keep it. */
let chosenDeckCount: DeckCount = readDeckCountFromUrl() ?? DEFAULT_DECK_COUNT;
/** Table size picked on the start screen (you included). */
let chosenPlayerCount: PlayerCount = readPlayerCountFromUrl() ?? 4;
let session = newSession(readSeedFromUrl() ?? 414, chosenDeckCount, chosenPlayerCount);
/** When each seat's shown action first appeared, so re-renders continue its landing animation instead of restarting it. */
const landed = new Map<Position, { key: number; at: number }>();
let flash: { text: string; at: number } | null = null;
let flashTimer: number | undefined;
/** The online room this page is in, if any; while set, it drives the table instead of `session`. */
let online: OnlineSession | null = null;
let unsubscribeOnline: () => void = () => {};
let joining = false;
const ROOM_KEY = '4a4.roomId';
const NAME_KEY = '4a4.nickname';
let unsubscribe = session.subscribe(onSnapshot);

/** The table on screen: the online room's, or the local game against the AI. */
function table(): BrowserGameSession | OnlineSession {
  return online ?? session;
}

function current(): BrowserSessionSnapshot {
  return table().snapshot();
}

function onlineOf(snapshot: BrowserSessionSnapshot): OnlineSnapshot | null {
  return 'room' in snapshot ? snapshot as OnlineSnapshot : null;
}

/** The seat at the bottom of the screen: 0 against the AI, the player's own seat online. */
function viewerOf(snapshot: BrowserSessionSnapshot): PlayerId {
  return snapshot.viewModel.seats.bottom.playerId;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private windows may refuse storage; the page works without it.
  }
}

function escapeHtml(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);
}

function readRoomCodeFromUrl(): string | null {
  const value = new URLSearchParams(window.location.search).get('room')?.trim() ?? '';
  return new RegExp(`^\\d{${ROOM_CODE_LENGTH}}$`).test(value) ? value : null;
}

function readSeedFromUrl(): number | null {
  const value = new URLSearchParams(window.location.search).get('seed');
  if (value === null || !/^\d{1,10}$/.test(value)) return null;
  const seed = Number(value);
  return Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffff_ffff ? seed : null;
}

function readPlayerCountFromUrl(): PlayerCount | null {
  const value = new URLSearchParams(window.location.search).get('players');
  return value === '2' ? 2 : value === '3' ? 3 : value === '4' ? 4 : null;
}

function readDeckCountFromUrl(): DeckCount | null {
  const value = new URLSearchParams(window.location.search).get('decks');
  return value === '1' ? 1 : value === '2' ? 2 : null;
}

/** The started game's version, or the one chosen for the next start. */
function shownDeckCount(snapshot: BrowserSessionSnapshot): DeckCount {
  return snapshot.state.deckCount ?? chosenDeckCount;
}

// --- Screen size -------------------------------------------------------------------------------------------

function touchLayout(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

interface ScreenBox { readonly x: number; readonly y: number; readonly w: number; readonly h: number }

/**
 * The part of the window that is on screen. Some hosts give the page a frame taller than the screen (the
 * Claude app's artifact view, some in-app browsers), so innerWidth/innerHeight overstate what the player
 * sees and the table would run off the edge. An IntersectionObserver on a probe covering the window reports
 * the part actually on screen, even from inside a cross-origin frame.
 */
let onScreen: ScreenBox | null = null;

function screenBox(): ScreenBox {
  const whole = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
  const seen = onScreen;
  // A frame not shown yet (or scrolled almost away) leaves nothing sensible to fit to.
  if (seen === null || seen.w < 200 || seen.h < 150) return whole;
  return {
    x: Math.max(0, seen.x),
    y: Math.max(0, seen.y),
    w: Math.min(seen.w, whole.w),
    h: Math.min(seen.h, whole.h),
  };
}

function watchScreenBox(onChange: () => void): void {
  if (typeof IntersectionObserver !== 'function') return;
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:fixed;inset:0;pointer-events:none;opacity:0;z-index:-1';
  document.body.append(probe);
  const thresholds = Array.from({ length: 101 }, (_, index) => index / 100);
  new IntersectionObserver((entries) => {
    const rect = entries[entries.length - 1]!.intersectionRect;
    const next = { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) };
    const last = onScreen;
    if (last !== null && last.x === next.x && last.y === next.y && last.w === next.w && last.h === next.h) return;
    onScreen = next;
    onChange();
  }, { threshold: thresholds }).observe(probe);
}

function isPhone(box: ScreenBox): boolean {
  return touchLayout() && Math.min(box.w, box.h) <= 540;
}

/**
 * The game is one landscape screen. Its size goes to --app-w/--app-h and its place to --app-x/--app-y; a
 * phone held upright gets the whole game turned a quarter (html.rotated), with the notch side kept clear
 * through --safe-left/--safe-right.
 */
function applyLayout(): void {
  // A keyboard opening for the seed field shrinks the window; keep the layout until it closes.
  if (document.activeElement instanceof HTMLInputElement && document.documentElement.classList.contains('phone')) return;
  const html = document.documentElement;
  const box = screenBox();
  const phone = isPhone(box);
  const rotated = phone && box.h > box.w;
  html.classList.toggle('phone', phone);
  html.classList.toggle('rotated', rotated);
  // A short screen (phones in landscape) always gets the compact table; render() adds it when the hand
  // leaves the table too little height.
  shortScreen = (rotated ? box.w : box.h) <= 480;
  // A narrow table (a tall window or side panel) has no room for three plays side by side.
  html.classList.toggle('narrow', (rotated ? box.h : box.w) < 600);
  html.classList.toggle('short', shortScreen || crampedStage);
  html.style.setProperty('--app-x', `${box.x}px`);
  html.style.setProperty('--app-y', `${box.y}px`);
  html.style.setProperty('--app-w', `${rotated ? box.h : box.w}px`);
  html.style.setProperty('--app-h', `${rotated ? box.w : box.h}px`);
  html.style.setProperty('--safe-left', rotated ? 'env(safe-area-inset-top, 0px)' : 'env(safe-area-inset-left, 0px)');
  html.style.setProperty('--safe-right', rotated ? 'env(safe-area-inset-bottom, 0px)' : 'env(safe-area-inset-right, 0px)');
}
applyLayout();
function relayout(): void {
  applyLayout();
  render(current());
}
window.addEventListener('resize', relayout);
watchScreenBox(relayout);

// --- Pieces ------------------------------------------------------------------------------------------------

function renderCard(card: Card, options: { size?: 'hand' | 'mini'; copy?: boolean } = {}): string {
  const joker = card.rank === Rank.SMALL_JOKER || card.rank === Rank.BIG_JOKER;
  const classes = ['card', options.size === 'mini' ? 'is-mini' : '', isRedCard(card) ? 'is-red' : '', joker ? 'is-joker' : ''].filter(Boolean).join(' ');
  const rank = rankLabel(card.rank);
  const glyph = SUIT_GLYPH[card.suit];
  const corner = joker
    ? `<b class="card-rank joker-rank">${card.rank === Rank.BIG_JOKER ? '大' : '小'}</b><b class="card-rank joker-rank">王</b>`
    : `<b class="card-rank">${escapeHtml(rank)}</b><i class="card-suit">${glyph}</i>`;
  const copy = options.copy ? `<small class="card-copy">${card.deckIndex === 0 ? 'Ⅰ' : 'Ⅱ'}</small>` : '';
  return `<span class="${classes}" aria-label="${escapeHtml(joker ? (card.rank === Rank.BIG_JOKER ? '大王' : '小王') : rank + glyph)}">
    <span class="card-corner">${corner}</span><span class="card-pip">${joker ? '★' : glyph}</span>${copy}</span>`;
}

/** Where a seat sits from the viewer, counted clockwise: 0 is the viewer, 2 the partner across a four-seat table. */
function relativeSeat(snapshot: BrowserSessionSnapshot, playerId: number): number {
  const count = snapshot.state.playerCount;
  return (playerId - viewerOf(snapshot) + count) % count;
}

/** The letter in each seat's avatar: a friend's initial online, otherwise where the seat sits. */
function seatLetter(snapshot: BrowserSessionSnapshot, playerId: number): string {
  const relative = relativeSeat(snapshot, playerId);
  const occupant = onlineOf(snapshot)?.room.seats[playerId];
  if (relative !== 0 && occupant?.kind === 'human') return [...occupant.name][0] ?? '友';
  const playerCount = snapshot.state.playerCount;
  if (relative === 0) return '你';
  if (playerCount === 2) return '对';
  if (playerCount === 3) return relative === 1 ? '左' : '右';
  return ['你', '左', '搭', '右'][relative]!;
}

/** "你", a friend's nickname online, or the seat by where it sits (an AI online). */
function seatName(snapshot: BrowserSessionSnapshot, playerId: number): string {
  const relative = relativeSeat(snapshot, playerId);
  const room = onlineOf(snapshot)?.room;
  if (room === undefined || relative === 0) return playerName(relative, snapshot.state.playerCount);
  const occupant = room.seats[playerId];
  return occupant?.kind === 'human' ? occupant.name : `${playerName(relative, snapshot.state.playerCount)}AI`;
}

function renderSeat(position: Position, snapshot: BrowserSessionSnapshot): string {
  const seat = snapshot.viewModel.seats[position];
  if (seat === null) return '';
  const active = snapshot.state.currentPlayer === seat.playerId && snapshot.state.phase !== 'ROUND_RESULT';
  const out = seat.finishPlace !== null;
  const badges = [
    seat.reportCount !== null && !out ? `<span class="seat-alert">报${seat.reportCount}</span>` : '',
    out ? `<span class="seat-place">第 ${seat.finishPlace} 名</span>` : '',
  ].join('');
  return `<section class="seat seat-${position} team-${seat.teamId} ${active ? 'is-active' : ''} ${out ? 'is-out' : ''}"
      aria-label="${escapeHtml(seatName(snapshot, seat.playerId))}，剩 ${seat.remaining} 张">
    <div class="avatar">${escapeHtml(seatLetter(snapshot, seat.playerId))}${active ? '<span class="thinking" aria-hidden="true"><i></i><i></i><i></i></span>' : ''}</div>
    <div class="seat-info">
      <strong>${escapeHtml(seatName(snapshot, seat.playerId))}</strong>
      <span class="seat-count"><span class="card-back" aria-hidden="true"></span>${seat.remaining}</span>
      ${badges}
    </div>
  </section>`;
}

/** Animation style for an action that has just appeared; a re-render continues it rather than replaying it. */
function landingStyle(position: Position, action: SeatActionViewModel): string {
  const now = performance.now();
  const seen = landed.get(position);
  if (seen === undefined || seen.key !== action.key) {
    landed.set(position, { key: action.key, at: now });
    return 'animation-delay: 0ms';
  }
  const elapsed = now - seen.at;
  return elapsed >= LAND_MS ? 'animation: none' : `animation-delay: -${Math.round(elapsed)}ms`;
}

function renderZone(position: Position, snapshot: BrowserSessionSnapshot): string {
  const action = snapshot.viewModel.seatActions[position];
  if (action === null) {
    landed.delete(position);
    return `<div class="zone zone-${position}"></div>`;
  }
  const style = landingStyle(position, action);
  if (action.kind === 'PASS') {
    return `<div class="zone zone-${position}"><span class="bubble is-pass" style="${style}">不出</span></div>`;
  }
  const copy = shownDeckCount(snapshot) === 2;
  const cards = action.cardIds.flatMap((id) => {
    const card = allCards.get(id);
    return card === undefined ? [] : [renderCard(card, { size: 'mini', copy })];
  }).join('');
  const label = action.kind === 'PLAY'
    ? `<span class="play-label ${action.bomb ? 'is-bomb' : ''}">${escapeHtml(action.label)}${action.leading ? '<em>最大</em>' : ''}</span>`
    : `<span class="bubble is-goucha">${escapeHtml(action.label)}！</span>`;
  return `<div class="zone zone-${position}">
    <div class="played ${action.leading ? 'is-leading' : ''} ${action.bomb ? 'is-bomb' : ''}" style="${style}">
      <div class="played-cards">${cards}</div>${label}
    </div>
  </div>`;
}

/** On the compact table the card counter takes over the bar instead of covering the table. */
function counterInBar(snapshot: BrowserSessionSnapshot): boolean {
  return counterOpen && snapshot.state.phase !== 'SETUP' && document.documentElement.classList.contains('short');
}

function renderCounter(snapshot: BrowserSessionSnapshot, inBar = false): string {
  if (!counterOpen) return '';
  const entries = snapshot.viewModel.cardCounter;
  if (entries.length === 0) return '';
  return `<section class="counter ${inBar ? 'is-in-bar' : ''}" aria-label="记牌器：其他三家手里还剩的牌">
    <div class="counter-title">记牌器<small>${snapshot.state.playerCount === 2 ? '对手或扣牌' : snapshot.state.playerCount === 3 ? '两家还剩' : '三家还剩'}</small></div>
    <ol>${entries.map((entry) => `<li class="${entry.unseen === 0 ? 'is-gone' : ''}"><b>${escapeHtml(entry.label)}</b><span>${entry.unseen}</span></li>`).join('')}</ol>
  </section>`;
}

function renderBar(snapshot: BrowserSessionSnapshot): string {
  const room = onlineOf(snapshot);
  if (room !== null && !counterInBar(snapshot)) return renderOnlineBar(room);
  const started = snapshot.state.phase !== 'SETUP';
  const seed = snapshot.state.rootSeed ?? session.seed;
  const option = deckOption(shownDeckCount(snapshot));
  if (counterInBar(snapshot)) {
    // The other tools come back when the counter is closed.
    return `<header class="bar has-counter">
      <div class="bar-title"><span class="logo">4<i>A</i>4</span></div>
      ${renderCounter(snapshot, true)}
      <nav class="bar-actions" aria-label="游戏工具">
        <button class="chip is-on" data-action="counter" aria-pressed="true">记牌器</button>
      </nav>
    </header>`;
  }
  return `<header class="bar">
    <div class="bar-title"><span class="logo">4<i>A</i>4</span><span class="bar-meta">${snapshot.state.playerCount} 人 · ${escapeHtml(option.label)} · 种子 ${escapeHtml(formatSeed(seed))}</span></div>
    <nav class="bar-actions" aria-label="游戏工具">
      <button class="chip ${counterOpen ? 'is-on' : ''}" data-action="counter" ${started ? '' : 'disabled'} aria-pressed="${counterOpen}">记牌器</button>
      <button class="chip" data-action="sound" aria-pressed="${!isMuted()}">${isMuted() ? '音效 关' : '音效 开'}</button>
      <button class="chip" data-action="help">规则</button>
      <button class="chip" data-action="new-game" ${snapshot.isBusy ? 'disabled' : ''}>新开一局</button>
    </nav>
  </header>`;
}

function renderDock(snapshot: BrowserSessionSnapshot): string {
  const { viewModel, state } = snapshot;
  const picked = snapshot.selectedCardIds;
  const prompt = viewModel.gouCha;
  const busy = snapshot.isBusy;
  const error = errorMessage(viewModel.controls.errorKey ?? snapshot.errorCode);
  const viewer = viewerOf(snapshot);
  const room = onlineOf(snapshot);
  const status = phaseMessage(state, viewModel, busy, (playerId) => seatName(snapshot, playerId), viewer);
  const auto = room?.auto === true && state.phase !== 'ROUND_RESULT';
  let buttons = '';
  if (auto) {
    buttons = '<button class="btn btn-hint" data-action="auto-off">取消托管</button>';
  } else if (prompt !== null) {
    const eligible = new Set(prompt.eligibleCardIds);
    const valid = picked.length === prompt.requiredCount && picked.every((id) => eligible.has(id));
    const verb = prompt.addition === 'CHA' ? '岔' : '勾';
    buttons = `<button class="btn btn-pass" data-action="decline-goucha" ${busy ? 'disabled' : ''}>放弃</button>
      <button class="btn btn-play" data-action="confirm-goucha" ${!valid || busy ? 'disabled' : ''}>${verb}！</button>`;
  } else if (viewModel.controls.showPlay) {
    buttons = `${viewModel.controls.showPass ? `<button class="btn btn-pass" data-action="pass" title="快捷键 P" ${busy ? 'disabled' : ''}>不出</button>` : ''}
      <button class="btn btn-hint" data-action="hint" title="快捷键 H" ${busy ? 'disabled' : ''}>提示</button>
      <button class="btn btn-play" data-action="play" title="快捷键 回车" ${!viewModel.controls.playEnabled || busy ? 'disabled' : ''}>出牌</button>`;
  }
  const caption = auto ? '托管中：AI 正在替你出牌' : prompt !== null
    ? `${prompt.addition === 'CHA' ? '岔' : '勾'} ${rankLabel(prompt.rank)}：${prompt.addition === 'CHA' ? '选两张同点数的牌' : '选一张同点数的牌'}`
    : picked.length > 0 ? `已选 ${picked.length} 张` : '';
  return `<div class="dock-bar">
    <div class="dock-status ${state.currentPlayer === viewer && !busy ? 'is-yours' : ''}" role="status" aria-live="polite">${escapeHtml(status)}</div>
    <div class="dock-buttons">${buttons}</div>
    <div class="dock-side">
      ${room !== null ? renderClock(room.secondsLeft) : ''}
      ${caption ? `<span class="dock-caption">${escapeHtml(caption)}</span>` : ''}
      ${picked.length > 0 && !busy ? '<button class="link" data-action="clear">清除</button>' : ''}
      ${error ? `<span class="dock-error">${escapeHtml(error)}</span>` : ''}
    </div>
  </div>`;
}

/** Two decks deal 27 cards: they sit in columns by rank, the way 掼蛋 games show a big hand. One deck is one row. */
function usesColumns(snapshot: BrowserSessionSnapshot): boolean {
  return shownDeckCount(snapshot) === 2;
}

function renderHand(snapshot: BrowserSessionSnapshot): string {
  const hand = snapshot.viewModel.seats.bottom.cards ?? [];
  if (hand.length === 0) {
    return snapshot.state.phase === 'SETUP' ? '' : '<p class="hand-empty">你的牌已经出完</p>';
  }
  const copy = shownDeckCount(snapshot) === 2;
  const selected = new Set(snapshot.selectedCardIds);
  const prompt = snapshot.viewModel.gouCha;
  const eligible = prompt === null ? null : new Set(prompt.eligibleCardIds);
  const button = (card: Card): string => {
    const picked = selected.has(card.id);
    const dimmed = eligible !== null && !eligible.has(card.id);
    return `<button class="hand-card ${picked ? 'is-picked' : ''} ${dimmed ? 'is-dimmed' : ''}" type="button"
      data-action="toggle-card" data-card-id="${escapeHtml(card.id)}" aria-pressed="${picked}"
      ${snapshot.isBusy || dimmed ? 'disabled' : ''}>${renderCard(card, { copy })}</button>`;
  };
  const sorted = sortCardsForDisplay(hand);
  if (!usesColumns(snapshot)) return `<div class="hand is-row">${sorted.map(button).join('')}</div>`;
  const columns: Card[][] = [];
  for (const card of sorted) {
    const last = columns[columns.length - 1];
    if (last !== undefined && last[0]!.rank === card.rank) last.push(card);
    else columns.push([card]);
  }
  const tallest = Math.max(...columns.map((column) => column.length));
  return `<div class="hand is-columns" style="--tallest: ${tallest}">${columns
    .map((column) => `<div class="hand-column">${column.map(button).join('')}</div>`).join('')}</div>`;
}

function renderFlash(): string {
  if (flash === null) return '';
  const elapsed = performance.now() - flash.at;
  if (elapsed >= FLASH_MS) return '';
  return `<div class="flash" aria-hidden="true" style="animation-delay: -${Math.round(elapsed)}ms"><span>${escapeHtml(flash.text)}</span></div>`;
}

function renderDeckChoice(): string {
  const players = PLAYER_OPTIONS.map((option) => `<label class="deck-option">
      <input type="radio" name="players" value="${option.playerCount}" ${option.playerCount === chosenPlayerCount ? 'checked' : ''} />
      <span class="deck-option-body"><b>${escapeHtml(option.label)}</b><small>${escapeHtml(option.summary)}</small></span>
    </label>`).join('');
  // Only a four-player table offers two decks.
  const decks = DECK_OPTIONS.map((option) => `<label class="deck-option">
      <input type="radio" name="deck" value="${option.deckCount}" ${option.deckCount === chosenDeckCount ? 'checked' : ''} />
      <span class="deck-option-body"><b>${escapeHtml(option.label)}</b><small>${escapeHtml(option.summary)}</small></span>
    </label>`).join('');
  return `<div class="deck-options player-options" role="radiogroup" aria-label="人数">${players}</div>
    <div class="deck-options" role="radiogroup" aria-label="牌数" ${chosenPlayerCount === 4 ? '' : 'hidden'}>${decks}</div>`;
}

function renderStart(snapshot: BrowserSessionSnapshot): string {
  if (snapshot.state.phase !== 'SETUP') return '';
  return `<div class="modal"><section class="panel start-panel" role="dialog" aria-modal="true" aria-labelledby="start-title">
    <div class="start-hero">
      <div class="logo logo-big">4<i>A</i>4</div>
      <h1 id="start-title">和 AI 打一局</h1>
      <p>四人是两队：你和对面的搭档一队，抓的人越多赢得越漂亮。两三人时各打各的，谁先出完谁赢。</p>
    </div>
    <form id="start-form" class="start-form">
      ${renderDeckChoice()}
      <details class="seed-details">
        <summary>指定种子（可复现同一局）</summary>
        <div class="seed-entry"><span>#</span><input id="seed-input" name="seed" inputmode="numeric" pattern="[0-9]{1,10}" maxlength="10" value="${snapshot.state.rootSeed ?? session.seed}" aria-label="随机种子" aria-describedby="seed-error" /></div>
      </details>
      <p id="seed-error" class="form-error" role="alert"></p>
      <button class="btn btn-play btn-wide" type="submit">开始游戏</button>
      <button class="link" type="button" data-action="help">先看规则</button>
    </form>
    ${renderOnlineEntry()}
  </section></div>`;
}

function renderResult(snapshot: BrowserSessionSnapshot): string {
  const result = snapshot.viewModel.result;
  if (result === null) return '';
  const teams = snapshot.state.playerCount === 4;
  const viewer = viewerOf(snapshot);
  const room = onlineOf(snapshot);
  const won = teams ? result.winningTeam === viewer % 2 : result.places[0] === viewer;
  const winner = result.places[0]!;
  const order = result.places.map((playerId, index) => `<li class="${(teams ? playerId % 2 === result.winningTeam : index === 0) ? 'is-winner' : ''}">
      <span class="place">第 ${index + 1} 名</span><span>${escapeHtml(seatName(snapshot, playerId))}</span></li>`).join('');
  const title = teams ? (won ? '你们队拿下这局！' : '对方拿下这局') : (won ? '你赢了！' : `${seatName(snapshot, winner)}先出完`);
  const sub = teams ? `抓了 ${result.capturedOpponents} 人 · ${deckOption(shownDeckCount(snapshot)).label}` : `${snapshot.state.playerCount} 人 · 一副牌`;
  return `<div class="modal"><section class="panel result-panel ${won ? 'is-win' : 'is-lose'}" role="dialog" aria-modal="true" aria-labelledby="result-title">
    <div class="result-ribbon">${won ? '胜利' : '惜败'}</div>
    <h2 id="result-title">${escapeHtml(title)}</h2>
    <p class="result-sub">${escapeHtml(sub)} · 种子 ${escapeHtml(formatSeed(result.seed))}</p>
    <ol class="result-order">${order}</ol>
    ${room === null ? `<div class="result-actions">
      <button class="btn btn-hint" data-action="replay">同种子重开</button>
      <button class="btn btn-play" data-action="new-game">再来一局</button>
    </div>` : `<div class="result-actions">
      <button class="btn btn-pass" data-action="leave-room" ${snapshot.isBusy ? 'disabled' : ''}>离开房间</button>
      ${room.room.isHost ? `<button class="btn btn-play" data-action="room-lobby" ${snapshot.isBusy ? 'disabled' : ''}>回到房间</button>` : ''}
    </div>
    ${room.room.isHost ? '' : '<p class="result-note">等房主回到房间开下一局</p>'}`}
  </section></div>`;
}

function renderHelp(): string {
  if (!helpOpen) return '';
  return `<div class="modal" data-action="close-help">
    <section class="panel help-panel" role="dialog" aria-modal="true" aria-labelledby="help-title" data-dialog>
      <button class="close" data-action="close-help" aria-label="关闭规则">×</button>
      <h2 id="help-title">规则速览</h2>
      <div class="rules">
        <article><b>队伍</b><span>四人两队：你和对面的搭档一队，左右两家一队。两副牌每人 27 张；一副牌 54 张，每队一人 14 张、一人 13 张。三人或两人时各打各的，只用一副牌：三人每人 18 张；两人每人 22 张，另扣 10 张谁也看不到。</span></article>
        <article><b>首家</b><span>持红桃 3 的玩家先出。两副牌时依次比较红桃 3、黑桃 3、梅花 3、方块 3 的张数，多者先出。</span></article>
        <article><b>牌型</b><span>单张、对子、单/双/三顺、轰（3 张）/炸弹（4 张以上）、王炸、4A4（两张 4 加一张 A，最大）。</span></article>
        <article><b>出牌</b><span>轮流压过上一手或选择不出；其他人都不要时，最后压住的人接着出，他已出完就由搭档接着出（借光）。</span></article>
        <article><b>勾岔</b><span>单牌可以被别人用同点数的对子“岔”，岔之后才能用同点数单张“勾”，岔勾交替。有人岔过后链条一停，这一轮立刻结束，最后岔或勾的人接着出。</span></article>
        <article><b>结算</b><span>第一个出完的人那队获胜，搭档之后出完的对手越少，抓的人越多。只剩一人有牌、或一队两人都出完时立刻结束，剩下的同队两人不用再打。</span></article>
      </div>
      <p class="help-tip">操作：点牌选择，按住横着滑可以一次选一串；快捷键 H 提示、P 不出、回车出牌。</p>
      <button class="btn btn-play" data-action="close-help">明白了</button>
    </section>
  </div>`;
}

function render(snapshot: BrowserSessionSnapshot): void {
  paint(snapshot);
  // Measure the table that is left; if the hand squeezes it, switch to the compact table and paint again.
  const cramped = isCramped();
  if (cramped !== crampedStage) {
    crampedStage = cramped;
    document.documentElement.classList.toggle('short', shortScreen || crampedStage);
    paint(snapshot);
  }
}

/**
 * Whether the partner's play and your own would collide: the roomy table stacks the partner's seat, their play
 * and your play in one column. The stage height does not depend on the compact styles, so this cannot flip-flop.
 */
function isCramped(): boolean {
  const stage = root!.querySelector<HTMLElement>('.stage');
  if (stage === null || !root!.querySelector('.seat')) return crampedStage;
  const style = getComputedStyle(document.documentElement);
  const appH = parseFloat(style.getPropertyValue('--app-h')) || window.innerHeight;
  const appW = parseFloat(style.getPropertyValue('--app-w')) || window.innerWidth;
  const unit = Math.min(appH, appW * 0.625);
  const clamp = (low: number, value: number, high: number) => Math.min(high, Math.max(low, value));
  const avatar = clamp(34, unit * 0.09, 58);
  const zone = clamp(40, unit * 0.105, 74) + 30;
  const counter = counterOpen ? 42 : 0;
  const rows = document.documentElement.classList.contains('narrow') ? 3 : 2;
  return stage.clientHeight < avatar + 16 + counter + zone * rows + 18;
}

function paint(snapshot: BrowserSessionSnapshot): void {
  const started = snapshot.state.phase !== 'SETUP';
  const inBar = counterInBar(snapshot);
  const shake = flash !== null && performance.now() - flash.at < 450;
  root!.innerHTML = `<div class="game ${started ? 'is-playing' : 'is-idle'}">
    ${renderBar(snapshot)}
    <main class="stage ${shake ? 'is-shaking' : ''} ${counterOpen && started && !inBar ? 'has-counter' : ''}" aria-label="牌桌">
      <div class="felt" aria-hidden="true"></div>
      ${started ? `${renderSeat('top', snapshot)}${renderSeat('left', snapshot)}${renderSeat('right', snapshot)}
        ${renderZone('top', snapshot)}${renderZone('left', snapshot)}${renderZone('right', snapshot)}${renderZone('bottom', snapshot)}` : ''}
      ${inBar ? '' : renderCounter(snapshot)}
      ${renderFlash()}
    </main>
    <section class="dock" aria-label="你的手牌和操作">
      ${started ? renderDock(snapshot) : ''}
      ${renderHand(snapshot)}
    </section>
    ${online === null ? renderStart(snapshot) : renderLobby(snapshot)}${renderResult(snapshot)}${renderHelp()}
    <div class="toast ${notice ? 'is-visible' : ''}" role="status" aria-live="polite">${escapeHtml(notice)}</div>
  </div>`;
}

// --- Sounds and effects from what each shown frame did -----------------------------------------------------

const BOMB_KINDS = new Set(['N_OF_KIND_BOMB', 'JOKER_BOMB', 'FOUR_A_FOUR']);

function onSnapshot(snapshot: BrowserSessionSnapshot): void {
  // While in a room, the idle local game has nothing to show.
  const room = onlineOf(snapshot);
  if (online !== null && room === null) return;
  if (room !== null && room.room.status === 'closed') {
    leaveOnline('你已不在这个房间里。');
    return;
  }
  const viewer = viewerOf(snapshot);
  for (const event of snapshot.events) {
    if (event.kind === 'CARDS_PLAYED') {
      const cards = event.cardIds.flatMap((id) => {
        const card = allCards.get(id);
        return card === undefined ? [] : [card];
      });
      const pattern = recognize(cards);
      if (BOMB_KINDS.has(pattern.kind)) {
        const label = pattern.kind === 'JOKER_BOMB' ? '王炸' : pattern.kind === 'FOUR_A_FOUR' ? '4A4' : cards.length === 3 ? '轰' : '炸弹';
        flash = { text: label, at: performance.now() };
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => render(current()), FLASH_MS + 20);
        playSound('bomb');
      } else {
        playSound('play');
      }
    } else if (event.kind === 'PLAYER_PASSED') {
      playSound('pass');
    } else if (event.kind === 'GOUCHA_ADDED') {
      playSound('cha');
    } else if (event.kind === 'TURN_CHANGED' && event.playerId === viewer) {
      playSound('turn');
    } else if (event.kind === 'ROUND_FINISHED') {
      const result = snapshot.state.result;
      const won = snapshot.state.playerCount === 4 ? result?.winningTeam === viewer % 2 : result?.finishOrder[0] === viewer;
      playSound(won ? 'win' : 'lose');
    }
  }
  render(snapshot);
}

function setNotice(message: string): void {
  notice = message;
  render(current());
  if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    notice = '';
    render(current());
  }, 2400);
}

function replaceSession(next: BrowserGameSession): void {
  unsubscribe();
  helpOpen = false;
  landed.clear();
  flash = null;
  session = next;
  chosenDeckCount = next.deckCount;
  chosenPlayerCount = next.playerCount;
  unsubscribe = session.subscribe(onSnapshot);
  // Keep the seed in the address so a game can be shared; embedded pages may refuse this, which is harmless.
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('seed', String(next.seed));
    url.searchParams.set('decks', String(next.deckCount));
    url.searchParams.set('players', String(next.playerCount));
    window.history.replaceState({}, '', url);
  } catch {
    // The game works the same without it.
  }
}

function newSession(seed: number, deckCount: DeckCount, playerCount: PlayerCount): BrowserGameSession {
  return new BrowserGameSession(seed, { deckCount, playerCount, animationDelayMs: MOVE_DELAY_MS });
}

function parseInputSeed(input: HTMLInputElement | null): number | null {
  const value = input?.value.trim() ?? '';
  if (!/^\d{1,10}$/.test(value)) return null;
  const seed = Number(value);
  return Number.isSafeInteger(seed) && seed <= 0xffff_ffff ? seed : null;
}

// --- Online rooms ----------------------------------------------------------------------------------------

function inviteLink(code: string): string {
  try {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('room', code);
    return url.toString();
  } catch {
    return `?room=${code}`;
  }
}

function renderOnlineBar(snapshot: OnlineSnapshot): string {
  const { room } = snapshot;
  const started = snapshot.state.phase !== 'SETUP';
  const playing = room.status === 'playing' && started && snapshot.state.phase !== 'ROUND_RESULT';
  const option = deckOption(room.playerCount === 4 ? room.deckCount : 1);
  return `<header class="bar">
    <div class="bar-title"><span class="logo">4<i>A</i>4</span><span class="bar-meta">房间 ${escapeHtml(room.code)} · ${room.playerCount} 人 · ${escapeHtml(option.label)}</span></div>
    <nav class="bar-actions" aria-label="游戏工具">
      <button class="chip ${counterOpen ? 'is-on' : ''}" data-action="counter" ${started ? '' : 'disabled'} aria-pressed="${counterOpen}">记牌器</button>
      <button class="chip" data-action="sound" aria-pressed="${!isMuted()}">${isMuted() ? '音效 关' : '音效 开'}</button>
      <button class="chip" data-action="help">规则</button>
      ${playing ? `<button class="chip ${snapshot.auto ? 'is-on' : ''}" data-action="${snapshot.auto ? 'auto-off' : 'auto-on'}" aria-pressed="${snapshot.auto}" ${snapshot.isBusy ? 'disabled' : ''}>托管</button>` : ''}
      <button class="chip" data-action="leave-room" ${snapshot.isBusy ? 'disabled' : ''}>离开</button>
    </nav>
  </header>`;
}

/** The start screen's way into a room with friends; hidden when no cloud environment is set up. */
function renderOnlineEntry(): string {
  if (!onlineAvailable()) return '';
  const code = readRoomCodeFromUrl() ?? '';
  return `<section class="online-entry" aria-labelledby="online-title">
    <h2 id="online-title">和朋友联机</h2>
    <label class="field"><span>昵称</span><input id="nickname-input" maxlength="${NICKNAME_MAX_LENGTH}" autocomplete="nickname" placeholder="朋友看到的名字" value="${escapeHtml(readStorage(NAME_KEY) ?? '')}" /></label>
    <div class="online-actions">
      <button class="btn btn-hint" type="button" data-action="create-room" ${joining ? 'disabled' : ''}>创建房间</button>
      <span class="join-row">
        <input id="room-code" inputmode="numeric" maxlength="${ROOM_CODE_LENGTH}" placeholder="${ROOM_CODE_LENGTH} 位房间号" aria-label="房间号" value="${escapeHtml(code)}" />
        <button class="btn btn-pass" type="button" data-action="join-room" ${joining ? 'disabled' : ''}>加入</button>
      </span>
    </div>
    <p class="online-tip">创建时用上面选的人数和牌；把邀请链接发给朋友，空位开局时由 AI 补上。</p>
  </section>`;
}

/** Seat labels in the room: 1 and 3 are a team, 2 and 4 the other, on a four-seat table. */
function renderLobby(snapshot: BrowserSessionSnapshot): string {
  const info = onlineOf(snapshot);
  if (info === null || info.room.status !== 'lobby') return '';
  const room: RoomView = info.room;
  const busy = snapshot.isBusy;
  const size = room.playerCount;
  const teams = size === 4;
  const humans = room.seats.filter((seat) => seat.kind === 'human').length;
  const option = deckOption(teams ? room.deckCount : 1);
  const seats = room.seats.slice(0, size).map((seat, index) => {
    const empty = seat.kind === 'empty';
    const label = seat.isMe ? `你（${seat.name}）` : empty ? '空位' : seat.name;
    const detail = [seat.isHost ? '房主' : '', empty ? '开局时 AI 补位' : ''].filter(Boolean).join(' · ');
    return `<li class="lobby-seat team-${teams ? index % 2 : index} ${seat.isMe ? 'is-me' : ''} ${empty ? 'is-empty' : ''}">
      <span class="lobby-seat-no">${index + 1} 号</span>
      <span class="lobby-seat-name"><b>${escapeHtml(label)}</b>${detail ? `<small>${escapeHtml(detail)}</small>` : ''}</span>
      ${empty ? `<button class="chip" data-action="seat" data-seat="${index}" ${busy ? 'disabled' : ''}>坐这里</button>` : ''}
    </li>`;
  }).join('');
  const sizeChoice = PLAYER_OPTIONS.map((choice) => `<button class="chip ${choice.playerCount === size ? 'is-on' : ''}" data-action="room-players" data-value="${choice.playerCount}"
      aria-pressed="${choice.playerCount === size}" ${busy || !room.isHost ? 'disabled' : ''}>${escapeHtml(choice.label)}</button>`).join('');
  const deckChoice = teams ? DECK_OPTIONS.map((choice) => `<button class="chip ${choice.deckCount === room.deckCount ? 'is-on' : ''}" data-action="room-deck" data-value="${choice.deckCount}"
      aria-pressed="${choice.deckCount === room.deckCount}" ${busy || !room.isHost ? 'disabled' : ''}>${escapeHtml(choice.label)}</button>`).join('') : '';
  const note = teams
    ? (room.isHost ? '同队的人坐对面：1 号和 3 号一队，2 号和 4 号一队。' : '等房主开始。同队的人坐对面。')
    : (room.isHost ? '各打各的，一副牌，谁先出完谁赢。' : '等房主开始。各打各的，谁先出完谁赢。');
  const link = inviteLink(room.code);
  return `<div class="modal"><section class="panel lobby-panel" role="dialog" aria-modal="true" aria-labelledby="lobby-title">
    <h2 id="lobby-title">房间 <span class="room-code">${escapeHtml(room.code)}</span></h2>
    <p class="result-sub">${size} 人 · ${escapeHtml(teams ? `${option.label} · ${option.summary}` : playerOption(size).summary)} · 已到 ${humans} 位</p>
    <div class="invite-row">
      <input id="invite-link" readonly value="${escapeHtml(link)}" aria-label="邀请链接" />
      <button class="btn btn-hint" data-action="copy-invite">复制邀请</button>
    </div>
    <ol class="lobby-seats">${seats}</ol>
    <div class="lobby-options" aria-label="房间设置">${sizeChoice}${deckChoice ? `<span class="lobby-gap"></span>${deckChoice}` : ''}</div>
    <p class="result-note">${escapeHtml(note)}</p>
    ${snapshot.errorCode ? `<p class="form-error" role="alert">${escapeHtml(errorMessage(snapshot.errorCode))}</p>` : ''}
    <div class="result-actions">
      <button class="btn btn-pass" data-action="leave-room" ${busy ? 'disabled' : ''}>离开</button>
      ${room.isHost ? `<button class="btn btn-play" data-action="start-online" ${busy ? 'disabled' : ''}>${humans < size ? '开始（AI 补位）' : '开始'}</button>` : ''}
    </div>
  </section></div>`;
}

function nicknameFromForm(): string | null {
  const input = root!.querySelector<HTMLInputElement>('#nickname-input');
  const name = [...(input?.value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()].slice(0, NICKNAME_MAX_LENGTH).join('');
  if (name === '') {
    setNotice('先写一个昵称，朋友才知道你是谁。');
    root!.querySelector<HTMLInputElement>('#nickname-input')?.focus();
    return null;
  }
  writeStorage(NAME_KEY, name);
  return name;
}

function showRoomInAddress(code: string | null): void {
  try {
    const url = new URL(window.location.href);
    for (const key of ['seed', 'decks', 'players', 'room']) url.searchParams.delete(key);
    if (code !== null) url.searchParams.set('room', code);
    window.history.replaceState({}, '', url);
  } catch {
    // Embedded pages may refuse this; the room works the same.
  }
}

async function openRoom(open: (transport: RoomTransport, nickname: string) => Promise<RoomResponse>, nickname: string): Promise<void> {
  if (joining || online !== null) return;
  joining = true;
  render(current());
  try {
    const transport = await webTransport();
    const response = await open(transport, nickname);
    if (!response.ok) {
      setNotice(errorMessage(response.code));
      return;
    }
    enterRoom(transport, response);
  } catch {
    setNotice('连不上联机服务器，请稍后再试。');
  } finally {
    joining = false;
    render(current());
  }
}

function enterRoom(transport: RoomTransport, response: Extract<RoomResponse, { ok: true }>): void {
  helpOpen = false;
  landed.clear();
  flash = null;
  online = new OnlineSession(transport, {
    setTimeout: (handler, ms) => window.setTimeout(handler, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
    now: () => Date.now(),
  }, response, { animationDelayMs: MOVE_DELAY_MS, pollMs: 1500, idlePollMs: 3000 });
  if (document.hidden) online.pause();
  writeStorage(ROOM_KEY, response.room.roomId);
  showRoomInAddress(response.room.code);
  unsubscribeOnline = online.subscribe(onSnapshot);
}

function leaveOnline(message: string): void {
  unsubscribeOnline();
  unsubscribeOnline = () => {};
  online?.close();
  online = null;
  landed.clear();
  flash = null;
  writeStorage(ROOM_KEY, null);
  showRoomInAddress(null);
  render(current());
  if (message) setNotice(message);
}

// Every poll is a paid cloud call: none while the page is in the background, and a catch-up on return.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) online?.pause();
  else online?.resume();
});

/** Back into the room this browser was in (a reload), or into the room a shared link names. */
async function resumeOnline(): Promise<void> {
  if (!onlineAvailable()) return;
  const code = readRoomCodeFromUrl();
  const roomId = readStorage(ROOM_KEY);
  if (roomId !== null) {
    try {
      const transport = await webTransport();
      const response = await transport.call({ type: 'sync', roomId, cursor: null });
      if (response.ok && response.room.mySeat !== null && response.room.status !== 'closed' && (code === null || response.room.code === code)) {
        if (online === null) enterRoom(transport, response);
        return;
      }
      writeStorage(ROOM_KEY, null);
    } catch {
      // Offline: stay on the start screen.
      return;
    }
  }
  if (code === null) return;
  const nickname = readStorage(NAME_KEY);
  if (nickname === null || nickname.trim() === '') {
    setNotice(`写个昵称，再点「加入」进入房间 ${code}`);
    return;
  }
  await openRoom((transport, name) => transport.call({ type: 'join', code, nickname: name }), nickname);
}

async function copyInvite(): Promise<void> {
  const input = root!.querySelector<HTMLInputElement>('#invite-link');
  if (input === null) return;
  try {
    await navigator.clipboard.writeText(input.value);
    setNotice('邀请链接已复制，发给朋友吧。');
  } catch {
    input.select();
    setNotice('请长按或手动复制这个链接。');
  }
}

/** Buttons that only exist online, or on the start screen's online entry. True when the action was one of them. */
async function onlineAction(action: string, button: HTMLElement): Promise<boolean> {
  switch (action) {
    case 'create-room': {
      const nickname = nicknameFromForm();
      if (nickname === null) return true;
      const deckCount = chosenPlayerCount === 4 ? chosenDeckCount : 1;
      const playerCount = chosenPlayerCount;
      await openRoom((transport, name) => transport.call({ type: 'create', nickname: name, deckCount, playerCount }), nickname);
      return true;
    }
    case 'join-room': {
      const code = root!.querySelector<HTMLInputElement>('#room-code')?.value.trim() ?? '';
      if (!new RegExp(`^\\d{${ROOM_CODE_LENGTH}}$`).test(code)) {
        setNotice(`房间号是 ${ROOM_CODE_LENGTH} 位数字。`);
        return true;
      }
      const nickname = nicknameFromForm();
      if (nickname === null) return true;
      await openRoom((transport, name) => transport.call({ type: 'join', code, nickname: name }), nickname);
      return true;
    }
  }
  const room = online;
  if (room === null) return false;
  switch (action) {
    case 'seat': {
      const seat = Number(button.dataset.seat);
      if (seat === 0 || seat === 1 || seat === 2 || seat === 3) await room.moveSeat(seat);
      return true;
    }
    case 'room-players': {
      const value = button.dataset.value;
      if (value === '2' || value === '3' || value === '4') await room.setPlayerCount(Number(value) as PlayerCount);
      return true;
    }
    case 'room-deck': {
      const value = button.dataset.value;
      if (value === '1' || value === '2') await room.setDeckCount(Number(value) as DeckCount);
      return true;
    }
    case 'copy-invite': await copyInvite(); return true;
    case 'start-online': {
      unlockAudio();
      await room.start();
      return true;
    }
    case 'auto-on': await room.setAuto(true); return true;
    case 'auto-off': await room.setAuto(false); return true;
    case 'room-lobby': await room.backToLobby(); return true;
    case 'leave-room': {
      const playing = room.view.status === 'playing' && room.state.phase !== 'ROUND_RESULT';
      if (playing && !window.confirm('离开后由 AI 替你打完这局。确定离开吗？')) return true;
      await room.leave();
      leaveOnline('已离开房间。');
      return true;
    }
    default: return false;
  }
}

/** The seconds the viewer has left before the AI plays for them; empty when it is not their decision. */
function renderClock(left: number | null): string {
  return `<span class="dock-clock ${left !== null && left <= 10 ? 'is-urgent' : ''}" ${left === null ? 'hidden' : ''} aria-label="剩余时间">${left ?? ''} 秒</span>`;
}

/** The clock ticks in place, so the hand under the finger is not redrawn every second. */
window.setInterval(() => {
  if (online === null) return;
  const clock = root!.querySelector<HTMLElement>('.dock-clock');
  if (clock === null) return;
  const left = online.snapshot().secondsLeft;
  clock.hidden = left === null;
  const text = `${left ?? ''} 秒`;
  if (clock.textContent !== text) clock.textContent = text;
  clock.classList.toggle('is-urgent', left !== null && left <= 10);
}, 250);

// --- Input -------------------------------------------------------------------------------------------------

root.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.id !== 'start-form') return;
  event.preventDefault();
  unlockAudio();
  const seedInput = form.querySelector<HTMLInputElement>('#seed-input');
  const seed = parseInputSeed(seedInput);
  if (seed === null) {
    const error = form.querySelector<HTMLElement>('#seed-error');
    if (error) error.textContent = '种子要是 0 到 4294967295 之间的整数。';
    seedInput?.focus();
    return;
  }
  const deck = form.querySelector<HTMLInputElement>('input[name="deck"]:checked');
  if (deck !== null) chosenDeckCount = deck.value === '1' ? 1 : 2;
  const players = form.querySelector<HTMLInputElement>('input[name="players"]:checked');
  if (players !== null) chosenPlayerCount = players.value === '2' ? 2 : players.value === '3' ? 3 : 4;
  replaceSession(newSession(seed, chosenDeckCount, chosenPlayerCount));
  const started = await session.start();
  if (!started) setNotice(`无法开始游戏：${session.lastErrorCode ?? '未知错误'}`);
});

/**
 * Dragging across the hand (mouse, pen or finger) picks every card it passes; starting on a picked card
 * clears them instead. In a row the span between the first and the current card is picked; in rank
 * columns, exactly the cards the pointer crosses, so a slide along the bottom picks one of each rank.
 */
let handDrag: {
  pointer: number;
  columns: boolean;
  ids: string[];
  base: string[];
  from: number;
  to: number;
  selecting: boolean;
  visited: Set<string>;
  lastX: number;
  lastY: number;
  moved: boolean;
} | null = null;
/** Set when a drag ends; swallows the click that follows it. Every new press starts clean. */
let suppressCardClick = false;

function handCardAt(x: number, y: number): HTMLElement | null {
  return document.elementFromPoint(x, y)?.closest<HTMLElement>('.hand-card[data-card-id]:not([disabled])') ?? null;
}

root.addEventListener('pointerdown', (event) => {
  suppressCardClick = false;
  unlockAudio();
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  const card = event.target.closest<HTMLElement>('.hand-card[data-card-id]');
  if (card === null || card.hasAttribute('disabled')) return;
  const ids = [...root.querySelectorAll<HTMLElement>('.hand-card[data-card-id]:not([disabled])')].map((element) => element.dataset.cardId ?? '');
  const id = card.dataset.cardId ?? '';
  const from = ids.indexOf(id);
  if (from < 0) return;
  // A mouse press must not start a text selection; a touch must keep its default (the page may scroll).
  if (event.pointerType !== 'touch') event.preventDefault();
  // A touch is captured by the card it started on; release it so moves over other cards hit-test normally.
  if (card.hasPointerCapture(event.pointerId)) card.releasePointerCapture(event.pointerId);
  const base = [...table().selectedCardIds];
  handDrag = {
    pointer: event.pointerId,
    columns: card.closest('.is-columns') !== null,
    ids,
    base,
    from,
    to: from,
    selecting: !base.includes(id),
    visited: new Set([id]),
    lastX: event.clientX,
    lastY: event.clientY,
    moved: false,
  };
});

window.addEventListener('pointermove', (event) => {
  const drag = handDrag;
  if (drag === null || drag.pointer !== event.pointerId) return;
  if (!drag.columns) {
    const index = drag.ids.indexOf(handCardAt(event.clientX, event.clientY)?.dataset.cardId ?? '');
    if (index < 0 || index === drag.to) return;
    drag.to = index;
    drag.moved = true;
    table().setSelection(dragSelection(drag.base, drag.ids, drag.from, index));
    return;
  }
  // Sample the path since the last move, so a quick slide does not skip a column.
  const steps = Math.max(1, Math.ceil(Math.hypot(event.clientX - drag.lastX, event.clientY - drag.lastY) / 8));
  let changed = false;
  for (let step = 1; step <= steps; step += 1) {
    const x = drag.lastX + (event.clientX - drag.lastX) * (step / steps);
    const y = drag.lastY + (event.clientY - drag.lastY) * (step / steps);
    const id = handCardAt(x, y)?.dataset.cardId;
    if (id !== undefined && !drag.visited.has(id)) {
      drag.visited.add(id);
      changed = true;
    }
  }
  drag.lastX = event.clientX;
  drag.lastY = event.clientY;
  if (!changed) return;
  drag.moved = true;
  const next = drag.selecting
    ? [...drag.base, ...[...drag.visited].filter((id) => !drag.base.includes(id))]
    : drag.base.filter((id) => !drag.visited.has(id));
  table().setSelection(next);
});

function endHandDrag(event: PointerEvent): void {
  if (handDrag === null || handDrag.pointer !== event.pointerId) return;
  // The click that follows a drag must not toggle the card it ended on.
  suppressCardClick = handDrag.moved;
  if (handDrag.moved) playSound('select');
  handDrag = null;
}
window.addEventListener('pointerup', endHandDrag);
window.addEventListener('pointercancel', endHandDrag);

root.addEventListener('click', async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLElement>('[data-action]');
  if (button === null || button.hasAttribute('disabled')) return;
  const action = button.dataset.action;
  if (action === 'toggle-card') {
    if (suppressCardClick) {
      suppressCardClick = false;
      return;
    }
    const cardId = button.dataset.cardId;
    if (cardId !== undefined) {
      table().toggleCard(cardId);
      playSound('select');
    }
    return;
  }
  if (action === 'help') { helpOpen = true; render(current()); return; }
  if (action === 'close-help') {
    if (target === button || target === button.parentElement) { helpOpen = false; render(current()); }
    return;
  }
  if (action === 'counter') { counterOpen = !counterOpen; render(current()); return; }
  if (action === 'sound') {
    setMuted(!isMuted());
    unlockAudio();
    render(current());
    return;
  }
  if (action === 'hint') { table().cycleHint(); return; }
  if (action === 'clear') { table().clearSelection(); return; }
  if (action === 'play') {
    if (!await table().playSelection() && (online === null || table().lastErrorCode === null)) setNotice('请选择合法牌型后再出牌。');
    return;
  }
  if (action === 'pass') { await table().pass(); return; }
  if (action === 'confirm-goucha') {
    if (!await table().submitGouCha() && (online === null || table().lastErrorCode === null)) setNotice('请选择要求的同点数牌。');
    return;
  }
  if (action === 'decline-goucha') { await table().declineGouCha(); return; }
  if (action !== undefined && await onlineAction(action, button)) return;
  if (online !== null) return;
  if (action === 'replay') {
    replaceSession(session.replay());
    await session.start();
    return;
  }
  if (action === 'new-game') {
    replaceSession(newSession(Date.now() >>> 0, session.deckCount, session.playerCount));
    return;
  }
});

// Switching the version on the start screen keeps the form as typed.
root.addEventListener('change', (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.checked) return;
  if (input.name === 'deck') chosenDeckCount = input.value === '1' ? 1 : 2;
  if (input.name === 'players') {
    chosenPlayerCount = input.value === '2' ? 2 : input.value === '3' ? 3 : 4;
    // The deck choice only applies to four players.
    const decks = root.querySelector<HTMLElement>('.deck-options[aria-label="牌数"]');
    if (decks !== null) decks.hidden = chosenPlayerCount !== 4;
  }
});

root.addEventListener('keydown', async (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
  if (event.target instanceof HTMLInputElement) {
    // Enter in the room-code field joins; nothing else in a text field is a game key.
    if (event.key === 'Enter' && event.target.id === 'room-code') {
      event.preventDefault();
      root.querySelector<HTMLElement>('[data-action="join-room"]')?.click();
    }
    return;
  }
  if (event.key === 'Escape' && helpOpen) { helpOpen = false; render(current()); return; }
  if (table().state.phase === 'SETUP' || helpOpen) return;
  if (event.key.toLowerCase() === 'h') table().cycleHint();
  if (event.key.toLowerCase() === 'p') await table().pass();
  if (event.key === 'Enter') await table().playSelection();
});

render(current());
void resumeOnline();
