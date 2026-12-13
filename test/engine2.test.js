/* 새 체계(v2) 폐지 이후 연결부 회귀 테스트 — 열람용으로 보관된 과거 v2 표, v2→v1 자동 복귀, 야간 후보·밥교대 예상 */
"use strict";
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');

const isHol = ds => E.dayGroup(ds, false) === 'weekend' || E.isHolidayDate(ds);
/* 보관용 v2 표(예전 앱이 만든 형식) */
function v2Sched(ds, o) {
  return Object.assign({ date: ds, v2: true, workHoliday: isHol(ds), nextWorkHoliday: isHol(E.addDays(ds, 1)),
    assign: { '06:30': 'g0' }, night: { 1: 'g1', 2: 'g2', 3: 'g3', 4: 'g4' }, fixed: { '17:30': 'g5' }, situationId: 's0', prevSituationId: 's1',
    gate: { A: 'g6', B: 'g7' }, nextGate: { A: 'g8', B: 'g9' }, messIds: ['g10', 'g11'], nextMessIds: ['g12', 'g13'], outing: [],
    dayEx: [], nightEx: [], bothEx: [] }, o || {});
}
function v1Workers(prefix, n) {
  const ws = [];
  for (let i = 0; i < n; i++) ws.push(E.normWorker({ id: prefix + i, name: prefix + i, roleReady: true, roleType: i % 2 ? 'duty' : 'situation', canMeal: true, canXmess: true, active: true }, i));
  return ws;
}
function runV1(db, ws, start, days) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const ds = E.addDays(start, i), nds = E.addDays(ds, 1), inp = E.autoInputFor(ds);
    Object.assign(inp, { workHoliday: isHol(ds), nextWorkHoliday: isHol(nds),
      nextDutyId: ws[(2 * (i + 1) + 1) % ws.length].id, nextSituationId: ws[(2 * (i + 1)) % ws.length].id });
    if (!inp.dutyId) inp.dutyId = ws[(2 * i + 1) % ws.length].id;
    if (!inp.situationId) inp.situationId = ws[(2 * i) % ws.length].id;
    const s = E.generateDay(inp); db.schedules[ds] = s; E.invalidateStats(); out.push(s);
  }
  return out;
}

test('v2 연결부: migrate 자동 복귀·과거 v2 표 열람용 보존·통계 격리·편집 키', () => {
  const ws = []; ['s0', 's1'].concat(Array.from({ length: 14 }, (_, i) => 'g' + i)).forEach((id, i) => ws.push({ id, name: id, roleReady: true, roleType: id[0] === 's' ? 'situation' : 'duty', active: true }));
  const db = { version: 2, workers: ws, schedules: {}, prebook: [], holidays: {}, settings: Object.assign(JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS)), { v2: { since: '2027-03-01' } }) };
  const all = [];
  for (let i = 0; i < 5; i++) { const d = E.addDays('2027-03-01', i); db.schedules[d] = v2Sched(d); all.push(db.schedules[d]); }
  // 저장/불러오기(migrate → normSched)를 거치면 settings.v2는 자동 해제(v1 복귀)되지만 과거 v2 표 자체는 열람용으로 보존
  const back = E.migrate(JSON.parse(JSON.stringify(db)));
  const a = all[3], b = back.schedules[a.date];
  ['v2', 'gate', 'nextGate', 'messIds', 'nextMessIds', 'outing', 'fixed', 'assign', 'night'].forEach(k => assert.deepStrictEqual(b[k], a[k], k));
  assert.strictEqual(back.settings.v2, undefined, 'migrate 후 settings.v2가 제거되어야 함');
  // 과거 v2 표는 buildStats와 validateSchedule에서 완전히 무시된다
  E.setDB(back);
  const st = E.buildStats(null);
  assert.strictEqual(st['g0'].denom, 0, '보존된 v2 표는 통계 분모에 잡히면 안 됨');
  assert.strictEqual(st['g0'].hours, 0, '보존된 v2 표는 통계 시간에 잡히면 안 됨');
  assert.strictEqual(E.latestSchedDate(), '2027-03-05', '열람용 v2 표도 최신 날짜에 포함(그 위에 새 표를 덮어쓰지 않게)');
  Object.values(back.schedules).forEach(s => {
    assert.deepStrictEqual(E.validateSchedule(s), [], s.date + ' 보관 v2 표는 검증 경고 없음');
    const h = E.schedHoursByWorker(s);
    Object.entries(s.gate).forEach(([k, id]) => assert.ok(h[id] >= E.v2GateHours(k, s.date)));
    assert.strictEqual(h['s0'], undefined, '면제된 상황병은 근무시간 없음');
    assert.ok(E.personalKeys(s, s.gate.A).some(k => /^R:gate/.test(k)));
    assert.ok(E.personalKeys(s, s.messIds[0]).includes('R:mess'));
  });
  // 편집 키
  const t = JSON.parse(JSON.stringify(b));
  E.schedKeySet(t, 'gateA', 'g9'); assert.strictEqual(E.schedKeyGet(t, 'gateA'), 'g9');
  E.schedKeySet(t, 'mess1', 'g8'); assert.strictEqual(E.schedKeyGet(t, 'mess1'), 'g8');
  E.schedKeySet(t, 'mess0', null); assert.deepStrictEqual(t.messIds, ['g8']);
  E.schedKeySet(t, 'E:20:30', 'g7'); assert.strictEqual(t.fixed['20:30'], 'g7');
});

test('nightPool: 야간 후보 티어 — 실제 야간 근무자는 후보에 있고, 제외 사유가 엔진 규칙과 맞다', () => {
  const ws = v1Workers('np', 20);
  const db = { version: 2, workers: ws, schedules: {}, prebook: [], holidays: {}, settings: JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS)) };
  E.setDB(db);
  const all = runV1(db, ws, '2027-03-01', 21);
  all.forEach((s, i) => {
    const P = E.nightPool(s), ids = P.tiers.flatMap(t => t.list.map(e => e.id)), bl = P.blocked.map(b => b.id);
    assert.deepStrictEqual(P.tiers.map(t => t.key), ['ok', 'c2', 'c3', 'meal']);
    assert.ok(Object.values(s.night).every(id => ids.includes(id)), s.date);
    assert.ok(P.tiers.flatMap(t => t.list).filter(e => e.on).length === Object.values(s.night).filter(Boolean).length);
    [s.dutyId, s.situationId, s.nextDutyId, s.nextSituationId, s.nextMealId].filter(Boolean)
      .forEach(id => assert.ok(bl.includes(id) || Object.values(s.night).includes(id), s.date + ' 역할자 ' + id));
    s.messIds.concat(s.nextMessIds).forEach(id => assert.ok(!P.blocked.some(b => b.id === id && /배식조/.test(b.reason)), s.date + ' 배식조 야간 제외 안 됨 ' + id));
    const tierOf = id => (P.tiers.find(t => t.list.some(e => e.id === id)) || {}).key;
    if (s.mealId && ids.includes(s.mealId) && !(i > 0 && Object.values(all[i - 1].night).includes(s.mealId))) assert.strictEqual(tierOf(s.mealId), 'meal');
    if (i > 0) Object.values(all[i - 1].night).forEach(id => { if (ids.includes(id)) assert.ok(['c2', 'c3'].includes(tierOf(id))); });
    assert.strictEqual(new Set(ids.concat(bl)).size, ids.length + bl.length);   // 한 사람은 한 곳에만
  });
});

test('mealForecast: 실제 데이터는 그대로 두고, 예상 순번이 실제로 근무표를 만들었을 때와 같다', () => {
  const ws = []; for (let i = 0; i < 16; i++) ws.push(E.normWorker({ id: 'm' + i, name: 'm' + i, roleReady: true, roleType: i % 2 ? 'duty' : 'situation', canMeal: true, active: true }, i));
  const db = { version: 2, workers: ws, schedules: {}, prebook: [], holidays: {}, settings: JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS)) };
  E.setDB(db);
  for (let i = 0; i < 5; i++) { const d = E.addDays('2027-03-01', i); db.schedules[d] = E.generateDay(E.autoInputFor(d)); E.invalidateStats(); }
  const before = JSON.stringify(db);
  const F = E.mealForecast('2027-03-04', 7);
  assert.strictEqual(JSON.stringify(E.getDB()), before);
  assert.deepStrictEqual(F.map(x => x.state), ['fixed', 'fixed', 'next', 'guess', 'guess', 'guess', 'guess']);
  assert.strictEqual(F[2].list[0].id, db.schedules['2027-03-05'].nextMealId);
  for (let i = 5; i < 10; i++) { const d = E.addDays('2027-03-01', i); db.schedules[d] = E.generateDay(E.autoInputFor(d)); E.invalidateStats(); }
  F.forEach(x => assert.strictEqual(x.list[0].id, db.schedules[x.date].mealId, x.date));
});

test('v2→v1 자동 복귀: 전날이 보관된 v2 표이면 이어받지 않고 수동 전날 역할 입력으로 v1 생성', () => {
  const ws = []; for (let i = 0; i < 18; i++) ws.push(E.normWorker({ id: 'r' + i, name: 'r' + i, roleReady: true, roleType: i < 6 ? 'situation' : 'duty', canMeal: true, canXmess: true, active: true }, i));
  const db = { version: 2, workers: ws, schedules: {}, prebook: [], holidays: {}, settings: Object.assign(JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS)), { v2: { since: '2027-03-04', gateStart: '2027-03-04' } }) };
  // 과거 v1 표(3/1~3/3) + 보관용 v2 표(3/4) + 구버전 mess/sitday 사전등록
  E.setDB(db);
  for (let i = 0; i < 3; i++) {
    const d = E.addDays('2027-03-01', i);
    db.schedules[d] = { date: d, workHoliday: false, nextWorkHoliday: false, assign: { '06:30': 'r6' }, night: {}, fixed: {}, dutyId: 'r7', situationId: 'r0', mealId: 'r8', messIds: ['r9', 'r10'], activeIds: ws.map(w => w.id), dayEx: [], nightEx: [], bothEx: [] };
  }
  db.schedules['2027-03-04'] = { date: '2027-03-04', v2: true, workHoliday: false, nextWorkHoliday: false, assign: { '06:30': 'r11' }, night: { '1': 'r12' }, fixed: {}, situationId: 'r1', daySitId: 'r2', gate: { A: 'r13', B: 'r14' }, nextGate: {}, messIds: ['r15', 'r16'], nextMessIds: ['r17', 'r11'], activeIds: ws.map(w => w.id), dayEx: [], nightEx: [], bothEx: [] };
  db.prebook.push({ id: 'p1', kind: 'sitday', wid: 'r2', start: '2027-03-05', end: '2027-03-05', note: '' });
  db.prebook.push({ id: 'p2', kind: 'mess', wid: 'r8', start: '2027-03-01', end: '2027-03-07', note: '' });
  db.prebook.push({ id: 'p3', kind: 'duty', wid: 'r10', start: '2027-03-05', end: '2027-03-05', note: '' });
  db.prebook.push({ id: 'p4', kind: 'situation', wid: 'r3', start: '2027-03-05', end: '2027-03-05', note: '' });

  // migrate: settings.v2 삭제, sitday/mess 사전등록 삭제, 보관용 v2 표 유지
  const migrated = E.migrate(JSON.parse(JSON.stringify(db)));
  assert.strictEqual(migrated.settings.v2, undefined);
  assert.deepStrictEqual(migrated.prebook.map(p => p.kind).sort(), ['duty', 'situation']);
  assert.strictEqual(migrated.schedules['2027-03-04'].v2, true);
  E.setDB(migrated);

  // 전날(3/4)이 v2 표이므로 prevV1Sched는 null. latestSchedDate는 v2 표까지 포함한 마지막 표(3/4) → 생성 탭은 3/5를 제안
  assert.strictEqual(E.prevV1Sched('2027-03-05'), null);
  assert.strictEqual(E.latestSchedDate(), '2027-03-04');
  assert.deepStrictEqual(E.prebookConflictsFor(migrated.prebook[0], migrated.schedules['2027-03-04']), []);

  // autoInputFor(3/5)는 전날 v2에서 역할·배식조를 이어받지 않는다 → 전날 역할자 수동 입력 후 정상 생성
  const inp = E.autoInputFor('2027-03-05');
  assert.strictEqual(inp.prevDutyId, null);
  assert.strictEqual(inp.prevSituationId, null);
  assert.ok(!inp.messIds || inp.messIds.length === 0, '전날 v2의 배식조를 이어받지 않아야 함');
  inp.prevDutyId = 'r11'; inp.prevSituationId = 'r1';
  const s = E.generateDay(inp);
  assert.ok(!s.v2);
  assert.strictEqual(s.dutyId, 'r10'); assert.strictEqual(s.situationId, 'r3');
  assert.strictEqual(s.messIds.length, 2);
  assert.strictEqual(s.nextMessIds.length, 2);
  assert.ok(!E.validateSchedule(s).some(m => /인접|이중 야간|금지|열외인데/.test(m)), E.validateSchedule(s).join(' / '));
});


test('최신 근무표: 마지막 표들이 열람용 v2 표여도 근무표 탭·생성 탭이 v2 이전으로 되돌아가지 않는다', () => {
  const ws = v1Workers('lt', 18);
  const db = { version: 2, workers: ws, schedules: {}, prebook: [], holidays: {}, settings: JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS)) };
  E.setDB(db);
  runV1(db, ws, '2027-03-01', 3);                                         // v1: 3/1~3/3
  for (let i = 3; i < 10; i++) { const d = E.addDays('2027-03-01', i); db.schedules[d] = v2Sched(d); }   // 보관 v2: 3/4~3/10
  E.setDB(E.migrate(JSON.parse(JSON.stringify(db))));
  assert.strictEqual(E.latestSchedDate(), '2027-03-10', '근무표 탭은 마지막 표(3/10)를 연다');
  // 생성 탭이 제안하는 3/11은 전날이 v2라 연계 없이 새로 만든다 — v2 표는 그대로
  const inp = E.autoInputFor('2027-03-11'); inp.dutyId = 'lt1'; inp.situationId = 'lt0';
  const s = E.generateDay(inp);
  assert.ok(!s.v2);
  assert.ok(E.getDB().schedules['2027-03-10'].v2);
  // 밥교대 예상도 v2 다음날부터 — 3/11은 전날 표의 '다음날 밥교대'가 아니라 예상
  const F = E.mealForecast('2027-03-09', 5);
  assert.deepStrictEqual(F.map(x => x.state), ['none', 'none', 'guess', 'guess', 'guess']);
});
