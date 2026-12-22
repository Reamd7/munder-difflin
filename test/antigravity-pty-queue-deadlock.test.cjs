'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const loadTs = require('./load-ts.cjs');

const { PtySubmitter, TerminalProbes, UNREADABLE_OPENED_HOLD_MS } = loadTs('src/main/ptySubmit.ts');
const { HookProofRecord } = loadTs('src/main/hookProof.ts');
const { WakeFiling } = loadTs('src/main/wakeFiling.ts');
const {
  ANTIGRAVITY_NO_OUTPUT_READY_MS,
  PTY_FINAL_WAIT_MS,
  promptTail,
  terminalReadySettleMs,
  terminalReadyToReceive
} = loadTs('src/shared/providerAutomation.ts');
const {
  deliverWithAcknowledgement,
  stuckHeadsReleasedByPromptless
} = loadTs('src/renderer/src/hooks/queueDelivery.ts');
const { WorkerWakeWatchdog, isTurnHook } = loadTs('src/main/workerWake.ts');
const { OpenQuestionTracker } = loadTs('src/shared/openQuestion.ts');
const { PtyManager } = loadTs('src/main/pty.ts');
const { FloorInternalBridge } = loadTs('src/main/web/floorInternalBridge.ts');
const { IpcTapRegistry } = loadTs('src/main/web/ipcTap.ts');
const { buildInboxWake } = loadTs('src/shared/hiveNudge.ts');

const RULE = '─'.repeat(40);

function makeHarness({
  provider = 'antigravity',
  agentId = 'agy-1',
  ptyId = 'pty-agy-1',
  probeFn,
  messageText,
  onWrite
} = {}) {
  let clock = 10_000;
  const writes = [];
  const logs = [];
  const proof = new HookProofRecord(() => clock);
  let info = { pid: 4242, cols: 120, rows: 32, hasOutput: true, startedAt: clock };
  const submitter = new PtySubmitter({
    messageText,
    write: (id, data) => {
      writes.push({ id, data, at: clock });
      onWrite?.(id, data, clock, proof);
      return { ok: true };
    },
    info: (id) => (id === ptyId ? info : null),
    probe: (id, grid) => Promise.resolve(
      probeFn ? probeFn(id, grid, clock, writes) : { lines: null, safe: true, pooled: false, opened: false }
    ),
    proof,
    claudeVersion: async () => null,
    log: (entry) => logs.push(entry),
    now: () => clock,
    sleep: async (ms) => { clock += ms; }
  });
  return {
    submitter,
    proof,
    writes,
    logs,
    get info() { return info; },
    setInfo: (next) => { info = next; },
    now: () => clock,
    advance: (ms) => { clock += ms; },
    submit: (text, extra = {}) => submitter.submit({
      ptyId,
      agentId,
      provider,
      text,
      source: 'queue',
      ...extra
    })
  };
}

test('Antigravity does not deadlock on earlier-in-box when first send is unconfirmed in an unopened terminal', async () => {
  let emitOnWrite = false;
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => ({ lines: null, safe: true, pooled: true, opened: false }),
    onWrite: (_id, data, _at, proof) => {
      if (emitOnWrite && data === '\r') proof.note('agy-1', 'PreInvocation');
    }
  });

  // First send on fresh unopened terminal: no hook yet -> unconfirmed.
  const first = await h.submit('first queued task');
  assert.equal(first.outcome, 'unconfirmed');

  // Second send arrives while terminal is still unopened (`lines: null, opened: false`),
  // writes, and gets confirmed via PreInvocation.
  emitOnWrite = true;
  const second = await h.submit('second queued task');
  assert.equal(second.outcome, 'submitted');
  assert.equal(second.proof, 'activity');
  assert.equal(second.behind, undefined);
  assert.equal(h.logs.some((e) => e.reason === 'earlier-in-box'), false);
});

test('Antigravity earlier-in-box hook unlock: PreInvocation or post-window Stop clears unproved even when box appears stuck, while stale Stop does not', async () => {
  let screenReadable = false;
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => (screenReadable
      ? { lines: [RULE, '> first task', RULE], safe: true, pooled: true, opened: true }
      : { lines: null, safe: true, pooled: false, opened: false })
  });

  const first = await h.submit('first task');
  assert.equal(first.outcome, 'unconfirmed');

  // Even when screen STILL looks non-empty with our text, a stale Stop arriving
  // immediately after completedAt (inside PTY_FINAL_WAIT_MS) must NOT clear unproved.
  screenReadable = true;
  h.advance(100);
  h.proof.note('agy-1', 'Stop');
  const blocked = await h.submit('second task');
  assert.equal(blocked.outcome, 'held');
  assert.equal(blocked.behind, true);

  // A Stop arriving well after completedAt + PTY_FINAL_WAIT_MS (subsequent turn completed)
  // DOES clear unproved via the hook path even before reading the box.
  h.advance(PTY_FINAL_WAIT_MS + 500);
  h.proof.note('agy-1', 'Stop');
  const afterStop = await h.submit('second task');
  assert.notEqual(afterStop.outcome, 'held');

  // Verify PreInvocation also clears unproved directly when probe returns null (timeout).
  screenReadable = false;
  let forceTimeout = false;
  const h2 = makeHarness({
    provider: 'antigravity',
    probeFn: () => (forceTimeout ? null : { lines: null, safe: true, pooled: false, opened: false })
  });
  const a = await h2.submit('msg A');
  assert.equal(a.outcome, 'unconfirmed');
  forceTimeout = true;
  h2.advance(50);
  h2.proof.note('agy-1', 'PreInvocation');
  // earlierSendClear clears on PreInvocation before hitting probe; safeToType then hits screen-unread (not earlier-in-box).
  const b = await h2.submit('msg B');
  assert.equal(b.outcome, 'held');
  assert.equal(b.reason, 'screen-unread');
  assert.equal(b.behind, undefined);
});

test('Antigravity still protects against prompt fusion when earlier text IS visibly stuck in the input box', async () => {
  let boxText = 'first task still stuck here';
  let screenReadable = false;
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => {
      if (!screenReadable) return { lines: null, safe: true, pooled: true, opened: false };
      return { lines: [RULE, `> ${boxText}`, RULE], safe: true, pooled: true, opened: true };
    }
  });

  const first = await h.submit(boxText);
  assert.equal(first.outcome, 'unconfirmed');

  // Now the screen is readable and shows the earlier text STILL sitting in the box:
  // earlierSendClear presses Enter once, still sees it stuck, and holds with behind: true.
  screenReadable = true;
  const writesBefore = h.writes.length;
  const second = await h.submit('second message that must not fuse');
  assert.equal(second.outcome, 'held');
  assert.equal(second.behind, true);
  assert.equal(h.writes.length, writesBefore + 1, 'presses Enter once on the earlier stuck text');
  assert.equal(h.writes[writesBefore].data, '\r');
  assert.ok(!h.writes.some((w) => w.data.includes('second message')), 'second message must NOT be typed onto stuck text');

  // Once PreInvocation arrives proving the earlier text was finally taken, the next pass delivers cleanly.
  h.proof.note('agy-1', 'PreInvocation');
  boxText = '';
  const third = await h.submit('second message that must not fuse');
  assert.notEqual(third.outcome, 'held');
  assert.ok(h.writes.some((w) => w.data.includes('second message')));
});

test('Withdrawn non-Claude message never clears onto a non-empty box or unread screen, but unlocks after a subsequent turn on non-box TUIs', async () => {
  let probeVal = { lines: null, safe: true, pooled: false, opened: false };
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => probeVal
  });

  const first = await h.submit('long withdrawn message', { ref: 'ref-w1' });
  assert.equal(first.outcome, 'unconfirmed');
  assert.equal(h.submitter.withdraw('ref-w1'), true);

  // Case 1: box is readable and non-empty with clipped/different text (holdsEarlier=false, raw!==null).
  // Must NOT clear withdrawn and type B onto it!
  probeVal = { lines: [RULE, '> clipped leftover text', RULE], safe: true, pooled: true, opened: true };
  const r1 = await h.submit('next message', { ref: 'ref-w2' });
  assert.equal(r1.outcome, 'held');
  assert.equal(r1.behind, true);
  assert.ok(!h.writes.some((w) => w.data.includes('next message')));

  // Case 2: unopened/unread screen (`lines: null`) while withdrawn -> must stay held.
  probeVal = { lines: null, safe: true, pooled: false, opened: false };
  const r2 = await h.submit('next message', { ref: 'ref-w2' });
  assert.equal(r2.outcome, 'held');
  assert.equal(r2.behind, true);

  // Case 3: non-box TUI (`lines` readable, `raw === null`) -> stays held before turn,
  // stays held on a stale prior-turn PostInvocation (+50ms) or early Stop, and
  // unlocks only after PreInvocation or a Stop well past PTY_FINAL_WAIT_MS.
  probeVal = { lines: ['Antigravity prompt >'], safe: true, pooled: true, opened: true };
  const r3 = await h.submit('next message', { ref: 'ref-w2' });
  assert.equal(r3.outcome, 'held');
  assert.equal(r3.behind, true);

  h.advance(50);
  h.proof.note('agy-1', 'PostInvocation');
  const r3b = await h.submit('next message', { ref: 'ref-w2' });
  assert.equal(r3b.outcome, 'held', 'stale PostInvocation must NOT clear withdrawn non-box TUI');
  assert.equal(r3b.behind, true);

  h.advance(PTY_FINAL_WAIT_MS + 500);
  h.proof.note('agy-1', 'Stop');
  const r4 = await h.submit('next message', { ref: 'ref-w2' });
  assert.notEqual(r4.outcome, 'held');
  assert.ok(h.writes.some((w) => w.data.includes('next message')));
});

test('OpenCode non-empty non-matching input box stays held instead of fusing onto leftover text', async () => {
  let boxLine = '┃ clipped earlier text';
  let screenReadable = false;
  const h = makeHarness({
    provider: 'opencode',
    agentId: 'oc-1',
    ptyId: 'pty-oc-1',
    probeFn: () => (screenReadable
      ? { lines: ['', boxLine, '┃ Build · OpenCode', '╹' + '▀'.repeat(20)], safe: true, pooled: true, opened: true }
      : { lines: null, safe: true, pooled: false, opened: false })
  });

  const first = await h.submit('completely different tail xyz');
  assert.equal(first.outcome, 'unconfirmed');

  screenReadable = true;
  const blocked = await h.submit('second opencode message');
  assert.equal(blocked.outcome, 'held');
  assert.equal(blocked.behind, true);

  boxLine = '┃ ';
  const cleared = await h.submit('second opencode message');
  assert.notEqual(cleared.outcome, 'held');
  assert.ok(h.writes.some((w) => w.data.includes('second opencode message')));
});

test('Opened non-Claude terminal with lines: null holds during transient resize (< UNREADABLE_OPENED_HOLD_MS) then unblocks instead of permanent deadlock on detached panes', async () => {
  let probeVal = { lines: null, safe: true, pooled: false, opened: false };
  const h = makeHarness({
    provider: 'omp',
    agentId: 'omp-1',
    ptyId: 'pty-omp-1',
    probeFn: () => probeVal
  });

  const first = await h.submit('first omp message');
  assert.equal(first.outcome, 'unconfirmed');

  // Terminal IS opened (and stays opened=true once ever viewed, even when detached),
  // with lines: null (e.g. 150ms resize coalescer or Web-client grid mismatch).
  probeVal = { lines: null, safe: true, pooled: true, opened: true };
  const duringResize = await h.submit('second omp message');
  assert.equal(duringResize.outcome, 'held');
  assert.equal(duringResize.behind, true);

  // Still inside the transient window -> stays held.
  h.advance(UNREADABLE_OPENED_HOLD_MS - 500);
  const stillHeld = await h.submit('second omp message');
  assert.equal(stillHeld.outcome, 'held');
  assert.equal(stillHeld.behind, true);

  // Past UNREADABLE_OPENED_HOLD_MS with opened STILL true (detached pane) -> unblocks cleanly!
  h.advance(600);
  const after = await h.submit('second omp message');
  assert.notEqual(after.outcome, 'held');
  assert.ok(h.writes.some((w) => w.data.includes('second omp message')));
});

test('Codex earlierSendClear preserves unproved while a popup covers the composer and avoids permanent deadlock after popup closes', async () => {
  let screen = null;
  const h = makeHarness({
    provider: 'codex',
    agentId: 'codex-1',
    ptyId: 'pty-codex-1',
    probeFn: () => ({ lines: screen, safe: true, pooled: true, opened: true })
  });

  // First send ends unconfirmed with unreadable screen.
  const first = await h.submit('first codex prompt');
  assert.equal(first.outcome, 'unconfirmed');

  // Unreadable screen (`lines: null`) on Codex -> must hold and NOT delete unproved.
  const heldNull = await h.submit('second codex prompt');
  assert.equal(heldNull.outcome, 'held');
  assert.equal(heldNull.behind, true);

  // Popup covers Codex composer (`codexStillPending === null`) -> must hold and NOT delete unproved!
  screen = [
    '│ >_ OpenAI Codex (v0.153.4)',
    '│ model: gpt-5.6-sol',
    '╰────────────────────────────',
    '› first codex prompt',
    '',
    'Press Enter to confirm or Esc to cancel'
  ];
  const heldPopup = await h.submit('second codex prompt');
  assert.equal(heldPopup.outcome, 'held');
  assert.equal(heldPopup.behind, true);

  // Popup closes and Message A is STILL in Codex's composer:
  // Because unproved was NOT deleted, earlierSendClear presses Enter once on Message A!
  screen = [
    '› first codex prompt',
    '',
    '? for shortcuts'
  ];
  const writesBefore = h.writes.length;
  const pressedEarlier = await h.submit('second codex prompt');
  assert.equal(pressedEarlier.outcome, 'held');
  assert.equal(pressedEarlier.behind, true);
  assert.equal(h.writes.length, writesBefore + 1, 'earlierSendClear pressed Enter on stuck Codex message');
  assert.equal(h.writes[writesBefore].data, '\r');

  // Once Codex composer is empty, second message delivers cleanly.
  screen = [
    '› Ask Codex to do anything',
    '',
    '? for shortcuts'
  ];
  const delivered = await h.submit('second codex prompt');
  assert.notEqual(delivered.outcome, 'held');
  assert.ok(h.writes.some((w) => w.data.includes('second codex prompt')));
});

test('Claude keeps strict earlier-in-box hold AND never blindly presses Enter on pre-warmed (pooled, unopened) empty terminals', async () => {
  let probeVal = { lines: [RULE, '> ', RULE], safe: true, pooled: true, opened: false };
  const h = makeHarness({
    provider: 'claude',
    agentId: 'claude-1',
    ptyId: 'pty-claude-1',
    probeFn: () => probeVal
  });
  h.proof.note('claude-1', 'SessionStart');
  const first = await h.submit('claude msg 1');
  assert.equal(first.outcome, 'unconfirmed');

  // 1) Pre-warmed Claude terminal (`pooled: true, opened: false`) with readable empty box -> pressOnly MUST NOT press!
  const writesBeforePress = h.writes.length;
  const pressRes = await h.submit('claude msg 1', { pressOnly: true });
  assert.equal(pressRes.presses, 0, 'pre-warmed Claude with empty box must not receive blind Enter');
  assert.equal(h.writes.length, writesBeforePress);

  // 2) Unreadable screen on Claude still holds earlier-in-box.
  probeVal = { lines: null, safe: true, pooled: true, opened: true };
  const second = await h.submit('claude msg 2');
  assert.equal(second.outcome, 'held');
  assert.equal(second.behind, true);
});

test('Antigravity pressOnly presses on unopened background terminals, refuses blind Enters on opened terminals with unreadable/non-box screens, and presses when stuck text is visible', async () => {
  let probeVal = { lines: null, safe: true, pooled: true, opened: false };
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => probeVal
  });

  await h.submit('stuck agy prompt');
  h.proof.note('agy-1', 'PreInvocation'); // activate hookChannel

  // 1) Unopened background terminal (`pooled: true, opened: false, lines: null`) -> presses Enter.
  const r1 = await h.submit('stuck agy prompt', { pressOnly: true });
  assert.ok(r1.presses >= 1);

  // 2) Opened terminal (`opened: true`) with unrecognized non-box TUI (`submitStillPending === null`):
  //    automatic pressOnly refuses blind Enters, while explicit operator "Press Return" (`forcePress: true`) presses!
  probeVal = { lines: ['Antigravity > some menu'], safe: true, pooled: true, opened: true };
  const r2 = await h.submit('stuck agy prompt', { pressOnly: true });
  assert.equal(r2.presses, 0, 'automatic pressOnly must not spam blind Enters into an opened non-box terminal');
  const r2Manual = await h.submit('stuck agy prompt', { pressOnly: true, forcePress: true });
  assert.ok(r2Manual.presses >= 1, 'explicit operator Press Return (forcePress) must press on opened non-box TUI');

  // 3) Opened terminal (`opened: true`) with readable empty box -> refuses even with forcePress.
  probeVal = { lines: [RULE, '> ', RULE], safe: true, pooled: true, opened: true };
  const r3 = await h.submit('stuck agy prompt', { pressOnly: true, forcePress: true });
  assert.equal(r3.presses, 0);

  // 4) Opened terminal (`opened: true`) with our text visibly in box -> presses Enter.
  probeVal = { lines: [RULE, '> stuck agy prompt', RULE], safe: true, pooled: true, opened: true };
  const r4 = await h.submit('stuck agy prompt', { pressOnly: true });
  assert.ok(r4.presses >= 1);
});

test('F30 Antigravity PID restart: replacement process startup PreInvocation does NOT falsely mark dead process message as submitted', async () => {
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => ({ lines: null, safe: true, pooled: false, opened: false })
  });

  // Type message into PID 4242.
  await h.submit('important human request');
  h.advance(1000);

  // PID 4242 dies and is replaced by PID 9999 starting now.
  const replacedAt = h.now();
  h.setInfo({ pid: 9999, cols: 120, rows: 32, hasOutput: true, startedAt: replacedAt });

  // PID 9999 runs its `-i` startup prompt and emits PreInvocation AFTER replacedAt.
  h.advance(200);
  h.proof.note('agy-1', 'PreInvocation');

  // pressOnly must report `gone` (F30), NEVER `submitted`!
  const res = await h.submit('important human request', { pressOnly: true });
  assert.equal(res.outcome, 'gone');

  // Conversely, if PreInvocation fired BEFORE replacement started, pressOnly recognises it as submitted.
  const h2 = makeHarness({
    provider: 'antigravity',
    probeFn: () => ({ lines: null, safe: true, pooled: false, opened: false })
  });
  await h2.submit('request sent before exit');
  h2.advance(500);
  h2.proof.note('agy-1', 'PreInvocation'); // strictly before replacement
  h2.advance(500);
  h2.setInfo({ pid: 8888, cols: 120, rows: 32, hasOutput: true, startedAt: h2.now() });
  const res2 = await h2.submit('request sent before exit', { pressOnly: true });
  assert.equal(res2.outcome, 'submitted');
  assert.equal(res2.proof, 'hook');
});

test('fileBackedMessage rewritten text propagates typedTail through SubmitResult and deliverWithAcknowledgement', async () => {
  const rewritten = 'Read the entire UTF-8 file and respond to the complete message it contains: "C:\\\\hive\\\\agents\\\\agy-1\\\\queued-messages\\\\deadbeef1234.txt"';
  const h = makeHarness({
    provider: 'antigravity',
    messageText: () => rewritten,
    probeFn: () => ({ lines: null, safe: true, pooled: false, opened: false })
  });

  let ackProved = null;
  let ackTail = null;
  const delivered = await deliverWithAcknowledgement(
    () => h.submit('a very long\nmultiline message'),
    (proved, tail) => { ackProved = proved; ackTail = tail; }
  );
  assert.equal(delivered, true);
  assert.equal(ackProved, false);
  assert.equal(ackTail, promptTail(rewritten));
  // Ensure the tail is NEVER written to log.jsonl
  assert.equal(h.logs.some((e) => 'typedTail' in e), false);
});

test('Antigravity terminalReadyToReceive uses bounded no-output fallback and waitReady honors existing process age', async () => {
  assert.equal(terminalReadySettleMs('antigravity'), 1200);
  assert.equal(terminalReadyToReceive(false, 400, 'antigravity'), false);
  assert.equal(terminalReadyToReceive(false, ANTIGRAVITY_NO_OUTPUT_READY_MS - 1, 'antigravity'), false);
  assert.equal(terminalReadyToReceive(false, ANTIGRAVITY_NO_OUTPUT_READY_MS, 'antigravity'), true);
  assert.equal(terminalReadyToReceive(true, 1199, 'antigravity'), false);
  assert.equal(terminalReadyToReceive(true, 1200, 'antigravity'), true);
  assert.equal(terminalReadyToReceive(undefined, 1200, 'antigravity'), true);

  // Already-running process (started 60s ago with hasOutput=true) is ready immediately on first submit (0ms wait).
  const h = makeHarness({
    provider: 'antigravity',
    probeFn: () => ({ lines: null, safe: true, pooled: false, opened: false }),
    onWrite: (_id, data, _at, proof) => { if (data === '\r') proof.note('agy-1', 'PreInvocation'); }
  });
  h.advance(60_000);
  const startClock = h.now();
  const r = await h.submit('instant send to warmed process');
  assert.equal(r.outcome, 'submitted');
  // Only the 240ms submit delay elapsed, not an extra 1200ms settle wait.
  assert.ok(h.now() - startClock < 1000, `expected <1000ms for already-warmed process, got ${h.now() - startClock}ms`);
});

test('FloorInternalBridge real WebSocket probe readiness, unmount safety, Desktop non-mirroring, and dead-client suspension', async () => {
  const tap = new IpcTapRegistry();
  const fakeIpc = { handle: () => {}, on: () => {} };
  tap.install(fakeIpc);
  const replies = [];
  fakeIpc.on('terminal:probe:reply', (_e, msg) => replies.push(msg));
  fakeIpc.handle('pty:write', () => ({ ok: true }));

  const bridge = new FloorInternalBridge({
    tap,
    getCompanyId: () => 'test-co',
    getCompanyName: () => 'Test',
    getHarnessHome: () => null,
    getRoster: () => null,
    getAppVersion: () => '0.6.0'
  });
  const info = await bridge.start();
  const mgr = new PtyManager();
  mgr.setBroadcastTap((ch, payload) => bridge.emitPtyEvent(ch, payload));

  try {
    // 1) 0 Web clients -> sendToOwner returns false -> TerminalProbes resolves undefined immediately.
    const probes = new TerminalProbes();
    assert.equal(await probes.request((id) => mgr.sendToOwner('pty-1', 'terminal:probe', { id }), 50), undefined);

    // Connect a real WebSocket client (simulating WebShell loading BEFORE <App /> mounts).
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/internal/ws`, {
      headers: { 'x-floor-secret': info.secret }
    });
    const received = [];
    ws.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8'))));
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

    // 2) Connected WS that has NOT sent terminal:probe:ready -> must NOT be probed!
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 10, ptyId: 'pty-1', cols: 80, rows: 24 }), false);

    // 3) Client mounts <App /> and announces terminal:probe:ready { ready: true }.
    ws.send(JSON.stringify({ type: 'send', channel: 'terminal:probe:ready', args: [{ ready: true }] }));
    await new Promise((r) => setTimeout(r, 30));

    // Desktop ipcTap broadcast (`fromDirectPtyTap = false`) must NOT mirror terminal:probe to Web.
    tap.emitBroadcast('terminal:probe', [{ id: 11, ptyId: 'pty-1', cols: 80, rows: 24 }]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(received.filter((m) => m.channel === 'terminal:probe').length, 0);

    // Direct headless emitPtyEvent (`fromDirectPtyTap = true`) DOES reach the ready Web client.
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 12, ptyId: 'pty-1', cols: 80, rows: 24 }), true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(received.filter((m) => m.channel === 'terminal:probe').length, 1);

    // Reply keeps client healthy.
    ws.send(JSON.stringify({ type: 'send', channel: 'terminal:probe:reply', args: [{ id: 12, lines: null, safe: true, pooled: false }] }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(replies.length, 1);

    // 4) Concurrent probes timing out together in ONE brief blip count as only 1 missed window (not premature suspension).
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 13, ptyId: 'pty-1', cols: 80, rows: 24 }), true);
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 14, ptyId: 'pty-1', cols: 80, rows: 24 }), true);
    await new Promise((r) => setTimeout(r, 350));
    // A LATE reply to expired probe 13 (350ms > 300ms deadline) must NOT reset the miss counter!
    ws.send(JSON.stringify({ type: 'send', channel: 'terminal:probe:reply', args: [{ id: 13, lines: null, safe: true, pooled: false }] }));
    await new Promise((r) => setTimeout(r, 20));
    // Still only 1 missed window so probe 15 is sent; missing probe 15 completes the 2nd consecutive window -> suspended!
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 15, ptyId: 'pty-1', cols: 80, rows: 24 }), true);
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 16, ptyId: 'pty-1', cols: 80, rows: 24 }), false,
      'slow/stalled Web client must be suspended after 2 consecutive timed-out probe windows');

    // A LATE reply to expired probe 15 (after suspension) must NOT un-suspend the client!
    ws.send(JSON.stringify({ type: 'send', channel: 'terminal:probe:reply', args: [{ id: 15, lines: null, safe: true, pooled: false }] }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 17, ptyId: 'pty-1', cols: 80, rows: 24 }), false,
      'late reply must never un-suspend a slow client');

    // Automatic xterm terminal report (`pty:write` with wake=false) must NOT un-suspend the client!
    ws.send(JSON.stringify({ type: 'invoke', id: 1001, channel: 'pty:write', args: ['pty-1', '\x1b[1;1R', false] }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 18, ptyId: 'pty-1', cols: 80, rows: 24 }), false,
      'automatic terminal report (wake=false) must never un-suspend a stalled client');

    // Genuine human typing (`pty:write` with wake=true) DOES re-arm probing!
    ws.send(JSON.stringify({ type: 'invoke', id: 1002, channel: 'pty:write', args: ['pty-1', 'a', true] }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 19, ptyId: 'pty-1', cols: 80, rows: 24 }), true);

    // 5) Unmounting (`ready: false`, e.g. RootBoundary crash) clears probe readiness immediately.
    ws.send(JSON.stringify({ type: 'send', channel: 'terminal:probe:ready', args: [{ ready: false }] }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mgr.sendToOwner('pty-1', 'terminal:probe', { id: 20, ptyId: 'pty-1', cols: 80, rows: 24 }), false);

    ws.close();
  } finally {
    await bridge.stop();
  }
});

test('stuckHeadsReleasedByPromptless unlocks plain stuck heads but NEVER unlocks moved or boxGone heads', () => {
  const queues = {
    'agy-plain': [{ id: 'm1', stuck: { agentId: 'agy-1', typedAt: 1000, tail: 'abc' } }, { id: 'm2' }],
    'agy-moved': [{ id: 'm-moved', stuck: { agentId: 'agy-1', typedAt: 1000, tail: 'def', moved: true } }],
    'agy-gone': [{ id: 'm-gone', stuck: { agentId: 'agy-1', typedAt: 1000, tail: 'ghi', boxGone: true } }],
    'agy-other': [{ id: 'm3', stuck: { agentId: 'agy-2', typedAt: 1000, tail: 'jkl' } }],
    'agy-future': [{ id: 'm4', stuck: { agentId: 'agy-1', typedAt: 5000, tail: 'mno' } }]
  };
  assert.deepEqual(stuckHeadsReleasedByPromptless(queues, 'agy-1', 2000), [
    { queueId: 'agy-plain', messageId: 'm1' }
  ]);
  assert.deepEqual(stuckHeadsReleasedByPromptless(queues, undefined, 2000), []);
});

test('WakeFiling promotes a stuck Antigravity wake in inBox on PreInvocation and files its mail on PostInvocation', () => {
  let clock = 10_000;
  const filed = [];
  const wf = new WakeFiling({
    file: (agentId, ids) => filed.push({ agentId, ids }),
    promptSeen: () => false,
    now: () => clock
  });

  const wakeText = buildInboxWake(
    [{ id: 'msg-101', from: 'god', act: 'request', subject: 'check', body: 'please check build' }],
    null,
    { oneLine: true, selfFile: false }
  ).text;
  wf.noteTyped('agy-1', wakeText, { outcome: 'stuck', ms: 500 });
  // While stuck in box, mail is not yet carried.
  assert.equal(wf.pending('agy-1', [{ id: 'msg-101' }]).length, 1);

  // Late PreInvocation promotes inBox -> awaiting (proved) and names msg-101.
  clock += 1000;
  wf.noteHook('agy-1', 'PreInvocation');
  assert.equal(wf.pending('agy-1', [{ id: 'msg-101' }]).length, 0);

  // PostInvocation finishes the turn and files msg-101 to inbox/.done.
  clock += 1000;
  wf.noteHook('agy-1', 'PostInvocation');
  assert.deepEqual(filed, [{ agentId: 'agy-1', ids: ['msg-101'] }]);

  // trigger-prompt-058: a `moved: true` wake MUST stay in doubt (unconfirmed) and
  // NEVER be auto-proved or filed by a resumed turn's PreInvocation + PostInvocation!
  const movedText = buildInboxWake(
    [{ id: 'msg-202', from: 'god', act: 'request', subject: 'moved', body: 'may have hit dialog' }],
    null,
    { oneLine: true, selfFile: false }
  ).text;
  wf.noteTyped('agy-1', movedText, { outcome: 'unconfirmed', ms: 500, moved: true });
  clock += 1000;
  wf.noteHook('agy-1', 'PreInvocation');
  clock += 1000;
  wf.noteHook('agy-1', 'PostInvocation');
  assert.deepEqual(filed, [{ agentId: 'agy-1', ids: ['msg-101'] }], 'moved wake must NOT be filed on PreInvocation+PostInvocation');
  assert.equal(wf.unconfirmed('agy-1', [{ id: 'msg-202' }]).length, 1);
});

test('WorkerWakeWatchdog handles same-millisecond PostInvocation, and HookProofRecord / OpenQuestionTracker close holds on Antigravity turns', () => {
  assert.equal(isTurnHook('PreInvocation'), true);
  assert.equal(isTurnHook('PostInvocation'), true);

  const w = new WorkerWakeWatchdog();
  const now = 10_000_000;
  w.noteHook('agy-1', 'PreInvocation', undefined, now);
  assert.equal(w.openTurn('agy-1', now), true);

  // Same-millisecond PostInvocation must NOT be dropped by a strict `>` timestamp guard.
  w.noteHook('agy-1', 'PostInvocation', undefined, now);
  assert.equal(w.openTurn('agy-1', now), false);

  // HookProofRecord.askOpen clears on Antigravity PreInvocation / PostInvocation.
  const proof = new HookProofRecord(() => now);
  proof.note('agy-1', 'Notification', undefined, { message: 'Agent needs your permission to run' });
  assert.equal(proof.askOpen('agy-1'), true);
  proof.note('agy-1', 'PreInvocation');
  assert.equal(proof.askOpen('agy-1'), false);

  // OpenQuestionTracker closes on Antigravity PostInvocation.
  const oq = new OpenQuestionTracker();
  oq.note('agy-1', 'PreToolUse', 'AskUserQuestion');
  assert.equal(oq.isOpen('agy-1'), true);
  oq.note('agy-1', 'PostInvocation', undefined);
  assert.equal(oq.isOpen('agy-1'), false);
});
