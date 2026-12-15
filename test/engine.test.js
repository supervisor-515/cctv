/* ============================================================
   배정 엔진 회귀 테스트 — node --test 로 실행
   하드 제약(인접 금지·이중 야간 금지·전날 야간자 아침 금지·열외 준수)이
   어떤 입력에서도 깨지지 않는지를 중심으로 검증한다.
   ============================================================ */
"use strict";
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');

/* 절대 허용되지 않는 위반 메시지 (완화 사다리로도 허용 안 됨)
   — '야간 연속(전날 야간 → …)'은 tier3 완화로 허용되므로 제외 */
const HARD = /인접 슬롯 연속근무|이중 야간 금지|에 배정됨\(금지\)|주간열외인데|야간\/전체열외인데|시간대 열외인데|날짜경계 연속근무/;

function freshDB(over = {}) {
  return Object.assign({
    version: 2, lastBackupAt: null, workers: [], schedules: {}, prebook: [], holidays: {},
    settings: JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS))
  }, over);
}
// 근무자 id를 고정 순번으로 준다 — 무작위 id면 동점 처리 순서가 실행마다 바뀌어 결과가 흔들린다
let workerSeq = 0;
function mkWorker(name, opts = {}) {
  const i = workerSeq++;
  return E.normWorker(Object.assign({ id: 't' + i, name, roleReady: true, roleType: 'duty', canMeal: true, active: true }, opts), i);
}
// id는 부대 안에서만 고유하면 되므로 앞선 테스트와 무관한 고정값을 준다(prefix로 시행마다 다르게)
function roster(n, recruits = 0, prefix = 'w') {
  const ws = [];
  for (let i = 0; i < n; i++) ws.push(mkWorker('W' + i, { id: prefix + i, roleType: i % 2 ? 'duty' : 'situation' }));
  for (let i = 0; i < recruits; i++) ws.push(mkWorker('R' + i, { id: prefix + 'r' + i, roleReady: false }));
  return ws;
}
/* 표 한 장에서 wid가 배정된 주간 슬롯 목록 */
function daySlotsOf(s, wid) {
  return E.DAY_SLOTS.filter(sl => (s.assign && s.assign[sl] === wid) || (s.fixed && s.fixed[sl] === wid));
}

/* ---------- 날짜/그룹 유틸 ---------- */
test('addDays: 월말·연말 경계', () => {
  assert.equal(E.addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(E.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(E.addDays('2026-03-01', -1), '2026-02-28');
});

test('dayGroup/nightGroup/mealGroup 분류', () => {
  assert.equal(E.dayGroup('2026-06-15', false), 'mtth');   // 월
  assert.equal(E.dayGroup('2026-06-17', false), 'wed');    // 수
  assert.equal(E.dayGroup('2026-06-19', false), 'fri');    // 금
  assert.equal(E.dayGroup('2026-06-20', false), 'weekend');// 토
  assert.equal(E.dayGroup('2026-06-15', true), 'weekend'); // 휴무일 지정 시
  assert.equal(E.nightGroup('2026-06-19', false), 'holiday'); // 다음날 토요일
  assert.equal(E.nightGroup('2026-06-15', false), 'weekday');
  assert.equal(E.nightGroup('2026-06-15', true), 'holiday');  // 다음날 휴무 지정
  assert.equal(E.mealGroup('2026-06-20', false), 'weekend');
});

test('내장 공휴일이 autoInputFor의 휴무 판정에 반영된다', () => {
  E.setDB(freshDB({ workers: roster(10) }));
  const inp = E.autoInputFor('2026-08-17'); // 광복절 대체공휴일(월)
  assert.equal(inp.workHoliday, true);
});

/* ---------- 마이그레이션/정규화 ---------- */
test('migrate: 구버전(people 배열·schedules 배열) 호환', () => {
  const out = E.migrate({
    people: [{ name: '갑', roleType: 'duty' }],
    schedules: [{ date: '2026-01-05', assign: {} }],
    settings: { weights: { avgHours: 9 } }
  });
  assert.equal(out.workers.length, 1);
  assert.equal(out.workers[0].roleReady, true);
  assert.ok(out.schedules['2026-01-05']);
  assert.equal(out.settings.weights.avgHours, 9);
  assert.equal(out.settings.weights.slotRate, E.DEFAULT_WEIGHTS ? E.DEFAULT_WEIGHTS.slotRate : 5.0);
});

test('normPrebook: 필수값 누락 → null, end<start 보정', () => {
  assert.equal(E.normPrebook(null), null);
  assert.equal(E.normPrebook({ kind: 'vacation', start: '2026-01-01' }), null); // wid 없음
  const p = E.normPrebook({ kind: 'vacation', wid: 'x', start: '2026-01-10', end: '2026-01-05' });
  assert.equal(p.end, '2026-01-10');
});

/* ---------- 단일 생성: 완전 배정 + 하드 제약 ---------- */
test('generateDay: 충분한 인원이면 전 슬롯 배정 + 하드 위반 없음', () => {
  E.setDB(freshDB({ workers: roster(14) }));
  const ds = '2026-06-15';
  const s = E.generateDay(E.autoInputFor(ds));
  E.getDB().schedules[ds] = s; E.invalidateStats();
  const issues = E.validateSchedule(s);
  assert.deepEqual(issues.filter(m => HARD.test(m)), []);
  assert.deepEqual(issues.filter(m => /미배정/.test(m)), []);
  E.DAY_SLOTS.forEach(sl => assert.ok(s.assign[sl] || (s.fixed && s.fixed[sl]), sl + ' 비어 있음'));
  [1, 2, 3, 4].forEach(b => assert.ok(s.night[b], b + '번초 비어 있음'));
});

test('generateDay: 주간 열외(dayEx)·전체 열외(bothEx) 준수', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-16';
  const inp = E.autoInputFor(ds);
  inp.dayEx = [ws[0].id];
  inp.bothEx = [ws[1].id];
  const s = E.generateDay(inp);
  assert.deepEqual(daySlotsOf(s, ws[0].id), [], '주간 열외자가 주간에 배정됨');
  assert.deepEqual(daySlotsOf(s, ws[1].id), [], '전체 열외자가 주간에 배정됨');
  assert.ok(!Object.values(s.night).includes(ws[1].id), '전체 열외자가 야간에 배정됨');
});

/* ---------- 시간대 열외 (slotEx) ---------- */
test('normSlotEx: 모르는 단위·빈 목록·중복을 걸러낸다', () => {
  const s = E.normSched({ slotEx: { a: ['06:30', '06:30', 'N2', '17:30', 'zzz'], b: [], c: 'nope' } });
  assert.deepEqual(s.slotEx, { a: ['06:30', 'N2'] });
});

test('EX_BANDS: 아침·오전·오후가 주간 11칸을 겹침 없이 덮는다', () => {
  const day = E.EX_BANDS.filter(b => b.id !== 'night').reduce((a, b) => a.concat(b.units), []);
  assert.deepEqual(day, E.DAY_SLOTS);
  assert.equal(new Set(E.EX_UNITS).size, E.DAY_SLOTS.length + 4);
});

test('시간대 열외: 지정한 주간 칸에는 안 들어가고 나머지 칸에는 그대로 들어간다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-16';
  const morning = E.EX_BANDS.find(b => b.id === 'morning').units;   // 06:30~08:30
  const inp = E.autoInputFor(ds);
  inp.slotEx = { [ws[0].id]: morning.slice() };
  const s = E.generateDay(inp);
  morning.forEach(sl => {
    assert.notEqual(s.assign[sl], ws[0].id, '아침 열외자가 ' + sl + '에 배정됨');
  });
  assert.deepEqual(E.validateSchedule(s).filter(m => HARD.test(m)), []);
  // 부분 열외는 완전 열외가 아니다 — 주간 후보 풀에는 계속 남아야 한다
  assert.ok(E.dayCandidates(ds, { dayEx: [], bothEx: [], slotEx: inp.slotEx, workHoliday: false })
    .some(w => w.id === ws[0].id), '부분 열외자가 주간 후보에서 통째로 빠짐');
});

test('시간대 열외: 지정한 번초에는 안 들어간다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const inp = E.autoInputFor('2026-06-16');
  inp.slotEx = { [ws[0].id]: ['N1', 'N3'] };
  const s = E.generateDay(inp);
  assert.notEqual(s.night[1], ws[0].id, '1번초 열외자가 1번초에 배정됨');
  assert.notEqual(s.night[3], ws[0].id, '3번초 열외자가 3번초에 배정됨');
  assert.deepEqual(E.validateSchedule(s).filter(m => HARD.test(m)), []);
});

test('밥교대 후보: 아침·오후 열외는 빠지고 오전만 열외는 남는다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-16';
  const band = id => E.EX_BANDS.find(b => b.id === id).units.slice();
  const ctx = { dayEx: [], bothEx: [], slotEx: {
    [ws[0].id]: band('morning'),     // 07:00~08:30 밥교대와 겹침
    [ws[1].id]: band('forenoon'),    // 09:30~11:30 — 밥교대 근무시간과 안 겹침
    [ws[2].id]: band('afternoon'),   // 13:00~15:00 밥교대와 겹침
    [ws[3].id]: band('night'),       // 야간만 — 밥교대와 무관
  } };
  const ids = E.mealCandidates(ds, ctx).map(w => w.id);
  assert.ok(!ids.includes(ws[0].id), '아침 열외자가 밥교대 후보에 남음');
  assert.ok(!ids.includes(ws[2].id), '오후 열외자가 밥교대 후보에 남음');
  assert.ok(ids.includes(ws[1].id), '오전만 열외인데 밥교대 후보에서 빠짐');
  assert.ok(ids.includes(ws[3].id), '야간만 열외인데 밥교대 후보에서 빠짐');
});

test('순찰 후보: 16:30 열외자만 빠진다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-16';
  const ctx = { dayEx: [], bothEx: [], workHoliday: false, slotEx: {
    [ws[0].id]: ['16:30'],           // 17:00 순찰과 겹침
    [ws[1].id]: ['06:30', 'N2'],     // 순찰과 무관
  } };
  const ids = E.patrolCandidates(ds, ctx, {}, {}).map(w => w.id);
  assert.ok(!ids.includes(ws[0].id), '16:30 열외자가 순찰 후보에 남음');
  assert.ok(ids.includes(ws[1].id), '순찰과 무관한 열외자가 순찰 후보에서 빠짐');
});

test('시간대 열외: 야간 부족 폴백(밥교대 야간 투입) 재시도에서도 열외 칸에 배정하지 않는다', () => {
  // 회귀: 폴백 재시도용 도메인을 다시 만들면서 시간대 열외 필터가 빠져, 열외 칸에 사람이 들어갔다.
  let a = 12345;   // 테스트 안에서만 쓰는 고정 시드 난수(부대 구성·열외를 다양하게 만들기 위함)
  const rnd = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const units = [...E.DAY_SLOTS, 'N1', 'N2', 'N3', 'N4'];
  let fallbacks = 0;
  for (let k = 0; k < 60; k++) {
    const n = 5 + Math.floor(rnd() * 5);
    const ws = roster(n, 0, 'f' + k + '_');
    E.setDB(freshDB({ workers: ws }));
    // 전날 야간자를 둬서 오늘 야간 후보를 줄인다 → 폴백이 자주 일어나게
    const prev = { date: '2026-06-02', assign: {}, fixed: {}, night: {}, activeIds: ws.map(w => w.id), dayEx: [], nightEx: [], bothEx: [], mealId: null };
    [1, 2, 3, 4].forEach(b => { if (rnd() < 0.7) prev.night[b] = ws[Math.floor(rnd() * n)].id; });
    E.getDB().schedules['2026-06-02'] = prev; E.invalidateStats();
    const inp = E.autoInputFor('2026-06-03');
    inp.mealId = ws[Math.floor(rnd() * n)].id;
    const slotEx = {};
    ws.forEach(w => { if (rnd() < 0.5) slotEx[w.id] = units.filter(() => rnd() < 0.4); });
    inp.slotEx = slotEx;
    const s = E.generateDay(inp);
    if ((s.warnings || []).some(w => /밥교대 인원을 야간/.test(w))) fallbacks++;
    const ctx = { slotEx: E.normSlotEx(slotEx) };
    E.DAY_SLOTS.forEach(sl => { const id = s.assign[sl]; assert.ok(!(id && E.slotExcluded(ctx, id, sl)), `#${k} ${id}가 열외한 ${sl}에 배정됨`); });
    [1, 2, 3, 4].forEach(b => { const id = s.night[b]; assert.ok(!(id && E.slotExcluded(ctx, id, 'N' + b)), `#${k} ${id}가 열외한 ${b}번초에 배정됨`); });
  }
  assert.ok(fallbacks > 0, '폴백 경로가 한 번도 실행되지 않아 검증이 안 됨');
});

test('validateSchedule: 시간대 열외 위반을 잡아낸다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const s = E.normSched({
    date: '2026-06-16',
    slotEx: { [ws[0].id]: ['09:30', 'N2'] },
    assign: { '09:30': ws[0].id }, night: { 2: ws[0].id }
  });
  const msgs = E.validateSchedule(s);
  assert.ok(msgs.some(m => /09:30 시간대 열외인데 배정됨/.test(m)), msgs.join(' / '));
  assert.ok(msgs.some(m => /2번초 시간대 열외인데 배정됨/.test(m)), msgs.join(' / '));
});

test('validateSchedule: 시간대 열외가 밥교대·순찰 근무시간과 겹치면 경고', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const s = E.normSched({
    date: '2026-06-16',
    slotEx: { [ws[0].id]: ['13:30'], [ws[1].id]: ['16:30'] },
    mealId: ws[0].id, patrolExtra: ws[1].id
  });
  const msgs = E.validateSchedule(s);
  assert.ok(msgs.some(m => /밥교대.*시간대 열외/.test(m)), msgs.join(' / '));
  assert.ok(msgs.some(m => /순찰.*16:30 시간대 열외/.test(m)), msgs.join(' / '));
});

test('generateDay: 전날 야간자는 다음날 아침(06:30~08:30) 금지', () => {
  E.setDB(freshDB({ workers: roster(14) }));
  const d1 = '2026-06-15', d2 = '2026-06-16';
  const s1 = E.generateDay(E.autoInputFor(d1));
  E.getDB().schedules[d1] = s1; E.invalidateStats();
  const s2 = E.generateDay(E.autoInputFor(d2));
  E.getDB().schedules[d2] = s2; E.invalidateStats();
  const prevNight = Object.values(s1.night).filter(Boolean);
  E.MORNING_AFTER_NIGHT.forEach(sl => {
    assert.ok(!prevNight.includes(s2.assign[sl]), sl + '에 전날 야간자 배정됨');
  });
  assert.deepEqual(E.validateSchedule(s2).filter(m => HARD.test(m)), []);
});

/* ---------- 무작위 입력 강건성 (2-opt 포함 전 파이프라인) ---------- */
test('무작위 부대 구성 25회: 이틀 연속 생성에서 하드 제약이 절대 깨지지 않음', () => {
  for (let iter = 0; iter < 25; iter++) {
    const n = 8 + Math.floor(Math.random() * 9);          // 8~16명
    const recruits = Math.floor(Math.random() * 3);       // 0~2명
    const ws = roster(n, recruits);
    E.setDB(freshDB({ workers: ws }));
    const base = '2026-0' + (1 + Math.floor(Math.random() * 9)) + '-' + String(10 + Math.floor(Math.random() * 18));
    for (const ds of [base, E.addDays(base, 1)]) {
      const inp = E.autoInputFor(ds);
      // 무작위 열외 0~2명
      const shuffled = ws.slice().sort(() => Math.random() - 0.5);
      if (Math.random() < .5) inp.dayEx = [shuffled[0].id];
      if (Math.random() < .3) inp.bothEx = [shuffled[1].id];
      const s = E.generateDay(inp);
      E.getDB().schedules[ds] = s; E.invalidateStats();
      const hard = E.validateSchedule(s).filter(m => HARD.test(m));
      assert.deepEqual(hard, [], `iter=${iter} ds=${ds} n=${n} recruits=${recruits}: ${hard.join(' / ')}`);
      // 이중 야간 직접 확인
      const cnt = {};
      Object.values(s.night).forEach(id => { if (id) cnt[id] = (cnt[id] || 0) + 1; });
      Object.entries(cnt).forEach(([id, c]) => assert.ok(c <= 1, `iter=${iter} 이중 야간: ${id}`));
    }
  }
});

/* ---------- 넘침(인원 부족) 시 배정 순서 ---------- */
test('넘침 시 추가분은 비신병에게: 신병은 하루 2개 상한, 비신병이 2개째를 받는다', () => {
  // 비신병 8 + 신병 2 → 수요 15칸: 신병2씩+비신병1씩(밥교대 제외)으로 10칸 → 5칸 넘침.
  // 새 규칙: 넘침분은 비신병 2개째로 흡수, 신병은 3개째를 받지 않는다.
  for (let iter = 0; iter < 10; iter++) {
    const ws = [];
    for (let i = 0; i < 8; i++) ws.push(mkWorker('W' + i, { roleType: i % 2 ? 'duty' : 'situation' }));
    for (let i = 0; i < 2; i++) ws.push(mkWorker('R' + i, { roleReady: false, canMeal: false }));
    E.setDB(freshDB({ workers: ws }));
    const s = E.generateDay(E.autoInputFor('2026-06-15'));
    const cnt = {};
    [s.fixed, s.assign, s.night].forEach(m => Object.values(m || {}).forEach(id => { if (id) cnt[id] = (cnt[id] || 0) + 1; }));
    const recCnt = ws.filter(w => w.name[0] === 'R').map(w => cnt[w.id] || 0);
    const nonCnt = ws.filter(w => w.name[0] === 'W').map(w => cnt[w.id] || 0);
    recCnt.forEach(c => assert.ok(c <= 2, `iter=${iter} 신병이 ${c}개 배정됨 (상한 2)`));
    assert.ok(nonCnt.some(c => c >= 2), `iter=${iter} 넘침분이 비신병 2개째로 가지 않음: ${nonCnt.join(',')}`);
  }
});

/* ---------- 운항병 사전배정 ---------- */
function mkNav(name, opts = {}) {
  return mkWorker(name, Object.assign({ roleReady: true, roleType: 'situation', isNavigator: true }, opts));
}

test('운항병: 월~목 09:30·13:30, 금 09:30·14:30 고정 + 그 외 주간·야간 없음', () => {
  const nav = mkNav('NAV');
  const ws = [nav].concat(roster(15));
  E.setDB(freshDB({ workers: ws }));
  // 월(2026-06-15)
  const mon = E.generateDay(E.autoInputFor('2026-06-15'));
  assert.equal(mon.assign['09:30'], nav.id);
  assert.equal(mon.assign['13:30'], nav.id);
  assert.deepEqual(daySlotsOf(mon, nav.id), ['09:30', '13:30'], '운항병 월요일 고정 슬롯 이상');
  assert.ok(!Object.values(mon.night).includes(nav.id), '운항병 평일 야간 배정됨');
  // 금(2026-06-19)
  const fri = E.generateDay(E.autoInputFor('2026-06-19'));
  assert.equal(fri.assign['09:30'], nav.id);
  assert.equal(fri.assign['14:30'], nav.id);
  assert.deepEqual(daySlotsOf(fri, nav.id), ['09:30', '14:30'], '운항병 금요일 고정 슬롯 이상');
});

test('운항병이 상황병 근무를 서면 주간 고정(09:30·13:30)이 자동 제외된다', () => {
  const nav = mkNav('NAV');
  const ws = [nav].concat(roster(15));
  E.setDB(freshDB({ workers: ws }));
  const inp = E.autoInputFor('2026-06-15'); // 월
  inp.situationId = nav.id;
  const s = E.generateDay(inp);
  assert.equal(s.fixed['14:30'], nav.id, '운항병이 당일상황 고정칸(14:30)을 안 섬');
  assert.notEqual(s.assign['09:30'], nav.id);
  assert.notEqual(s.assign['13:30'], nav.id);
  assert.deepEqual(daySlotsOf(s, nav.id), ['14:30'], '운항병 상황병 시 고정이 안 빠짐');
});

test('운항병 야간: 금/토 중 매주 1회 + 금·토 횟수 균등, 그 외 야간 없음', () => {
  const nav = mkNav('NAV');
  const ws = [nav].concat(roster(15));
  E.setDB(freshDB({ workers: ws }));
  let ds = '2026-06-01'; // 월 → 56일 = 8주(금·토 8쌍)
  for (let d = 0; d < 56; d++) {
    const s = E.generateDay(E.autoInputFor(ds));
    E.getDB().schedules[ds] = s; E.invalidateStats();
    ds = E.addDays(ds, 1);
  }
  let fri = 0, sat = 0, other = 0;
  Object.keys(E.getDB().schedules).forEach(k => {
    const s = E.getDB().schedules[k];
    if (!Object.values(s.night).includes(nav.id)) return;
    const d = E.dow(k);
    if (d === 5) fri++; else if (d === 6) sat++; else other++;
  });
  assert.equal(other, 0, `운항병이 금/토 외 야간에 배정됨 (${other})`);
  assert.equal(fri + sat, 8, `운항병 야간 총 ${fri + sat}회 (기대 8 — 매주 1회)`);
  assert.ok(Math.abs(fri - sat) <= 1, `금(${fri})·토(${sat}) 야간 불균등`);
});

test('운항병: 이틀 연속 생성에서 하드 제약 위반 없음(고정+상황병 혼재)', () => {
  const nav = mkNav('NAV');
  const ws = [nav].concat(roster(13, 2));
  E.setDB(freshDB({ workers: ws }));
  let ds = '2026-06-10';
  for (let d = 0; d < 14; d++) {
    const inp = E.autoInputFor(ds);
    if (d % 3 === 0) inp.situationId = nav.id; // 가끔 운항병을 상황병으로
    const s = E.generateDay(inp);
    E.getDB().schedules[ds] = s; E.invalidateStats();
    assert.deepEqual(E.validateSchedule(s).filter(m => HARD.test(m)), [], `ds=${ds} 하드 위반`);
    ds = E.addDays(ds, 1);
  }
});

test('운항병: 토·일 주간은 일반 근무자처럼 풀에 참여할 수 있다', () => {
  const nav = mkNav('NAV');
  const ws = [nav].concat(roster(9)); // 인원을 빠듯하게 → 주말 주간에 운항병도 필요
  E.setDB(freshDB({ workers: ws }));
  const sat = '2026-06-20';
  const cands = E.dayCandidates(sat, { workHoliday: true, dayEx: [], bothEx: [], prevDutyId: null, dutyId: null, prevSituationId: null, situationId: null, mealId: null });
  assert.ok(cands.some(w => w.id === nav.id), '운항병이 주말 주간 후보에 없음');
});

test('운항병 고정 슬롯은 설정(navFixed)으로 바뀐다', () => {
  const nav = mkNav('NAV');
  const ws = [nav].concat(roster(15));
  const db = freshDB({ workers: ws });
  db.settings.navFixed = { weekday: ['10:30', '15:30'], friday: ['08:30'] };
  E.setDB(db);
  // 월: 설정한 10:30·15:30 고정
  const mon = E.generateDay(E.autoInputFor('2026-06-15'));
  assert.deepEqual(daySlotsOf(mon, nav.id), ['10:30', '15:30'], '설정한 월~목 슬롯이 반영 안 됨');
  // 금: 08:30 하나
  const fri = E.generateDay(E.autoInputFor('2026-06-19'));
  assert.deepEqual(daySlotsOf(fri, nav.id), ['08:30'], '설정한 금요일 슬롯이 반영 안 됨');
});

test('migrate: navFixed 기본값 보강 + 잘못된 슬롯 제거', () => {
  const out = E.migrate({ workers: [], settings: { navFixed: { weekday: ['09:30', '99:99'], friday: [] } } });
  assert.deepEqual(out.settings.navFixed.weekday, ['09:30'], '유효 슬롯만 남아야');
  assert.deepEqual(out.settings.navFixed.friday, [], '빈 배열 유지');
  const out2 = E.migrate({ workers: [], settings: {} });
  assert.deepEqual(out2.settings.navFixed, E.DEFAULT_SETTINGS.navFixed, '기본값 보강');
});

/* ---------- 말년 ---------- */
test('말년: 배정 메커니즘상 신병과 동일(isRecruit) + 정규화 보존', () => {
  const vet = mkWorker('VET', { roleReady: false, isVeteran: true });
  assert.equal(E.isRecruit(vet), true, '말년이 신병 취급이 아님');
  assert.equal(E.isVeteran(vet), true);
  // 넘침 상황에서 신병처럼 하루 2개 상한이 적용되는지 (말년 2명 + 비신병 8명)
  const ws = [];
  for (let i = 0; i < 8; i++) ws.push(mkWorker('W' + i, { roleType: i % 2 ? 'duty' : 'situation' }));
  for (let i = 0; i < 2; i++) ws.push(mkWorker('V' + i, { roleReady: false, isVeteran: true, canMeal: false }));
  E.setDB(freshDB({ workers: ws }));
  const s = E.generateDay(E.autoInputFor('2026-06-15'));
  const cnt = {};
  [s.fixed, s.assign, s.night].forEach(m => Object.values(m || {}).forEach(id => { if (id) cnt[id] = (cnt[id] || 0) + 1; }));
  ws.filter(w => w.name[0] === 'V').forEach(w => assert.ok((cnt[w.id] || 0) <= 2, '말년이 하루 3개 이상 배정됨'));
});

/* ---------- 야간 3일 연속 방지 ---------- */
function nightSeed(ds, nightMap, ids) {
  return { date: ds, workHoliday: false, nextWorkHoliday: false, assign: {}, night: nightMap, fixed: {},
    mealId: null, patrolExtra: null, activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
}

test('야간 3일 연속 금지: 이틀 연속 야간자는 인원이 있으면 다음날 야간에서 제외된다', () => {
  const ws = roster(14);
  const X = ws[0];
  const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  // 6/13·6/14: X가 1번초 2일 연속
  E.getDB().schedules['2026-06-13'] = nightSeed('2026-06-13', { 1: X.id }, ids);
  E.getDB().schedules['2026-06-14'] = nightSeed('2026-06-14', { 1: X.id }, ids);
  E.invalidateStats();
  // 6/15: 인원 충분 → X는 3연속이 되므로 야간 제외
  const s = E.generateDay(E.autoInputFor('2026-06-15'));
  assert.ok(!Object.values(s.night).includes(X.id), '이틀 연속 야간자가 3일째 야간에 배정됨');
  assert.ok(s.tier < 4, '인원이 충분한데 3연속 완화 tier가 켜짐: tier=' + s.tier);
});

test('야간 연속은 피할 수 있으면 피한다: 비연속 후보가 남아 있으면 연속 배정하지 않음', () => {
  // 하드 제약(인접·이중야간·밥교대 야간제외)까지 따져 '진짜 대체 가능한' 칸이 남지 않아야 한다.
  const adj = (a, b) => a.some(x => b.some(y => Math.abs(E.SLOT_ORDER.indexOf(x) - E.SLOT_ORDER.indexOf(y)) === 1));
  let avoidable = 0, consecTotal = 0;
  for (let trial = 0; trial < 4; trial++) {
    const ws = roster(11);   // 빠듯한 인원 → 연속 완화가 실제로 발동
    E.setDB(freshDB({ workers: ws }));
    const db = E.getDB();
    let ds = '2026-08-01';
    for (let d = 0; d < 30; d++) {
      const prev = db.schedules[E.addDays(ds, -1)];
      const prevNight = new Set(prev ? Object.values(prev.night || {}).filter(Boolean) : []);
      const inp = E.autoInputFor(ds);
      if (d % 3 === 0) inp.bothEx = [ws[d % ws.length].id];
      const s = E.generateDay(inp);
      db.schedules[ds] = s; E.invalidateStats();
      E.NIGHT_BUNCHO.forEach(b => {
        const cur = s.night[b.id];
        if (!cur || !prevNight.has(cur)) return;
        consecTotal++;
        // 그 칸을 대신 채울 수 있었던 비연속 후보가 있었나 (하드 제약 전부 반영)
        const occ = {};
        const mark = (id, sls) => { if (id) (occ[id] = occ[id] || []).push(...sls); };
        E.DAY_SLOTS.forEach(sl => { mark(s.assign[sl], [sl]); mark(s.fixed[sl], [sl]); });
        E.EVENING.forEach(sl => mark(s.fixed[sl], [sl]));
        E.NIGHT_BUNCHO.forEach(x => { if (x.id !== b.id) mark(s.night[x.id], x.slots); });
        const otherNight = new Set(E.NIGHT_BUNCHO.filter(x => x.id !== b.id).map(x => s.night[x.id]).filter(Boolean));
        const pool = E.nightCandidates(ds, {
          prevDutyId: s.prevDutyId, dutyId: s.dutyId, nextDutyId: s.nextDutyId,
          prevSituationId: s.prevSituationId, situationId: s.situationId, nextSituationId: s.nextSituationId,
          nextMealId: s.nextMealId, nightEx: s.nightEx || [], bothEx: s.bothEx || []
        }).map(w => w.id).filter(id => id !== s.mealId);
        if (pool.some(id => id !== cur && !prevNight.has(id) && !otherNight.has(id)
          && !(occ[id] && adj(occ[id], b.slots)))) avoidable++;
      });
      ds = E.addDays(ds, 1);
    }
  }
  assert.equal(avoidable, 0, `피할 수 있었는데 야간 연속을 쓴 칸이 ${avoidable}개 (전체 연속 ${consecTotal}개)`);
});

test('야간 3일 연속은 강제(tier≥4)일 때만 허용 — 장기 실행 불변식', () => {
  for (let trial = 0; trial < 3; trial++) {
    const ws = roster(9);   // 빠듯한 인원 → 2연속은 흔하게 발생
    E.setDB(freshDB({ workers: ws }));
    let ds = '2026-06-01';
    const dates = [];
    const nightOf = {};   // date -> Set(야간자)
    for (let d = 0; d < 28; d++) {
      const s = E.generateDay(E.autoInputFor(ds));
      E.getDB().schedules[ds] = s; E.invalidateStats();
      dates.push(ds);
      nightOf[ds] = new Set(Object.values(s.night).filter(Boolean));
      ds = E.addDays(ds, 1);
    }
    dates.forEach((d, i) => {
      if (i < 2) return;
      const s = E.getDB().schedules[d];
      nightOf[d].forEach(id => {
        if (nightOf[dates[i - 1]].has(id) && nightOf[dates[i - 2]].has(id)) {
          // 3연속 발생 → 반드시 강제 완화(tier≥4)여야 한다 (tier<4에서 3연속이면 버그)
          assert.ok(s.tier >= 4, `trial=${trial} ${E.nameOf(id)} 3연속 야간인데 tier=${s.tier} (강제 아님)`);
        }
      });
    });
  }
});

/* ---------- 밥교대 균등·로테이션 ---------- */
/* 통계 시딩용 최소 근무표 (mealId만 의미 있음) */
function mkMealSched(mealId, ids) {
  return { workHoliday: false, nextWorkHoliday: false, assign: {}, night: {}, fixed: {},
           mealId, patrolExtra: null, activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
}

test('밥교대: 횟수 동률이면 마지막으로 한 지 가장 오래된 사람이 들어간다', () => {
  const meals = [0, 1, 2, 3].map(i => mkWorker('M' + i));            // 밥교대 가능 4명
  const others = [0, 1, 2, 3, 4, 5, 6, 7].map(i => mkWorker('O' + i, { canMeal: false }));
  const ws = meals.concat(others);
  const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  // 6/8(월)~6/11(목) 평일에 M0→M1→M2→M3 순서로 밥교대 이력 시딩 (전원 평일 1회 동률)
  ['2026-06-08', '2026-06-09', '2026-06-10', '2026-06-11'].forEach((ds, i) => {
    E.getDB().schedules[ds] = mkMealSched(meals[i].id, ids);
  });
  E.invalidateStats();
  // 6/12(금·평일): 동률이므로 가장 오래 쉰 M0이 선정되어야 한다 (난수 무관, 사전식)
  const s = E.generateDay(E.autoInputFor('2026-06-12'));
  assert.equal(s.mealId, meals[0].id);
});

test('밥교대: 그룹별 카운트 분리 + 전체 횟수 균형 — 주말만 한 사람보다 0회인 사람 우선', () => {
  const m1 = mkWorker('M1'), m2 = mkWorker('M2');
  const others = [0, 1, 2, 3, 4, 5, 6, 7].map(i => mkWorker('O' + i, { canMeal: false }));
  const ws = [m1, m2].concat(others);
  const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  // M1은 주말 밥교대만 2회 (6/13 토, 6/14 일)
  E.getDB().schedules['2026-06-13'] = mkMealSched(m1.id, ids);
  E.getDB().schedules['2026-06-14'] = mkMealSched(m1.id, ids);
  E.invalidateStats();
  // 6/15(월·평일): 평일 카운트는 둘 다 0 동률 → 전체 횟수(M1=2, M2=0)로 M2 선정
  const s = E.generateDay(E.autoInputFor('2026-06-15'));
  assert.equal(s.mealId, m2.id);
  // 6/20(토·주말): 주말 카운트 M1=2, M2=0 → M2 선정 (그룹별 분리 카운트)
  E.getDB().schedules['2026-06-15'] = s; E.invalidateStats();
  const s2 = E.generateDay(E.autoInputFor('2026-06-20'));
  assert.equal(s2.mealId, m2.id);
});

/* ---------- 밥교대: 다음날 당직/상황병 제외 ---------- */
test('밥교대: 다음날 당직/상황병인 사람은 오늘 밥교대 후보에서 빠진다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const inp = E.autoInputFor(ds);
  const nd = ws.find(w => w.roleType === 'duty').id;
  const nsit = ws.find(w => w.roleType === 'situation').id;
  inp.nextDutyId = nd; inp.nextSituationId = nsit;
  for (let i = 0; i < 10; i++) {
    const s = E.generateDay(inp);
    assert.notEqual(s.mealId, nd, '다음날 당직이 오늘 밥교대로 뽑힘');
    assert.notEqual(s.mealId, nsit, '다음날 상황병이 오늘 밥교대로 뽑힘');
  }
});

test('밥교대: 이틀 뒤 당직/상황병은 다음날(D+1) 밥교대 후보에서 빠진다', () => {
  const ws = roster(14);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const inp = E.autoInputFor(ds);
  const d2 = ws.find(w => w.roleType === 'duty').id;
  const s2 = ws.find(w => w.roleType === 'situation').id;
  inp.next2DutyId = d2; inp.next2SituationId = s2;
  for (let i = 0; i < 10; i++) {
    const s = E.generateDay(inp);
    assert.notEqual(s.nextMealId, d2, '이틀 뒤 당직이 다음날 밥교대로 뽑힘');
    assert.notEqual(s.nextMealId, s2, '이틀 뒤 상황병이 다음날 밥교대로 뽑힘');
  }
});

test('밥교대: 이틀 전 당직/상황병이었던 사람은 오늘 밥교대에서 빠진다', () => {
  const ws = roster(14);
  const ids = ws.map(w => w.id);
  const dutyW = ws.find(w => w.roleType === 'duty');
  const sitW = ws.find(w => w.roleType === 'situation');
  E.setDB(freshDB({ workers: ws }));
  // 6/13에 당직/상황병 → 6/15(이틀 뒤) 밥교대 후보에서 제외되어야
  E.getDB().schedules['2026-06-13'] = {
    date: '2026-06-13', workHoliday: false, nextWorkHoliday: false, assign: {}, night: {}, fixed: {},
    dutyId: dutyW.id, situationId: sitW.id, mealId: null, patrolExtra: null,
    activeIds: ids, dayEx: [], nightEx: [], bothEx: []
  };
  E.invalidateStats();
  for (let i = 0; i < 10; i++) {
    const s = E.generateDay(E.autoInputFor('2026-06-15'));
    assert.notEqual(s.mealId, dutyW.id, '이틀 전 당직이 오늘 밥교대로 뽑힘');
    assert.notEqual(s.mealId, sitW.id, '이틀 전 상황병이 오늘 밥교대로 뽑힘');
  }
});

test('밥교대: 후보가 그 사람뿐이면 완화해서라도 배정한다', () => {
  // 밥교대 가능자가 1명뿐이고 그 사람이 다음날 당직 → 완화 후 배정되어야 (미배정 금지)
  const only = mkWorker('ONLY', { roleType: 'duty', canMeal: true });
  const others = [];
  for (let i = 0; i < 13; i++) others.push(mkWorker('W' + i, { roleType: i % 2 ? 'duty' : 'situation', canMeal: false }));
  E.setDB(freshDB({ workers: [only].concat(others) }));
  const inp = E.autoInputFor('2026-06-15');
  inp.nextDutyId = only.id;
  const s = E.generateDay(inp);
  assert.equal(s.mealId, only.id, '유일 후보인데 밥교대가 미배정됨');
});

/* ---------- 신병 시간대 분산 ---------- */
test('신병도 시간대가 분산된다: 같은 주간 슬롯·야간 독점 금지', () => {
  const ws = roster(10, 2);
  E.setDB(freshDB({ workers: ws }));
  let ds = '2026-06-01';
  const days = 21;
  for (let d = 0; d < days; d++) {
    const s = E.generateDay(E.autoInputFor(ds));
    E.getDB().schedules[ds] = s; E.invalidateStats();
    ds = E.addDays(ds, 1);
  }
  const st = E.buildStats(null);
  ws.filter(w => w.name[0] === 'R').forEach(w => {
    const r = st[w.id];
    // 야간 독점 금지: 신병이 거의 매일 야간에 들어가면 안 됨
    assert.ok(r.nightNum <= days * 0.6, `${w.name} 야간 ${r.nightNum}/${days}회 — 야간 쏠림`);
    const cnts = Object.values(r.slotNum);
    const totalDay = cnts.reduce((a, b) => a + b, 0);
    const distinct = cnts.filter(c => c > 0).length;
    // 주간이 한두 시간대에 몰리면 안 됨: 최댓값이 본인 주간 배정의 35% 이하 + 4개 이상 슬롯 경험
    assert.ok(distinct >= 4, `${w.name} 주간 슬롯 종류 ${distinct}개 — 특정 시간대 쏠림`);
    assert.ok(Math.max(...cnts) <= Math.max(2, totalDay * 0.35),
      `${w.name} 특정 슬롯 ${Math.max(...cnts)}/${totalDay}회 집중`);
  });
});

test('신병이 이른 칸(06:30~09:30)을 독식하지 않는다: 이른칸 점유율이 전체 주간 점유율을 넘지 않고 특정 이른칸에 고박히지 않음', () => {
  // 회귀 방지: 동률(당일개수)일 때 신병 우선(rec)이 시간대 공정성보다 앞서면
  // 신병이 MRV가 먼저 푸는 이른 칸(아침/09:30)을 도맡아, 같은 신병이 매일 같은 이른 칸에
  // 고박힌다. 시간대 공정성(slotFairKey)을 rec 앞에 둔 뒤로는 이른 칸이 비신병과 고루
  // 나뉘고, 한 신병이 특정 이른 칸만 반복해 받지 않아야 한다.
  const EARLY = ['06:30', '07:30', '08:30', '09:30'];
  for (let trial = 0; trial < 3; trial++) {
    const ws = roster(9, 3);
    const recruitIds = new Set(ws.filter(w => w.name[0] === 'R').map(w => w.id));
    E.setDB(freshDB({ workers: ws }));
    let ds = '2026-06-01';
    let rEarly = 0, tEarly = 0, rDay = 0, tDay = 0;
    const perRookieEarly = {};   // rookieId -> {slot: count}
    for (let d = 0; d < 42; d++) {
      const s = E.generateDay(E.autoInputFor(ds));
      E.getDB().schedules[ds] = s; E.invalidateStats();
      E.DAY_SLOTS.forEach(sl => {
        const id = (s.assign && s.assign[sl]) || (s.fixed && s.fixed[sl]);
        if (!id) return;
        const isR = recruitIds.has(id);
        tDay++; if (isR) rDay++;
        if (EARLY.includes(sl)) {
          tEarly++;
          if (isR) { rEarly++; (perRookieEarly[id] = perRookieEarly[id] || {})[sl] = ((perRookieEarly[id] || {})[sl] || 0) + 1; }
        }
      });
      ds = E.addDays(ds, 1);
    }
    const earlyShare = rEarly / tEarly;     // 이른칸 중 신병 비율
    const overallShare = rDay / tDay;       // 전체 주간 중 신병 비율
    // 1) 신병이 '이른 칸에만' 몰리면 earlyShare 가 overallShare 를 크게 넘는다 → 독식
    assert.ok(earlyShare <= overallShare + 0.12,
      `trial=${trial} 신병 이른칸 점유 ${(earlyShare * 100).toFixed(0)}% 가 전체 점유 ${(overallShare * 100).toFixed(0)}% 를 과도하게 초과 (이른칸 독식)`);
    // 2) 비신병도 이른 칸을 충분히 가져간다
    assert.ok(earlyShare <= 0.65, `trial=${trial} 비신병 이른칸 점유율이 ${((1 - earlyShare) * 100).toFixed(0)}% 로 너무 낮음`);
    // 3) 한 신병이 특정 이른 칸(예: 09:30)에 고박히지 않는다
    Object.entries(perRookieEarly).forEach(([id, dist]) => {
      const tot = Object.values(dist).reduce((a, b) => a + b, 0);
      if (tot >= 4) {
        const mx = Math.max(...Object.values(dist));
        assert.ok(mx / tot <= 0.55,
          `trial=${trial} ${E.nameOf(id)} 가 특정 이른칸에 ${mx}/${tot}회(${(100 * mx / tot).toFixed(0)}%) 집중`);
      }
    });
  }
});

/* ---------- 06:30 순번제(로테이션) ---------- */
/* 통계 시딩용 최소 근무표 (assign만 의미 있음) */
function mkAssignSched(assign, ids) {
  return { workHoliday: false, nextWorkHoliday: false, assign, night: {}, fixed: {},
           mealId: null, patrolExtra: null, activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
}

test('06:30 순번제: 06:30 배정률이 가장 낮은 사람이 들어간다 (신병/비신병 무관)', () => {
  const ws = roster(12);
  ws[11].canMeal = false;               // 기대 인원이 밥교대로 빠지지 않게
  ws[11].canXmess = false;              // 기대 인원이 배식조로 빠지지 않게
  const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  // 평일 11일(주말 제외): W0~W10이 평일 06:30을 1회씩 → W11만 평일 0회
  let d = '2026-06-01', seeded = 0;
  while (seeded <= 10) {
    if (E.dayType(d) === 'wd') {
      E.getDB().schedules[d] = mkAssignSched({ '06:30': ws[seeded].id }, ids);
      seeded++;
    }
    d = E.addDays(d, 1);
  }
  while (E.dayType(d) !== 'wd') d = E.addDays(d, 1);
  E.invalidateStats();
  const s = E.generateDay(E.autoInputFor(d));
  assert.equal(s.assign['06:30'], ws[11].id);
});

test('06:30 순번제: 배정률 동률이면 마지막 06:30이 가장 오래된 사람이 들어간다', () => {
  const ws = roster(12);
  ws[0].canMeal = false;
  const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  // 6/1~6/12: W0→W1→…→W11 순으로 06:30을 1회씩 → 전원 1회 동률, W0이 가장 오래됨
  for (let i = 0; i <= 11; i++) {
    const ds = E.addDays('2026-06-01', i);
    E.getDB().schedules[ds] = mkAssignSched({ '06:30': ws[i].id }, ids);
  }
  E.invalidateStats();
  const s = E.generateDay(E.autoInputFor('2026-06-13'));
  assert.equal(s.assign['06:30'], ws[0].id);
});

test('06:30 순번제: 1순위가 열외면 건너뛰고 다음 순번이 들어간다', () => {
  const ws = roster(12);
  ws[0].canMeal = false; ws[1].canMeal = false;
  const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  for (let i = 0; i <= 11; i++) {
    const ds = E.addDays('2026-06-01', i);
    E.getDB().schedules[ds] = mkAssignSched({ '06:30': ws[i].id }, ids);
  }
  E.invalidateStats();
  const inp = E.autoInputFor('2026-06-13');
  inp.dayEx = [ws[0].id];               // 1순위(가장 오래된 W0) 주간 열외
  const s = E.generateDay(inp);
  assert.equal(s.assign['06:30'], ws[1].id);
});

test('06:30 순번제: 장기 실행 시 전원 06:30 횟수가 고르게 돈다', () => {
  const ws = roster(12, 2);             // 신병 포함해도 순번은 동일하게 돈다
  E.setDB(freshDB({ workers: ws }));
  let ds = '2026-06-01';
  for (let d = 0; d < 42; d++) {
    const s = E.generateDay(E.autoInputFor(ds));
    E.getDB().schedules[ds] = s; E.invalidateStats();
    ds = E.addDays(ds, 1);
  }
  const st = E.buildStats(null);
  const cnts = ws.map(w => st[w.id].slotNum['06:30'] || 0);
  // 42일/14명 = 평균 3회. 열외(전날 야간·밥교대 등)로 건너뛰어도 격차는 2 이내여야 순번제
  assert.ok(Math.max(...cnts) - Math.min(...cnts) <= 2,
    `06:30 횟수 격차 과다: [${cnts.join(',')}]`);
});

test('06:30 순번제: 역할 전환·전입 직후에도 06:30을 몰아 받지 않는다', () => {
  // 회귀: 순번을 누적 '횟수'로 매기면 카운트 초기화(신병→역할 전환)로 0이 된 사람이나 전입자가
  // 남들 횟수를 따라잡을 때까지 06:30을 연달아 받았다(시뮬레이션: 전환 후 2주 4회, 평균 0.9회).
  for (const mode of ['convert', 'join']) {
    const ws = roster(12, 2, mode + '_');
    const t = mode === 'convert' ? ws[12] : ws[11];
    if (mode === 'join') t.inactivePeriods = [{ start: '2026-05-01', end: '2026-06-28' }];
    E.setDB(freshDB({ workers: ws }));
    let ds = '2026-06-01';
    const gen = n => { for (let d = 0; d < n; d++) { E.getDB().schedules[ds] = E.generateDay(E.autoInputFor(ds)); E.invalidateStats(); ds = E.addDays(ds, 1); } };
    gen(28);
    const from = ds;
    if (mode === 'convert') { t.roleReady = true; t.roleType = 'duty'; t.countResetAt = from; E.invalidateStats(); }
    gen(14);
    const got = Object.keys(E.getDB().schedules).filter(d => d >= from && E.getDB().schedules[d].assign['06:30'] === t.id);
    // 14명이 14일 → 평균 1회. 몰아 받으면 3회 이상, 이틀 연속이 생긴다
    assert.ok(got.length <= 2, `${mode}: 2주에 06:30 ${got.length}회 (${got.join(',')})`);
    got.slice(1).forEach((d, i) => assert.ok(d > E.addDays(got[i], 2), `${mode}: 06:30 간격이 너무 짧음 ${got[i]}→${d}`));
  }
});

/* ---------- 신병 간 공평성: 개수가 갈릴 때 평균시간 많은 신병이 덜 받는다 ---------- */
test('신병 개수가 갈리는 날: 평균시간 많은 신병이 적은 개수를 받는다', () => {
  // 비신병 3 + 신병 8(=11명), 밥교대 1명 제외 → 가용 10명, 배정 16칸(슬롯 15+17:30 고정 1)
  // → 전원 1개(10칸) 후 2개째는 6칸뿐 → 신병 8명 중 2명은 1개로 남는다.
  // 평균시간(baseHours) 많은 R7은 반드시 '적게 받는 쪽'이어야 한다.
  for (let iter = 0; iter < 5; iter++) {
    const ws = [];
    for (let i = 0; i < 3; i++) ws.push(mkWorker('W' + i, { roleType: i % 2 ? 'duty' : 'situation' }));
    for (let i = 0; i < 7; i++) ws.push(mkWorker('R' + i, { roleReady: false }));
    ws.push(mkWorker('R7', { roleReady: false, baseHours: 30 }));   // 누적 평균시간 많은 신병
    E.setDB(freshDB({ workers: ws }));
    const s = E.generateDay(E.autoInputFor('2026-06-15'));
    const cnt = {};
    [s.fixed, s.assign, s.night].forEach(m => Object.values(m || {}).forEach(id => { if (id) cnt[id] = (cnt[id] || 0) + 1; }));
    const others = ws.filter(w => w.name[0] === 'R' && w.name !== 'R7').map(w => cnt[w.id] || 0);
    const r7 = cnt[ws[10].id] || 0;
    assert.ok(r7 <= Math.min(...others) && r7 < Math.max(...others),
      `iter=${iter} 평균시간 많은 신병(R7=${r7})이 다른 신병들(${others.join(',')})보다 덜 받지 않음`);
  }
});

/* ---------- 그룹별 슬롯 비율이 실제 배정에 반영 ---------- */
test('score: 같은 그룹에서 그 시간대를 많이 선 사람일수록 뒤로 밀린다', () => {
  // A·B는 전체 통계가 똑같다(06:30×2, 10:30×2, 시간·분모·그룹 횟수 동일).
  // 다른 점은 그룹 내 분포뿐: A는 수요일마다 06:30, B는 월화목에서 06:30.
  // 전체 비율만 보면 동점이라 구분이 안 되고, 그룹별 슬롯 비율을 봐야 갈린다.
  const A = mkWorker('A'), B = mkWorker('B');
  const ws = [A, B];
  const ids = ws.map(w => w.id);
  const db = freshDB({ workers: ws });
  E.setDB(db);
  const seed = (ds, assign) => {
    db.schedules[ds] = { date: ds, workHoliday: false, nextWorkHoliday: false, assign, night: {}, fixed: {},
                         mealId: null, patrolExtra: null, activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
  };
  seed('2026-06-01', { '06:30': B.id, '10:30': A.id }); // 월(mtth)
  seed('2026-06-02', { '06:30': B.id, '10:30': A.id }); // 화(mtth)
  seed('2026-06-03', { '06:30': A.id, '10:30': B.id }); // 수(wed)
  seed('2026-06-10', { '06:30': A.id, '10:30': B.id }); // 수(wed)
  E.invalidateStats();
  const st = E.buildStats('2026-06-17');
  const opts = g => ({ stats: st, todayHours: {}, isNight: false, dayGrp: g, nightGrp: 'weekday', bunchoId: null });
  // 수요일 06:30은 A가 독점해 왔다 → A 점수가 높아야(후순위) 한다
  assert.ok(E.score(A, '06:30', opts('wed')) > E.score(B, '06:30', opts('wed')),
    '수요일 06:30: 그룹 내 비율이 높은 A가 우선순위에서 밀리지 않음');
  // 수요일 10:30은 B가 독점 → 반대
  assert.ok(E.score(B, '10:30', opts('wed')) > E.score(A, '10:30', opts('wed')),
    '수요일 10:30: 그룹 내 비율이 높은 B가 우선순위에서 밀리지 않음');
  // 월화목 06:30은 B가 독점 → B가 후순위
  assert.ok(E.score(B, '06:30', opts('mtth')) > E.score(A, '06:30', opts('mtth')),
    '월화목 06:30: 그룹 내 비율이 높은 B가 우선순위에서 밀리지 않음');
});

test('카운트 초기화(신병→역할 전환)된 사람이 이후 과배정되지 않는다', () => {
  // 회귀: 배정 순서를 누적 '횟수'로 매기면 초기화로 카운터가 0이 된 사람이 남들 누적을
  // 따라잡을 때까지 계속 먼저 뽑혀, 전환 후 몇 달간 하루 근무량이 남들보다 많아졌다.
  // (초기화로 없애준 기록만큼을 도로 갚는 셈) → 같은 기간 환산으로 비교해야 한다.
  // 배정은 결정적이라 같은 시행을 반복하면 같은 값만 나온다 → 초기화 대상을 명단 13개 위치에 한 번씩 두고 평균을 본다
  // (한 자리만 보면 그 자리 고유의 편차가 섞인다: 위치별 -0.01~+0.09)
  const gaps = [];
  for (let trial = 0; trial < 13; trial++) {
    const ws = roster(13);
    E.setDB(freshDB({ workers: ws }));
    let ds = '2026-06-01';
    const gen = n => { for (let d = 0; d < n; d++) {
      E.getDB().schedules[ds] = E.generateDay(E.autoInputFor(ds)); E.invalidateStats(); ds = E.addDays(ds, 1);
    } };
    gen(42);                       // 6주간 공통 이력을 쌓고
    const reset = ds;              // 이 날짜로 한 명만 카운트 초기화
    const target = ws[trial];
    target.countResetAt = reset;
    E.invalidateStats();
    gen(42);                       // 다시 6주

    // 초기화 이후 구간에서 '하루당 주간칸'을 비교 (초기화 무시하고 직접 집계)
    const after = Object.keys(E.getDB().schedules).filter(d => d >= reset).sort();
    const rate = w => {
      let cnt = 0, den = 0;
      after.forEach(d => {
        const sc = E.getDB().schedules[d];
        if (!E.presentOn(w, d, sc)) return;
        den++;
        E.DAY_SLOTS.forEach(sl => { if (sc.assign[sl] === w.id) cnt++; });
      });
      return den ? cnt / den : 0;
    };
    const mine = rate(target);
    const others = ws.filter(w => w !== target && !E.isRecruit(w)).map(rate);
    gaps.push(mine - others.reduce((a, b) => a + b, 0) / others.length);
  }
  const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  // 수정 전에는 +0.15칸/일 안팎으로 벌어졌다. 환산 비교 후에는 대조군과 붙어야 한다.
  assert.ok(Math.abs(avgGap) <= 0.08,
    `초기화된 사람의 하루 주간칸이 대조군과 ${avgGap.toFixed(3)}칸 차이 (허용 ±0.08)`);
});

test('scaledCnt: 분모가 짧아도 같은 기간 환산으로 비교된다', () => {
  // 같은 비율(0.5)이면 분모 길이와 무관하게 환산값이 비슷해야 한다
  const long = E.scaledCnt(45, 90, 0.5, 90);
  const short = E.scaledCnt(25, 50, 0.5, 90);
  assert.ok(Math.abs(long - short) < 1, `같은 비율인데 환산값이 다름: ${long} vs ${short}`);
  // 분모가 짧고 비율이 높으면 환산값이 커져야(= 후순위로) 한다
  const busy = E.scaledCnt(35, 50, 0.5, 90);   // 0.70/일
  assert.ok(busy > long, `분모 짧고 많이 선 사람이 후순위가 아님: ${busy} vs ${long}`);
  // 이력이 전혀 없으면 부대 평균(prior)으로 취급 — 0이 아니어야 몰아주지 않는다
  assert.ok(E.scaledCnt(0, 0, 0.5, 90) > 40, '이력 없는 사람이 0으로 취급됨(과배정 위험)');
});

test('그룹 안에서도 시간대가 분산된다: 같은 그룹 같은 슬롯 반복 제한 (8주 실행)', () => {
  // 그룹별 슬롯 비율을 배정에 안 쓰면(전체 비율만 쓰면) '수요일마다 같은 시간대' 같은
  // 그룹 내 반복이 최대 5회/평균 2.6회 수준까지 올라간다. 반영 후 기대치: 최대 3·평균 ~1.7.
  let worst = 0, sumMax = 0, n = 0;
  for (let trial = 0; trial < 3; trial++) {
    const ws = roster(12);
    E.setDB(freshDB({ workers: ws }));
    let ds = '2026-06-01';
    for (let d = 0; d < 56; d++) {
      const s = E.generateDay(E.autoInputFor(ds));
      E.getDB().schedules[ds] = s; E.invalidateStats();
      ds = E.addDays(ds, 1);
    }
    const st = E.buildStats(null);
    ws.forEach(w => {
      ['mtth', 'wed', 'fri', 'weekend'].forEach(g => {
        // 06:30은 순번제(전역 로테이션)라 그룹별 분산 대상이 아님 → 검사에서 제외
        const cnts = Object.entries(st[w.id].slotGNum[g]).filter(([sl]) => sl !== '06:30').map(([, c]) => c);
        const tot = cnts.reduce((a, b) => a + b, 0);
        if (tot >= 3) { const mx = Math.max(...cnts); worst = Math.max(worst, mx); sumMax += mx; n++; }
      });
    });
  }
  assert.ok(worst <= 4, `같은 그룹 같은 슬롯이 최대 ${worst}회 반복됨 (허용 4)`);
  assert.ok(sumMax / n <= 2.2, `그룹 내 슬롯 집중 평균 ${(sumMax / n).toFixed(2)} (허용 2.2)`);
});

/* ---------- 유조차 운전병 ---------- */
test('weekMonday: 어느 요일을 찍어도 그 주 월요일', () => {
  assert.equal(E.weekMonday('2026-06-15'), '2026-06-15'); // 월
  assert.equal(E.weekMonday('2026-06-17'), '2026-06-15'); // 수
  assert.equal(E.weekMonday('2026-06-20'), '2026-06-15'); // 토
  assert.equal(E.weekMonday('2026-06-21'), '2026-06-15'); // 일 → 그 주 월요일
});

test('normPrebook: 유조차 운전병은 그 주 월~일로 자동 확장', () => {
  const p = E.normPrebook({ kind: 'fueltruck', wid: 'x', start: '2026-06-18' }); // 목
  assert.equal(p.start, '2026-06-15');
  assert.equal(p.end, '2026-06-21');
});

test('유조차 운전병: 월~목 완전 열외, 금 야간 1번초·토/일 12:30 이후 1칸만', () => {
  const ws = roster(14);
  const fuel = ws[0];
  E.setDB(freshDB({ workers: ws }));
  E.getDB().prebook.push(E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-06-15' }));
  E.invalidateStats();
  const seen = {};   // 요일별 실제 배정 결과
  let counted = 0;   // 카운트되는 근무시간 합(부분근무 제외)
  for (let d = 0; d < 7; d++) {
    const ds = E.addDays('2026-06-15', d);
    const inp = E.autoInputFor(ds);
    const hasRole = [inp.dutyId, inp.situationId, inp.prevDutyId, inp.prevSituationId, inp.nextDutyId, inp.nextSituationId].includes(fuel.id);
    if (!hasRole && d < 6) assert.ok(inp.bothEx.includes(fuel.id), ds + ' 유조차 운전병이 전체 열외에 없음');
    if (!hasRole && d === 6) {   // 끝나는 일요일: 주간만 열외, 야간은 정상 근무
      assert.ok(inp.dayEx.includes(fuel.id) && !inp.bothEx.includes(fuel.id) && !inp.nightEx.includes(fuel.id), ds + ' 끝나는 일요일이 주간 열외가 아님');
    }
    const s2 = E.generateDay(inp);
    E.getDB().schedules[ds] = s2; E.invalidateStats();
    const hh = E.schedHoursByWorker(s2)[fuel.id] || 0;
    counted += hh;
    if (hasRole) continue;   // 역할이 걸린 날은 별도 테스트에서 다룸
    if (d < 6) assert.equal(hh, 0, ds + ' 유조차 부분근무가 그날 근무시간에 잡힘');

    const day = daySlotsOf(s2, fuel.id);
    const night = E.NIGHT_BUNCHO.filter(b => s2.night[b.id] === fuel.id).map(b => b.id);
    seen[E.dow(ds)] = { day, night, nextMeal: s2.nextMealId === fuel.id };

    // 밥교대·순찰은 어느 날이든 계속 제외
    assert.notEqual(s2.mealId, fuel.id, ds + ' 유조차 운전병이 밥교대 배정됨');
    assert.notEqual(s2.patrolExtra, fuel.id, ds + ' 유조차 운전병이 순찰 배정됨');
    // 허용된 부분근무는 경고를 만들지 않아야
    const warn = E.validateSchedule(s2).filter(m => /열외인데/.test(m));
    assert.deepEqual(warn, [], ds + ' 유조차 부분근무가 열외 위반으로 잡힘: ' + warn.join(' / '));
  }

  // 월~목: 아무 근무도 없음
  [1, 2, 3, 4].forEach(wd => {
    if (!seen[wd]) return;
    assert.deepEqual(seen[wd].day, [], 'wd' + wd + ' 유조차 운전병이 주간 배정됨');
    assert.deepEqual(seen[wd].night, [], 'wd' + wd + ' 유조차 운전병이 야간 배정됨');
  });
  // 금: 야간 번초 정확히 1개, 주간 0
  if (seen[5]) {
    assert.deepEqual(seen[5].day, [], '금요일 유조차 운전병이 주간 배정됨');
    assert.equal(seen[5].night.length, 1, '금요일 야간 번초가 정확히 1개가 아님');
  }
  // 토·일: 12:30 이후 주간 정확히 1칸. 토요일은 야간 0 (일요일 야간은 일반 후보라 0 또는 1)
  // (끝나는 일요일에 다음날 밥교대로 뽑혔으면 오후 1칸은 없다)
  [6, 0].forEach(wd => {
    if (!seen[wd]) return;
    if (seen[wd].nextMeal) { assert.deepEqual(seen[wd].day, [], 'wd' + wd + ' 다음날 밥교대인데 오후 1칸 배정됨'); return; }
    assert.equal(seen[wd].day.length, 1, 'wd' + wd + ' 주간이 정확히 1칸이 아님');
    assert.ok(E.FUEL_DAY_SLOTS.includes(seen[wd].day[0]), 'wd' + wd + ' 12:30 이전 칸(' + seen[wd].day[0] + ')에 배정됨');
  });
  if (seen[6]) assert.deepEqual(seen[6].night, [], '토요일 유조차 운전병이 야간 배정됨');

  // 끝나는 일요일까지 분모 제외, 부분근무(금 야간·토/일 오후 1칸)는 분자에서도 제외.
  // 끝나는 일요일은 야간만 분자에 들어간다(다음날 밥교대 17:30 등은 제외).
  const st = E.buildStats(null);
  assert.equal(st[fuel.id].denom, 0, '끝나는 일요일까지 분모에서 빠져야');
  assert.equal(st[fuel.id].nightDen, 0, '끝나는 일요일 야간이 분모에 잡힘');
  const sunNight = seen[0] ? seen[0].night.length : 0;
  assert.equal(counted, sunNight * E.NIGHT_HOURS, '끝나는 일요일 야간 외 근무시간이 잡힘');
  assert.equal(st[fuel.id].hours, counted, '유조차 부분근무가 근무시간에 잡힘');
  assert.equal(st[fuel.id].nightNum, sunNight, '금요일 유조차 야간이 야간 횟수에 잡힘');
  assert.equal(E.DAY_SLOTS.reduce((a, sl) => a + st[fuel.id].slotNum[sl], 0), 0, '토·일 유조차 주간칸이 시간대 횟수에 잡힘');
  assert.ok(Object.keys(seen).some(wd => seen[wd].day.length || seen[wd].night.length), '유조차 부분근무가 한 번도 안 잡힘');
});

test('유조차 운전병: 전 주 일요일 야간부터 열외, 끝나는 일요일 야간만 분자에 포함(분모 제외), 2주 연속이면 가운데 일요일 야간 열외', () => {
  const ws = roster(14);
  const a = ws[0], b = ws[1];
  E.setDB(freshDB({ workers: ws }));
  const db = E.getDB();
  db.prebook.push(E.normPrebook({ kind: 'fueltruck', wid: a.id, start: '2026-06-15' }));   // A: 6/15~6/21
  db.prebook.push(E.normPrebook({ kind: 'fueltruck', wid: a.id, start: '2026-06-22' }));   // A: 6/22~6/28 (2주 연속)
  db.prebook.push(E.normPrebook({ kind: 'fueltruck', wid: b.id, start: '2026-06-29' }));   // B: 6/29~7/5
  E.invalidateStats();
  const noRole = (inp, id) => ![inp.dutyId, inp.situationId, inp.prevDutyId, inp.prevSituationId, inp.nextDutyId, inp.nextSituationId].includes(id);
  // 6/14(일): A 시작 전날 — 야간만 열외
  const pre = E.autoInputFor('2026-06-14');
  if (noRole(pre, a.id)) {
    assert.ok(pre.nightEx.includes(a.id) && !pre.bothEx.includes(a.id) && !pre.dayEx.includes(a.id), '시작 전날 일요일이 야간 열외가 아님');
    const s = E.generateDay(pre);
    assert.ok(!E.NIGHT_BUNCHO.some(x => s.night[x.id] === a.id), '시작 전날 일요일 야간에 배정됨');
  }
  // 6/21(일): A가 다음 주도 유조차 → 가운데 일요일은 전체 열외(오후 1칸만), 야간 없음
  assert.equal(E.fuelEndWid('2026-06-21'), null);
  const mid = E.autoInputFor('2026-06-21');
  if (noRole(mid, a.id)) {
    assert.ok(mid.bothEx.includes(a.id), '가운데 일요일이 전체 열외가 아님');
    const s = E.generateDay(mid);
    assert.equal(daySlotsOf(s, a.id).length, 1, '가운데 일요일 오후 1칸이 아님');
    assert.ok(!E.NIGHT_BUNCHO.some(x => s.night[x.id] === a.id), '가운데 일요일 야간에 배정됨');
  }
  // 6/28(일): A 끝나는 일요일 + B 시작 전날 — A는 주간 열외(야간 가능), B는 야간 열외
  assert.equal(E.fuelEndWid('2026-06-28'), a.id);
  const end = E.autoInputFor('2026-06-28');
  if (noRole(end, a.id)) assert.ok(end.dayEx.includes(a.id) && !end.bothEx.includes(a.id) && !end.nightEx.includes(a.id), 'A 끝나는 일요일이 주간 열외가 아님');
  if (noRole(end, b.id)) assert.ok(end.nightEx.includes(b.id) && !end.bothEx.includes(b.id), 'B 시작 전날 일요일이 야간 열외가 아님');
  const s = E.generateDay(end);
  const fuelDay = daySlotsOf(s, a.id);
  if (noRole(end, a.id)) assert.equal(fuelDay.length, s.nextMealId === a.id ? 0 : 1, 'A 끝나는 일요일 오후 칸 수가 틀림');
  // A를 그날 야간에 넣어도 위반이 아니고, 그 야간은 카운트된다(오후 1칸은 제외)
  const nb = E.NIGHT_BUNCHO.find(x => s.night[x.id] !== b.id).id;
  Object.keys(s.night).forEach(k => { if (s.night[k] === a.id) s.night[k] = null; });
  s.night[nb] = a.id;
  if (noRole(end, a.id)) {
    assert.deepEqual(E.validateSchedule(s).filter(m => m.includes(a.name) && /야간\/전체열외인데|사전등록 충돌/.test(m)), [], '끝나는 일요일 야간이 위반으로 잡힘');
    db.schedules['2026-06-28'] = s; E.invalidateStats();
    const st = E.buildStats(null)[a.id];
    assert.equal(st.nightNum, 1, '끝나는 일요일 야간이 카운트에 안 잡힘');
    assert.equal(st.hours, E.NIGHT_HOURS, '끝나는 일요일은 야간 2h만 잡혀야');
    assert.equal(E.schedHoursByWorker(s)[a.id], E.NIGHT_HOURS, '표 한 장 근무시간도 야간만');
    assert.equal(E.DAY_SLOTS.reduce((x, sl) => x + st.slotNum[sl], 0), 0, '끝나는 일요일 오후 1칸이 카운트됨');
    assert.equal(st.denom, 0, '끝나는 일요일이 분모에 잡힘');
    assert.equal(st.nightDen, 0, '끝나는 일요일 야간 분모가 잡힘');
  }
});

test('유조차 운전병: 끝나는 일요일에 다음날 밥교대로 뽑히면 오후 1칸은 배정하지 않는다', () => {
  const ws = roster(14);
  const a = ws[0];
  E.setDB(freshDB({ workers: ws }));
  E.getDB().prebook.push(E.normPrebook({ kind: 'fueltruck', wid: a.id, start: '2026-06-15' }));
  E.invalidateStats();
  // 자동이어도 다음날 밥교대 후보에 든다 (주간 열외는 다음날 밥교대 결격이 아님)
  const auto = E.autoInputFor('2026-06-21');
  assert.ok(auto.dayEx.includes(a.id));
  const inp = E.autoInputFor('2026-06-21');
  inp.nextMealId = a.id;
  const s = E.generateDay(inp);
  assert.equal(s.nextMealId, a.id);
  assert.equal(s.fixed['17:30'], a.id, '다음날 밥교대 17:30 고정이 아님');
  assert.deepEqual(E.DAY_SLOTS.filter(sl => s.assign[sl] === a.id), [], '다음날 밥교대인데 오후 1칸이 배정됨');
  E.getDB().schedules['2026-06-21'] = s; E.invalidateStats();
  const st = E.buildStats(null)[a.id];
  const nights = E.NIGHT_BUNCHO.filter(b => s.night[b.id] === a.id).length;
  assert.equal(st.denom, 0, '분모에 잡힘');
  assert.equal(st.hours, nights * E.NIGHT_HOURS, '17:30 고정 시간이 분자에 잡힘');
  // 밥교대가 아니면 오후 1칸은 그대로
  const inp2 = E.autoInputFor('2026-06-21');
  inp2.nextMealId = ws[3].id;
  const s2 = E.generateDay(inp2);
  assert.equal(E.FUEL_DAY_SLOTS.filter(sl => s2.assign[sl] === a.id).length, 1, '밥교대가 아닌데 오후 1칸이 없음');
});

test('유조차 부분근무도 사용자가 지정한 시간대 열외는 지킨다 (전체 열외 예외와 구분)', () => {
  // 회귀: 유조차 사전배정이 slotEx를 보지 않았고, 검증도 '유조차 허용 칸'이라며 시간대 열외 검사를 건너뛰었다.
  const ws = roster(14);
  const fuel = ws[0];
  E.setDB(freshDB({ workers: ws }));
  E.getDB().prebook.push(E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-06-15' }));
  E.invalidateStats();
  // 토요일(6/20): 12:30~16:30 전부 시간대 열외 → 유조차 주간칸을 설 자리가 없다
  const sat = E.autoInputFor('2026-06-20');
  sat.slotEx = { [fuel.id]: ['12:30', '13:30', '14:30', '15:30', '16:30'] };
  const s = E.generateDay(sat);
  assert.deepEqual(daySlotsOf(s, fuel.id), [], '시간대 열외한 오후 칸에 유조차 근무가 배정됨');
  // 일부만 열외(12:30·13:30) → 나머지 오후 칸 중 하나에만
  const sun = E.autoInputFor('2026-06-21');
  sun.slotEx = { [fuel.id]: ['12:30', '13:30'] };
  sun.nextMealId = ws[3].id;   // 다음날 밥교대로 뽑히면 오후 칸이 없으므로 다른 사람으로 고정
  const s2 = E.generateDay(sun);
  const got = daySlotsOf(s2, fuel.id);
  assert.equal(got.length, 1);
  assert.ok(!['12:30', '13:30'].includes(got[0]), '열외한 칸에 배정됨: ' + got[0]);
  // 금요일 야간: 1번초만 남기고 나머지 번초 열외 → 그 번초에만
  const fri = E.autoInputFor('2026-06-19');
  fri.slotEx = { [fuel.id]: ['N2', 'N3', 'N4'] };
  const s3 = E.generateDay(fri);
  const nights = E.NIGHT_BUNCHO.filter(b => s3.night[b.id] === fuel.id).map(b => b.id);
  assert.ok(nights.every(b => b === 1), '열외한 번초에 배정됨: ' + nights.join(','));
  // 검증: 억지로 열외 칸에 넣으면 유조차여도 잡아야 한다
  const forced = JSON.parse(JSON.stringify(s));
  forced.assign['14:30'] = fuel.id; delete forced.fixed['14:30'];
  forced.fuelId = fuel.id;
  assert.ok(E.validateSchedule(forced).some(m => m.includes('14:30 시간대 열외인데 배정됨')), '검증이 유조차 칸의 시간대 열외 위반을 놓침');
});

test('fuelAllowedOn: 금=야간만, 토·일=12:30 이후 주간만, 월~목=없음', () => {
  assert.deepEqual(E.fuelAllowedOn('2026-06-19'), { day: [], night: true });            // 금
  assert.deepEqual(E.fuelAllowedOn('2026-06-20'), { day: E.FUEL_DAY_SLOTS, night: false }); // 토
  assert.deepEqual(E.fuelAllowedOn('2026-06-21'), { day: E.FUEL_DAY_SLOTS, night: false }); // 일
  [15, 16, 17, 18].forEach(d => {
    assert.deepEqual(E.fuelAllowedOn('2026-06-' + d), { day: [], night: false }, '2026-06-' + d);
  });
});

test('유조차 운전병이 당직이면 당직 관련 근무는 그대로 선다 (전날 19:30·당일 당직·다음날 21:30)', () => {
  const ws = roster(14);
  const fuel = ws.find(w => w.roleType === 'duty');
  E.setDB(freshDB({ workers: ws }));
  E.getDB().prebook.push(E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-06-15' }));
  // 수요일(6/17) 당직 예약
  E.getDB().prebook.push(E.normPrebook({ kind: 'duty', wid: fuel.id, start: '2026-06-17', end: '2026-06-17' }));
  E.invalidateStats();
  const inpTue = E.autoInputFor('2026-06-16');  // 전날 → 19:30(다음날당직)
  assert.equal(inpTue.nextDutyId, fuel.id);
  assert.ok(!inpTue.bothEx.includes(fuel.id), '당직 관련일인데 전체 열외됨');
  const tue = E.generateDay(inpTue);
  E.getDB().schedules['2026-06-16'] = tue; E.invalidateStats();
  assert.equal(tue.fixed['19:30'], fuel.id, '전날 19:30(다음날당직)을 안 섬');

  const wed = E.generateDay(E.autoInputFor('2026-06-17'));
  E.getDB().schedules['2026-06-17'] = wed; E.invalidateStats();
  assert.equal(wed.dutyId, fuel.id, '당일 당직이 아님');

  const thu = E.generateDay(E.autoInputFor('2026-06-18'));
  assert.equal(thu.prevDutyId, fuel.id);
  assert.equal(thu.fixed['21:30'], fuel.id, '다음날 21:30(전날당직)을 안 섬');
});

test('유조차 대체자(부)도 지정한 날 CCTV 전체 열외', () => {
  const ws = roster(14);
  const sub = ws[3];
  E.setDB(freshDB({ workers: ws }));
  E.getDB().prebook.push(E.normPrebook({ kind: 'fuelsub', wid: sub.id, start: '2026-06-17', end: '2026-06-18' }));
  E.invalidateStats();
  ['2026-06-17', '2026-06-18'].forEach(ds => {
    const s = E.generateDay(E.autoInputFor(ds));
    assert.deepEqual(daySlotsOf(s, sub.id), [], ds + ' 대체자가 주간 배정됨');
    assert.ok(!Object.values(s.night).includes(sub.id), ds + ' 대체자가 야간 배정됨');
  });
});

test('prebookConflictsFor: 유조차 운전병이 당직 역할이면 충돌로 보지 않는다', () => {
  const ws = roster(14);
  const fuel = ws.find(w => w.roleType === 'duty');
  E.setDB(freshDB({ workers: ws }));
  const inp = E.autoInputFor('2026-06-17');
  inp.dutyId = fuel.id;
  const s = E.generateDay(inp);
  const p = E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-06-15' });
  assert.deepEqual(E.prebookConflictsFor(p, s), [], '당직 역할인데 충돌로 보고됨');
});

/* ---------- 사전등록 충돌 검사 ---------- */
test('prebookConflictsFor: 휴가 기간에 배정된 기존 표를 충돌로 보고', () => {
  const ws = roster(12);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const s = E.generateDay(E.autoInputFor(ds));
  E.getDB().schedules[ds] = s; E.invalidateStats();
  // 그날 실제로 주간 배정된 사람을 골라 휴가(기간 중)를 소급 등록
  const victim = E.DAY_SLOTS.map(sl => s.assign[sl]).find(Boolean);
  const p = E.normPrebook({ kind: 'vacation', wid: victim, start: ds, end: E.addDays(ds, 3) });
  const confs = E.prebookConflictsFor(p, s);
  assert.ok(confs.length >= 1, '충돌이 보고되지 않음');
  assert.ok(confs.every(m => m.startsWith('사전등록 충돌')));
  // validateSchedule에도 소급 반영되는지
  E.getDB().prebook.push(p); E.invalidateStats();
  assert.ok(E.validateSchedule(s).some(m => m.startsWith('사전등록 충돌')));
});

test('prebookConflictsFor: 휴가 복귀일은 주간만 점검(야간 배정은 허용)', () => {
  const ws = roster(12);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const s = E.generateDay(E.autoInputFor(ds));
  const nightWorker = Object.values(s.night).find(Boolean);
  const p = E.normPrebook({ kind: 'vacation', wid: nightWorker, start: E.addDays(ds, -2), end: ds }); // ds=복귀일
  const confs = E.prebookConflictsFor(p, s);
  assert.ok(!confs.some(m => /야간/.test(m)), '복귀일 야간 배정이 충돌로 잘못 보고됨: ' + confs.join(' / '));
});

test('prebookConflictsFor: 당직 예약과 표의 당직이 다르면 충돌', () => {
  const ws = roster(12);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const inp = E.autoInputFor(ds);
  inp.dutyId = ws[0].id;
  const s = E.generateDay(inp);
  const p = E.normPrebook({ kind: 'duty', wid: ws[2].id, start: ds, end: ds });
  assert.ok(E.prebookConflictsFor(p, s).some(m => /당직 예약/.test(m)));
  const pOk = E.normPrebook({ kind: 'duty', wid: ws[0].id, start: ds, end: ds });
  assert.deepEqual(E.prebookConflictsFor(pOk, s), []);
});

/* ---------- 카운트 초기화(countResetAt) ---------- */
test('countResetAt: 기준일 이전 근무시간·분자·분모·밥교대가 잘린다 (전체 순번·배식조는 유지)', () => {
  const A = mkWorker('A', { countResetAt: '2026-06-10' });
  const B = mkWorker('B');
  const ws = [A, B]; const ids = ws.map(w => w.id);
  E.setDB(freshDB({ workers: ws }));
  const seed = (ds, assign, mealId, messIds) => {
    E.getDB().schedules[ds] = { date: ds, workHoliday: false, nextWorkHoliday: false, assign, night: {}, fixed: {},
      mealId: mealId || null, messIds: messIds || [], patrolExtra: null, activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
  };
  // 초기화(6/10) 이전 2회(6/5 밥교대 + 6/8 배식조), 이후 2회
  seed('2026-06-05', { '06:30': A.id }, A.id);           // 이전: 근무 1 + 밥교대 1
  seed('2026-06-08', { '06:30': A.id }, null, [A.id]);   // 이전: 근무 1 + 배식조 1
  seed('2026-06-12', { '06:30': A.id }, null);           // 이후: 근무 1
  seed('2026-06-15', { '06:30': A.id }, null);           // 이후: 근무 1
  E.invalidateStats();
  const r = E.buildStats(null)[A.id];
  assert.equal(r.hours, 2, '초기화 이전 근무시간이 남아 있음(2여야 함)');
  assert.equal(r.slotNum['06:30'], 2, '초기화 이전 슬롯 분자가 남아 있음');
  assert.equal(r.denom, 2, '초기화 이전 분모가 남아 있음');
  assert.equal(r.mealNum, 0, '초기화 이전 밥교대 횟수가 남아 있음(0이어야 함)');
  assert.equal(r.mealDen, 2, '밥교대 분모도 기준일 이후만 집계(2여야 함)');
  assert.equal(r.messNum.weekday, 1, '배식조 이력은 초기화 이후에도 유지되어야 함');
  assert.equal(r.rotAllNum, 4, '전체 순번(rotAll)은 초기화 이후에도 유지되어야 함');
});

/* ---------- 통계/보조 ---------- */
test('buildStats: 생성된 표가 다음날 통계에 누적된다', () => {
  const ws = roster(12);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const s = E.generateDay(E.autoInputFor(ds));
  E.getDB().schedules[ds] = s; E.invalidateStats();
  const st = E.buildStats(E.addDays(ds, 1));
  const totalHours = ws.reduce((a, w) => a + st[w.id].hours, 0);
  assert.ok(totalHours > 0, '누적 시간이 0');
  const denomSum = ws.reduce((a, w) => a + st[w.id].denom, 0);
  assert.ok(denomSum > 0, '분모가 0');
  // 캐시: 같은 인자는 동일 객체 반환
  assert.equal(E.buildStats(E.addDays(ds, 1)), st);
});

test('scheduleRefCount: 배정·역할·고정 슬롯 등장 일수 집계', () => {
  const ws = roster(12);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const s = E.generateDay(E.autoInputFor(ds));
  E.getDB().schedules[ds] = s; E.invalidateStats();
  const someone = E.DAY_SLOTS.map(sl => s.assign[sl]).find(Boolean);
  assert.equal(E.scheduleRefCount(someone), 1);
  assert.equal(E.scheduleRefCount('없는사람'), 0);
});

test('validateScheduleCached: 같은 날짜는 캐시 재사용, invalidate 후 재계산', () => {
  const ws = roster(12);
  E.setDB(freshDB({ workers: ws }));
  const ds = '2026-06-15';
  const s = E.generateDay(E.autoInputFor(ds));
  E.getDB().schedules[ds] = s; E.invalidateStats();
  const a = E.validateScheduleCached(s);
  assert.equal(E.validateScheduleCached(s), a);   // 동일 객체 = 캐시 적중
  E.invalidateStats();
  assert.notEqual(E.validateScheduleCached(s), a); // 새로 계산
});

test('밥교대 변경은 전체 재생성 없이 필요한 칸만 바꾼다 (repairRoleChange)', () => {
  // 새 밥교대자가 설 수 없게 된 칸만 비우고 다른 사람으로 채운다. 나머지 칸은 그대로, 새 경고도 없어야 한다.
  let a = 4242;
  const rnd = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let checked = 0, withChanges = 0;
  for (let k = 0; k < 30; k++) {
    const ws = roster(8 + Math.floor(rnd() * 8), Math.floor(rnd() * 3), 'm' + k + '_');
    E.setDB(freshDB({ workers: ws }));
    let ds = '2026-06-01';
    for (let d = 0; d < 4; d++) { E.getDB().schedules[ds] = E.generateDay(E.autoInputFor(ds)); E.invalidateStats(); ds = E.addDays(ds, 1); }
    const s = E.getDB().schedules[E.addDays(ds, -1)];
    for (const kind of ['nextMeal', 'meal']) {
      const roles = [s.dutyId, s.situationId, s.prevDutyId, s.prevSituationId, s.nextDutyId, s.nextSituationId];
      const cands = ws.filter(w => w.canMeal && !roles.includes(w.id) && w.id !== (kind === 'nextMeal' ? s.nextMealId : s.mealId));
      if (!cands.length) continue;
      const N = cands[Math.floor(rnd() * cands.length)].id;
      const before = new Set(E.validateSchedule(s));
      const { sched: t, changes, unresolved } = E.repairRoleChange(s, kind, N);
      checked++; if (changes.length) withChanges++;
      if (kind === 'nextMeal') {
        assert.equal(t.fixed['17:30'], N);
        assert.ok(!Object.values(t.night).includes(N), '다음날 밥교대자가 오늘 야간에 남음');
        assert.notEqual(t.assign['16:30'], N, '17:30과 인접한 16:30에 남음');
      } else {
        assert.equal(t.mealId, N);
        assert.ok(!E.DAY_SLOTS.some(sl => t.assign[sl] === N), '당일 밥교대자가 주간 칸에 남음');
      }
      assert.notEqual(t.patrolExtra, N);
      const nm = E.nameOf(N);
      const fresh = E.validateSchedule(t).filter(m => !before.has(m) && !m.includes(nm));
      assert.deepEqual(fresh, [], '수정으로 새 문제가 생김');
      const touched = new Set(changes.map(c => c.key).concat(unresolved.map(u => u.key)));
      E.DAY_SLOTS.forEach(sl => { if (!touched.has('D:' + sl)) assert.equal(t.assign[sl] || null, s.assign[sl] || null, sl + ' 칸이 이유 없이 바뀜'); });
      [1, 2, 3, 4].forEach(b => { if (!touched.has('N:' + b)) assert.equal(t.night[b] || null, s.night[b] || null, b + '번초가 이유 없이 바뀜'); });
    }
  }
  assert.ok(checked > 20 && withChanges > 5, '검증 표본이 너무 적음');
});

test('explainAssignment: 순찰·다음날 밥교대는 설명의 1순위가 실제 배정자, 주간·야간도 대부분 1순위', () => {
  const db = E.migrate({ workers: roster(13, 3) });
  E.setDB(db); E.invalidateStats();
  let ds = '2026-07-01';
  for (let d = 0; d < 40; d++) {
    const inp = E.autoInputFor(ds);
    inp.dutyId = inp.dutyId || 'w' + ((d * 3) % 13); inp.situationId = inp.situationId || 'w' + ((d * 3 + 1) % 13);
    inp.nextDutyId = 'w' + (((d + 1) * 3) % 13); inp.nextSituationId = 'w' + (((d + 1) * 3 + 1) % 13);
    db.schedules[ds] = E.generateDay(inp); E.invalidateStats(); ds = E.addDays(ds, 1);
  }
  const first = x => x.ranked.every(r => !r.ahead) && !x.lines.some(l => l.startsWith('규칙상'));
  let slots = 0, top = 0;
  Object.keys(db.schedules).slice(10).forEach(d => {
    const s = db.schedules[d];
    assert.ok(first(E.explainAssignment(s, 'P')), d + ' 순찰');
    assert.ok(first(E.explainAssignment(s, 'nextMeal')), d + ' 다음날 밥교대');
    assert.equal(E.explainAssignment(s, 'E:19:30').kind, 'rule');
    E.SCHED_KEYS.filter(k => k[0] === 'D' || k[0] === 'N').forEach(k => {
      const x = E.explainAssignment(s, k);
      if (x.kind !== 'rank' || !x.who) return;
      slots++; if (first(x)) top++;
      assert.ok(!x.lines.some(l => l.startsWith('규칙상')), d + ' ' + k + ' 배정자가 후보 조건에서 탈락');
    });
  });
  assert.ok(top / slots > 0.85, '1순위 일치율 ' + (top / slots).toFixed(2));
});

test('유조차 운전병: 평일이라도 휴일이면 오후 1칸 (공휴일·지정 휴무일·직장 휴무일), 휴일 금요일은 야간 대신 오후', () => {
  const ws = roster(14);
  const fuel = ws[0];
  E.setDB(freshDB({ workers: ws }));
  const db = E.getDB();
  db.prebook.push(E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-10-05' }));   // 10/5(월)~10/11(일), 10/9(금) 한글날
  db.holidays['2026-10-06'] = '부대 휴무';                                                     // 화: 지정 휴무일
  E.invalidateStats();
  const run = (ds, tweak) => { const inp = E.autoInputFor(ds); if (tweak) tweak(inp);
    [inp.dutyId, inp.situationId, inp.prevDutyId, inp.prevSituationId, inp.nextDutyId, inp.nextSituationId].forEach(id => assert.notEqual(id, fuel.id));
    const s = E.generateDay(inp); db.schedules[ds] = s; E.invalidateStats(); return s; };
  const shape = s => ({ day: daySlotsOf(s, fuel.id), night: E.NIGHT_BUNCHO.filter(b => s.night[b.id] === fuel.id).length });
  const mon = shape(run('2026-10-05'));
  assert.equal(mon.day.length, 1, '대체공휴일(월, 개천절)에 오후 1칸'); assert.equal(mon.night, 0);
  const tue = shape(run('2026-10-06'));
  assert.equal(tue.day.length, 1, '지정 휴무일(화)에 오후 1칸'); assert.ok(E.FUEL_DAY_SLOTS.includes(tue.day[0])); assert.equal(tue.night, 0);
  const wed = shape(run('2026-10-07', inp => { inp.workHoliday = true; }));
  assert.equal(wed.day.length, 1, '직장 휴무일로 체크한 수요일에 오후 1칸');
  const thu = shape(run('2026-10-08'));
  assert.deepEqual(thu, { day: [], night: 0 }, '휴일 아닌 목요일은 종일 열외');
  const fri = shape(run('2026-10-09'));
  assert.equal(fri.day.length, 1, '한글날(금)은 오후 1칸'); assert.equal(fri.night, 0, '휴일 금요일은 야간 없음');
  ['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-09'].forEach(ds => {
    assert.deepEqual(E.validateSchedule(db.schedules[ds]).filter(m => /열외인데|사전등록 충돌/.test(m)), [], ds + ' 허용 칸이 위반으로 잡힘');
  });
  const fst = E.buildStats(null)[fuel.id];
  assert.equal(fst.denom, 0, '휴일 근무도 분모 제외 유지');
  assert.equal(fst.hours, 0, '휴일 유조차 부분근무가 근무시간에 잡힘');
});

test('유조차 운전병: 직접 고쳐도 허용 칸 한 자리는 경고 없음, 두 번째 칸·허용 안 되는 날은 경고', () => {
  const ws = roster(14);
  const fuel = ws[0];
  E.setDB(freshDB({ workers: ws }));
  const db = E.getDB();
  db.prebook.push(E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-06-15' }));
  E.invalidateStats();
  const warns = s => E.validateSchedule(s).filter(m => m.includes(fuel.name) && /열외인데|사전등록 충돌/.test(m));
  // 토요일: 자동 배정된 칸을 다른 오후 칸으로 옮김
  const sat = E.generateDay(E.autoInputFor('2026-06-20')); db.schedules['2026-06-20'] = sat; E.invalidateStats();
  const cur = E.DAY_SLOTS.find(sl => sat.assign[sl] === fuel.id);
  const to = E.FUEL_DAY_SLOTS.find(sl => sl !== cur && !(sat.fixed && sat.fixed[sl]));
  const orig = JSON.parse(JSON.stringify(sat));
  E.schedKeySet(sat, 'D:' + cur, sat.assign[to], orig); E.schedKeySet(sat, 'D:' + to, fuel.id, orig);
  assert.deepEqual(warns(sat), [], '허용 칸 안에서 옮긴 것이 경고됨');
  // 두 번째 허용 칸까지 배정하면 한 칸은 경고
  const third = E.FUEL_DAY_SLOTS.find(sl => sl !== to && !(sat.fixed && sat.fixed[sl]));
  E.schedKeySet(sat, 'D:' + third, fuel.id, orig);
  assert.ok(warns(sat).length >= 1, '두 번째 칸이 경고되지 않음');
  // 일요일: 오후 칸을 모두 시간대 열외해 자동 배정이 없던 표(fuelId 없음)에 직접 한 칸 넣기
  const inp = E.autoInputFor('2026-06-21'); inp.slotEx = { [fuel.id]: [] };
  const sun = E.generateDay(Object.assign(inp, { slotEx: {} }));
  sun.fuelId = null; E.DAY_SLOTS.forEach(sl => { if (sun.assign[sl] === fuel.id) sun.assign[sl] = 'x'; });
  db.schedules['2026-06-21'] = sun; E.invalidateStats();
  sun.assign['15:30'] = fuel.id;
  assert.deepEqual(warns(sun), [], '생성 기록 없이 직접 넣은 허용 칸이 경고됨');
  // 월요일(평일): 직접 넣으면 경고
  const mon = E.generateDay(E.autoInputFor('2026-06-15')); db.schedules['2026-06-15'] = mon; E.invalidateStats();
  mon.assign['15:30'] = fuel.id;
  assert.ok(warns(mon).length >= 1, '허용 안 되는 평일 배정이 경고되지 않음');
  // 금요일: 번초를 다른 번초로 옮겨도 경고 없음
  const fri = E.generateDay(E.autoInputFor('2026-06-19')); db.schedules['2026-06-19'] = fri; E.invalidateStats();
  const nb = E.NIGHT_BUNCHO.find(b => fri.night[b.id] === fuel.id);
  if (nb) { const o = nb.id === 1 ? 2 : 1, other = fri.night[o]; fri.night[o] = fuel.id; fri.night[nb.id] = other;
    assert.deepEqual(warns(fri), [], '금요일 번초를 옮긴 것이 경고됨'); }
});

/* ---------- 근무표 화면: 사람별 이 표 시간 ---------- */
test('schedHoursByWorker: 표 한 장 시간이 누적 통계 증가분과 같다', () => {
  const ws = roster(12, 2, 'h');
  E.setDB(freshDB({ workers: ws }));
  let ds = '2026-06-01';
  for (let d = 0; d < 5; d++) {
    E.getDB().schedules[ds] = E.generateDay(E.autoInputFor(ds)); E.invalidateStats();
    ds = E.addDays(ds, 1);
  }
  const last = '2026-06-05', before = E.buildStats(last), after = E.buildStats(null);
  const h = E.schedHoursByWorker(E.getDB().schedules[last]);
  ws.forEach(w => assert.ok(Math.abs((h[w.id] || 0) - (after[w.id].hours - before[w.id].hours)) < 1e-9, w.name));
  assert.ok(Object.values(h).some(x => x > 0));
});

/* ---------- 전역일·복무율 ---------- */
test('dischargeDate: 입대일 + 18개월 - 1일', () => {
  assert.equal(E.dischargeDate('2026-01-05'), '2027-07-04');
  assert.equal(E.dischargeDate('2026-03-01'), '2027-08-31');
  assert.equal(E.dischargeDate('2026-08-31'), '2028-02-28');   // 2028-02-31 없음 → 말일(29) - 1
  assert.equal(E.dischargeDate(null), null);
  assert.equal(E.normWorker({ name: 'a', enlistDate: '2026-01-05' }, 0).enlistDate, '2026-01-05');
  assert.equal(E.normWorker({ name: 'a', enlistDate: 'x' }, 0).enlistDate, null);
});
test('serviceProgress: 입대일 0%, 전역일 100%, 일수', () => {
  const at = d => new Date(d + 'T00:00:00').getTime();
  assert.equal(E.serviceProgress('2026-01-05', at('2026-01-05')).pct, 0);
  assert.equal(E.serviceProgress('2026-01-05', at('2027-07-04')).pct, 100);
  const p = E.serviceProgress('2026-01-05', at('2026-01-05') + 86400000 * 10 + 3600000);
  assert.equal(p.dayN, 11); assert.equal(p.discharge, '2027-07-04'); assert.equal(p.left, 545 - 10);
  assert.equal(p.total, 546);   // 2026-01-05 ~ 2027-07-04, 양 끝 포함
  assert.equal(E.serviceProgress('2026-01-05', at('2027-07-04')).dayN, 546);   // 전역일 = 마지막 날(546일째)
  assert.ok(p.pct > 0 && p.pct < 100);
});

/* ---------- 고정배식조·주간상황병 폐지 및 v2 자동 복귀 ---------- */
test('사전등록 폐지: mess(고정배식조)·sitday는 무시되고 migrate에서 자동 정리된다', () => {
  assert.equal(E.normPrebook({ kind: 'mess', wid: 'x', start: '2026-06-18' }), null);
  assert.equal(E.normPrebook({ kind: 'sitday', wid: 'x', start: '2026-06-18' }), null);
  const ws = roster(12, 0, 'ms');
  const raw = freshDB({
    workers: ws,
    prebook: [
      { id: 'p1', kind: 'mess', wid: ws[0].id, start: '2026-06-15', end: '2026-06-21', note: '' },
      { id: 'p2', kind: 'sitday', wid: ws[1].id, start: '2026-06-16', end: '2026-06-16', note: '' },
      { id: 'p3', kind: 'vacation', wid: ws[2].id, start: '2026-06-17', end: '2026-06-18', note: '' }
    ]
  });
  raw.settings.v2 = { since: '2026-06-15', gateStart: '2026-06-15' };
  const mig = E.migrate(raw);
  assert.equal(mig.settings.v2, undefined, 'migrate 시 settings.v2 제거');
  assert.deepEqual(mig.prebook.map(p => p.kind), ['vacation'], 'mess/sitday 사전등록 제거');
});

/* ---------- 밥교대 7일 텀 ---------- */
test('밥교대: 후보가 있으면 같은 사람이 7일 안에 다시 서지 않는다', () => {
  const ws = roster(16, 0, 'mg');
  E.setDB(freshDB({ workers: ws }));
  let ds = '2026-06-01';
  const meals = {};
  for (let d = 0; d < 35; d++) {
    const inp = E.autoInputFor(ds);
    inp.dutyId = inp.dutyId || ws[(d * 3) % 16].id; inp.situationId = inp.situationId || ws[(d * 3 + 1) % 16].id;
    inp.nextDutyId = ws[((d + 1) * 3) % 16].id; inp.nextSituationId = ws[((d + 1) * 3 + 1) % 16].id;
    const s = E.generateDay(inp);
    E.getDB().schedules[ds] = s; E.invalidateStats();
    if (s.mealId) (meals[s.mealId] = meals[s.mealId] || []).push(ds);
    ds = E.addDays(ds, 1);
  }
  const gaps = [];
  Object.entries(meals).forEach(([id, ds]) => { for (let i = 1; i < ds.length; i++) {
    const g = (new Date(ds[i]) - new Date(ds[i - 1])) / 86400000; if (g < 7) gaps.push(id + ' ' + ds[i - 1] + '→' + ds[i]); } });
  assert.deepEqual(gaps, [], '7일 안에 밥교대 반복');
  assert.ok(Object.keys(meals).length >= 5, '밥교대가 여러 명에게 돌아감');
});
test('밥교대 7일 텀: 후보가 그 사람뿐이면 완화해서라도 배정', () => {
  const only = mkWorker('M', { id: 'mg-only' });
  const others = []; for (let i = 0; i < 13; i++) others.push(mkWorker('W' + i, { id: 'mgo' + i, roleType: i % 2 ? 'duty' : 'situation', canMeal: false }));
  E.setDB(freshDB({ workers: [only].concat(others) }));
  E.getDB().schedules['2026-06-12'] = { date: '2026-06-12', mealId: only.id, assign: {}, night: {}, fixed: {} };
  E.invalidateStats();
  const inp = E.autoInputFor('2026-06-15'); inp.dutyId = others[1].id; inp.situationId = others[0].id;
  assert.equal(E.generateDay(inp).mealId, only.id);   // 6/12에 섰지만(3일 전) 후보가 이 사람뿐
});

/* ---------- 유조차: 당직·근무취침 날에는 오후 1칸도 안 선다 ---------- */
test('유조차 운전병이 근무취침(전날 당직)·당직인 토요일엔 오후 칸 사전배정 없음', () => {
  const ws = roster(14, 0, 'fr');
  const fuel = ws.find(w => w.roleType === 'duty');
  E.setDB(freshDB({ workers: ws }));
  E.getDB().prebook.push(E.normPrebook({ kind: 'fueltruck', wid: fuel.id, start: '2026-06-15' }));
  E.invalidateStats();
  const others = ws.filter(w => w.id !== fuel.id);
  [['prevDutyId', '근무취침'], ['dutyId', '당직']].forEach(([k, label]) => {
    const inp = E.autoInputFor('2026-06-20');   // 토
    inp.dutyId = others[0].id; inp.situationId = others[1].id; inp.prevDutyId = others[2].id; inp.prevSituationId = others[3].id;
    inp[k] = fuel.id;
    inp.bothEx = [...new Set([...(inp.bothEx || []), fuel.id])];   // 화면에서 열외로 넘어온 경우까지
    const s = E.generateDay(inp);
    const fuelDay = E.FUEL_DAY_SLOTS.filter(sl => s.assign && s.assign[sl] === fuel.id);
    assert.deepEqual(fuelDay, [], label + '인데 오후 칸 배정: ' + fuelDay.join(','));
  });
  // 역할 없는 토요일은 그대로 1칸
  const inp = E.autoInputFor('2026-06-20');
  inp.dutyId = others[0].id; inp.situationId = others[1].id; inp.prevDutyId = others[2].id; inp.prevSituationId = others[3].id;
  const s = E.generateDay(inp);
  assert.equal(E.FUEL_DAY_SLOTS.filter(sl => s.assign && s.assign[sl] === fuel.id).length, 1);
});

/* ---------- 안식교 ---------- */
test('안식교: 토요일 07:30~14:30 열외(06:30 등은 가능), 다음날 토요일 밥교대 제외', () => {
  const ws = roster(9, 0, 'cs');
  const ctl = mkWorker('안식', { id: 'cs-ctl', isSabbath: true, roleType: 'situation' });
  const all = ws.concat([ctl]);
  E.setDB(freshDB({ workers: all }));
  assert.equal(E.getDB().workers.find(w => w.id === ctl.id).isSabbath, true);
  const day = [];
  for (let k = 0; k < 6; k++) {   // 토요일 여러 번 — 06:30·15:30 같은 칸에는 들어갈 수 있어야
    const ds = E.addDays('2026-06-20', 7 * k);
    const inp = E.autoInputFor(ds);
    inp.dutyId = ws[1].id; inp.situationId = ws[0].id; inp.prevDutyId = ws[3].id; inp.prevSituationId = ws[2].id;
    const s = E.generateDay(inp);
    const got = daySlotsOf(s, ctl.id);
    assert.ok(got.every(sl => !E.SABBATH_SAT_SLOTS.includes(sl)), ds + ' 열외 칸 배정: ' + got);
    assert.notEqual(s.mealId, ctl.id);
    assert.ok(E.validateSchedule(s).every(m => !m.includes('안식')));
    day.push(...got);
    E.getDB().schedules[ds] = s; E.invalidateStats();
  }
  // 금요일 표의 '다음날 밥교대'(토요일 밥교대)로 안식교 인원을 뽑지 않는다
  for (let k = 0; k < 5; k++) {
    const fri = E.addDays('2026-06-19', 7 * k);
    const inp = E.autoInputFor(fri);
    inp.dutyId = ws[5].id; inp.situationId = ws[4].id; inp.nextDutyId = ws[7].id; inp.nextSituationId = ws[6].id;
    assert.notEqual(E.generateDay(inp).nextMealId, ctl.id, fri + ' 토요일 밥교대로 안식교');
  }
  // 일요일은 평소대로
  const sun = E.autoInputFor('2026-06-21'); sun.dutyId = ws[1].id; sun.situationId = ws[0].id;
  assert.deepEqual(E.sabbathSatSlotEx('2026-06-21'), {});
});
/* ---------- 매일 2명 배식조 (3구분: 평일·토·일·휴일) ---------- */
function genRun(ws, start, days, opts = {}) {
  let ds = start;
  for (let d = 0; d < days; d++) {
    const inp = E.autoInputFor(ds);
    inp.dutyId = inp.dutyId || ws[(d * 3) % ws.length].id; inp.situationId = inp.situationId || ws[(d * 3 + 1) % ws.length].id;
    inp.nextDutyId = ws[((d + 1) * 3) % ws.length].id; inp.nextSituationId = ws[((d + 1) * 3 + 1) % ws.length].id;
    inp.next2DutyId = ws[((d + 2) * 3) % ws.length].id; inp.next2SituationId = ws[((d + 2) * 3 + 1) % ws.length].id;
    const s = E.generateDay(inp);
    E.getDB().schedules[ds] = s; E.invalidateStats(); ds = E.addDays(ds, 1);
  }
}
test('배식조: 매일 2명, 전날 야간·당일 CCTV/밥교대/순찰 열외, 연속 방지, 분모·시간(토2h/그외3h) 포함', () => {
  const ws = roster(18, 0, 'xm');
  ws.forEach(w => { w.canXmess = true; });
  // 운항병 1명·안식교 1명 포함
  ws[16].isNavigator = true; ws[16].roleType = 'duty';
  ws[17].isSabbath = true;
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  genRun(ws, '2026-06-01', 28);   // 4주(월~일)
  const S = E.getDB().schedules;
  Object.keys(S).sort().forEach(ds => {
    const s = S[ds];
    assert.equal(s.messIds.length, 2, ds + ' 배식조가 2명이 아님');
    assert.equal(new Set(s.messIds).size, 2, ds + ' 배식조 2명 중복');
    assert.equal(s.nextMessIds.length, 2, ds + ' 다음날 배식조가 2명이 아님');
    // 운항병은 평일 배식조 불가, 안식교는 토요일 배식조 불가
    if (E.dayType(ds) === 'wd') assert.ok(!s.messIds.includes(ws[16].id), ds + ' 평일에 운항병 배식조');
    if (E.dow(ds) === 6) assert.ok(!s.messIds.includes(ws[17].id), ds + ' 토요일에 안식교 배식조');
    s.messIds.forEach(x => {
      const used = [...Object.values(s.assign || {}), ...Object.values(s.fixed || {}), ...Object.values(s.night || {}), s.patrolExtra, s.mealId, s.dutyId, s.situationId];
      assert.ok(!used.includes(x), ds + ' 배식조가 당일 근무에 배정됨');
    });
    const prev = S[E.addDays(ds, -1)];
    if (prev) {
      assert.deepEqual(prev.nextMessIds, s.messIds, ds + ' 전날 다음날 배식조 이어받기 불일치');
      s.messIds.forEach(x => {
        assert.ok(!prev.messIds.includes(x), ds + ' 이틀 연속 배식조');
        assert.ok(!Object.values(prev.night || {}).includes(x), ds + ' 전날 야간자가 오늘 배식조');
      });
    }
    assert.ok(E.validateSchedule(s).every(m => !m.includes('배식조')), ds + ' ' + E.validateSchedule(s).join(' | '));
  });
  // 배식조 설명: 실제 배정자가 1순위 (앞선 후보 없음)
  Object.values(S).forEach(s => {
    const ex0 = E.explainAssignment(s, 'nextMess0');
    assert.equal(ex0.who, s.nextMessIds[0], s.date + ' nextMess0 who');
    assert.ok(ex0.ranked.every(r => !r.ahead), s.date + ' nextMess0 앞선 후보 있음');
    const ex1 = E.explainAssignment(s, 'nextMess1');
    assert.equal(ex1.who, s.nextMessIds[1], s.date + ' nextMess1 who');
    assert.ok(ex1.ranked.every(r => !r.ahead), s.date + ' nextMess1 앞선 후보 있음');
  });
  // 분모 포함 확인: 배식조를 선 날도 denom에서 빠지지 않는다
  const st = E.buildStats(null);
  const messSum = ws.reduce((a, w) => a + st[w.id].messNum.weekday + st[w.id].messNum.sat + st[w.id].messNum.sun, 0);
  assert.equal(messSum, 28 * 2, '28일×2명=56회 배식조 통계 합 불일치');
  // 하루 2명 × 토요일(2h) / 그외(3h) 시간 포함
  const satS = S['2026-06-06']; // 토
  const wdS = S['2026-06-08'];  // 월
  const satH = E.schedHoursByWorker(satS), wdH = E.schedHoursByWorker(wdS);
  satS.messIds.forEach(id => assert.equal(satH[id], 2, '토요일 배식조는 2시간'));
  wdS.messIds.forEach(id => assert.equal(wdH[id], 3, '평일/일·휴일 배식조는 3시간'));
});

test('과거 추가배식조(xmessId) 합산 및 구버전 표 호환', () => {
  const ws = roster(16, 0, 'xh');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  // 과거 표에 xmessId(평일 1명)가 저장된 경우 → 배식조(평일) 1회 + 분모 포함 + 3시간 합산
  const ds = '2026-06-01'; // 월
  E.getDB().schedules[ds] = { date: ds, workHoliday: false, nextWorkHoliday: false, assign: {}, night: {}, fixed: {},
    mealId: null, xmessId: ws[0].id, patrolExtra: null, activeIds: ws.map(w => w.id), dayEx: [], nightEx: [], bothEx: [] };
  E.invalidateStats();
  const r = E.buildStats(null)[ws[0].id];
  assert.equal(r.messNum.weekday, 1, '과거 xmessId가 배식조(평일)에 합산되어야 함');
  assert.equal(r.denom, 1, '과거 xmessId 날도 분모에 포함되어야 함');
  assert.equal(r.hours, 3, '과거 xmessId는 평일 배식조 3시간으로 계산');
  // 구버전 표(messIds/xmessId 없음)는 경고 없음
  const old = E.normSched({ date: '2026-05-01', assign: {}, night: {}, fixed: {} });
  assert.deepEqual(old.messIds, []);
  assert.ok(E.validateSchedule(old).every(m => !m.includes('배식조')));
});

/* ---------- v9.5 시간 기준 · 평일/주말 분리 · 밥교대 배정률 ---------- */
test('v9.5 시간 기준: 야간 2h, 밥교대(월~목5h/금4.5h/토·일·휴2h), 배식조(토2h/그외3h), baseHours 무시', () => {
  assert.equal(E.NIGHT_HOURS, 2);
  assert.equal(E.mealHours('2026-06-01', false), 5);    // 월
  assert.equal(E.mealHours('2026-06-04', false), 5);    // 목
  assert.equal(E.mealHours('2026-06-05', false), 4.5);  // 금
  assert.equal(E.mealHours('2026-06-06', false), 2);    // 토
  assert.equal(E.mealHours('2026-06-07', false), 2);    // 일
  assert.equal(E.mealHours('2026-06-02', true), 2);     // 평일 휴일
  assert.equal(E.messHours('2026-06-06', false), 2);    // 토
  assert.equal(E.messHours('2026-06-07', false), 3);    // 일
  assert.equal(E.messHours('2026-06-01', false), 3);    // 월

  const A = mkWorker('A', { baseHours: 99 });
  const B = mkWorker('B', { baseHours: 50 });
  const ids = [A.id, B.id];
  E.setDB(freshDB({ workers: [A, B] }));
  E.getDB().schedules['2026-06-01'] = { date: '2026-06-01', workHoliday: false, nextWorkHoliday: false,
    assign: { '06:30': A.id }, night: { '1': A.id }, fixed: {}, mealId: B.id, messIds: [], patrolExtra: null,
    activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
  E.getDB().schedules['2026-06-05'] = { date: '2026-06-05', workHoliday: false, nextWorkHoliday: false,
    assign: {}, night: {}, fixed: {}, mealId: A.id, messIds: [B.id], patrolExtra: null,
    activeIds: ids, dayEx: [], nightEx: [], bothEx: [] };
  E.invalidateStats();
  const st = E.buildStats(null);
  // A: baseHours(99) 무시 → 주간 1h + 야간 2h + 금 밥교대 4.5h = 7.5h
  assert.equal(st[A.id].hours, 7.5);
  // B: baseHours(50) 무시 → 월 밥교대 5h + 금 배식조 3h = 8h
  assert.equal(st[B.id].hours, 8);
});

test('평일·주말/휴일 통계 분리: wd + we = 전체, 06:30 순번만 통합, 평일 기록 변경이 주말 통계에 영향 없음', () => {
  const ws = roster(16, 0, 'sp');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)), holidays: { '2026-06-03': '테스트 휴일' } }));
  genRun(ws, '2026-06-01', 14);
  const wd = E.buildStats(null, null, false, 'wd');
  const we = E.buildStats(null, null, false, 'we');
  const al = E.buildStats(null);
  ws.forEach(w => {
    assert.equal(wd[w.id].denom + we[w.id].denom, al[w.id].denom, w.id + ' denom 합');
    assert.ok(Math.abs((wd[w.id].hours + we[w.id].hours) - al[w.id].hours) < 1e-9, w.id + ' hours 합');
    assert.equal(wd[w.id].nightNum + we[w.id].nightNum, al[w.id].nightNum, w.id + ' night 합');
  });
  // 06:30 순번은 평일/주말 구분 없이 하나로 — 종류별 통계도 전체 기록 값을 쓴다
  ws.forEach(w => {
    assert.equal(wd[w.id].rotAllNum, al[w.id].rotAllNum, w.id + ' 06:30 wd');
    assert.equal(we[w.id].rotAllDen, al[w.id].rotAllDen, w.id + ' 06:30 we');
    assert.equal(we[w.id].tieDay['06:30'] || '', al[w.id].tieDay['06:30'] || '', w.id + ' 06:30 last');
  });
  // 평일(6/1) 기록(06:30 외)을 크게 바꿔도 주말(we) 통계는 그대로
  const beforeWe = JSON.stringify(we);
  E.getDB().schedules['2026-06-01'].assign['07:30'] = ws[0].id;
  E.getDB().schedules['2026-06-01'].night['1'] = ws[0].id;
  E.invalidateStats();
  assert.equal(JSON.stringify(E.buildStats(null, null, false, 'we')), beforeWe);
});

test('밥교대 배정률 기준: 분모가 큰 고참(1/20)이 분모가 작은 신규(1/5)보다 우선 배정', () => {
  const vet = mkWorker('고참', { id: 'mr-vet', roleType: 'duty', canMeal: true });
  const mid = mkWorker('신규', { id: 'mr-mid', roleType: 'duty', canMeal: true, joinDate: '2026-06-16' });
  const others = [];
  for (let i = 0; i < 12; i++) others.push(mkWorker('O' + i, { id: 'mr-o' + i, roleType: i % 2 ? 'duty' : 'situation', canMeal: false }));
  const ws = [vet, mid].concat(others);
  E.setDB(freshDB({ workers: ws }));
  // 6/1~6/20: 고참은 20일 재적(6/1 밥교대 1회 → 1/20=5%), 신규는 6/16부터 5일 재적(6/16 밥교대 1회 → 1/5=20%)
  for (let i = 0; i < 20; i++) {
    const ds = E.addDays('2026-06-01', i);
    const active = i < 15 ? ws.filter(w => w.id !== mid.id).map(w => w.id) : ws.map(w => w.id);
    E.getDB().schedules[ds] = { date: ds, workHoliday: false, nextWorkHoliday: false, assign: {}, night: {}, fixed: {},
      mealId: ds === '2026-06-01' ? vet.id : (ds === '2026-06-16' ? mid.id : null),
      messIds: [], patrolExtra: null, activeIds: active, dayEx: [], nightEx: [], bothEx: [] };
  }
  E.invalidateStats();
  // 6/25(둘 다 7일 텀 초과): 고참(5%) vs 신규(20%) → 배정률이 낮은 고참이 선택되어야
  const inp = E.autoInputFor('2026-06-25');
  inp.dutyId = others[1].id; inp.situationId = others[0].id;
  const s = E.generateDay(inp);
  assert.equal(s.mealId, vet.id, '밥교대 배정률이 더 낮은 고참이 우선되어야 함');
});

/* ---------- 전역 탭: 남은 근무 예상 · 근무 잔디 ---------- */
test('workHeatmap: 근무·휴가·기록 없음·앞으로 상태와 요약', () => {
  const ws = roster(14, 0, 'hm');
  const me = ws[2];
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  genRun(ws, '2026-05-05', 10);   // 5/5 ~ 5/14
  E.getDB().prebook.push(E.normPrebook({ kind: 'vacation', wid: me.id, start: '2026-05-02', end: '2026-05-03' }));
  const { days, sum } = E.workHeatmap(me.id, '2026-05-01', '2026-05-20', '2026-05-12');
  assert.equal(days['2026-05-01'].state, 'none');
  assert.equal(days['2026-05-02'].state, 'off');
  assert.equal(days['2026-05-20'].state, 'future');
  assert.ok(['work', 'zero'].includes(days['2026-05-06'].state));
  assert.ok(days['2026-05-13'].gen);   // 오늘 이후지만 표가 있음
  let h = 0; for (let d = '2026-05-05'; d < '2026-05-12'; d = E.addDays(d, 1)) h += days[d].h;
  assert.ok(Math.abs(sum.h - h) < 1e-9 && sum.recDays === 7);
});

/* ---------- v9.5.1 수정 회귀 ---------- */
test('배식조 가능을 나중에 켠 인원: 켠 날 이전은 분모에 넣지 않아 배식조가 몰리지 않는다', () => {
  const ws = roster(20, 0, 'xs');
  ws.forEach(w => { w.canXmess = true; });
  ws[19].canXmess = false;
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  genRun(ws, '2026-06-01', 42);
  const late = E.getDB().workers[19];
  late.canXmess = true; late.xmessSince = '2026-07-13'; E.invalidateStats();
  const st = E.buildStats('2026-07-13');
  assert.deepStrictEqual(st[late.id].messDen, { weekday: 0, sat: 0, sun: 0 }, '켠 날 이전 분모는 0');
  genRun(ws, '2026-07-13', 14);
  const S = E.getDB().schedules;
  const n = Object.keys(S).filter(d => d >= '2026-07-13' && S[d].messIds.includes(late.id)).length;
  assert.ok(n <= 3, '14일 동안 ' + n + '회 — 격일로 몰리면 안 됨');
});

test('전날 지정 배식조: 밥교대 후보에서 먼저 빠지고, 결격(휴가)이면 자동으로 다른 사람으로 바뀐다 — 자동("")과 미지정이 같은 결과', () => {
  const ws = roster(18, 0, 'cm');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  genRun(ws, '2026-06-01', 3);
  const S = E.getDB().schedules, prev = S['2026-06-03'], ds = '2026-06-04';
  const [c0, c1] = prev.nextMessIds;
  // 전날 밥교대 연계를 끊어 자동 밥교대가 돌게 한다 — 그래도 연계 배식조는 밥교대가 되지 않는다
  const inp = E.autoInputFor(ds); inp.mealId = null; prev.nextMealId = null;
  inp.dutyId = inp.dutyId || ws[0].id; inp.situationId = inp.situationId || ws[1].id;
  const a = E.generateDay(Object.assign({}, inp));
  assert.deepStrictEqual(a.messIds.slice().sort(), [c0, c1].sort());
  assert.ok(![c0, c1].includes(a.mealId), '연계 배식조가 밥교대로 뽑힘');
  const b = E.generateDay(Object.assign({}, inp, { messIds: ['', ''] }));
  assert.deepStrictEqual(b.messIds, a.messIds, '[생성] 탭(자동)과 일괄 생성 결과가 같아야 함');
  // 연계된 사람이 그날 휴가로 등록되면 자동 교체
  E.getDB().prebook.push(E.normPrebook({ id: 'pbx', kind: 'vacation', wid: c0, start: ds, end: E.addDays(ds, 2) })); E.invalidateStats();
  const inp2 = E.autoInputFor(ds); inp2.dutyId = inp.dutyId; inp2.situationId = inp.situationId;
  const c = E.generateDay(Object.assign({}, inp2, { messIds: ['', ''] }));
  assert.ok(!c.messIds.includes(c0), '휴가자가 배식조로 남음');
  assert.ok(c.messIds.includes(c1));
  assert.strictEqual(c.messIds.length, 2);
  assert.ok(E.validateSchedule(c).some(m => /전날 표의 다음날 배식조/.test(m)), '전날 지정과 다르면 점검에 표시');
});

test('전날 표의 다음날 배식조와 당일 배식조 불일치 점검', () => {
  const ws = roster(18, 0, 'mm');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  genRun(ws, '2026-06-01', 2);
  const S = E.getDB().schedules, d2 = S['2026-06-02'];
  assert.ok(!E.validateSchedule(d2).some(m => /전날 표의 다음날 배식조/.test(m)));
  const other = ws.map(w => w.id).find(id => !d2.messIds.includes(id) && !S['2026-06-01'].nextMessIds.includes(id));
  S['2026-06-01'].nextMessIds = [S['2026-06-01'].nextMessIds[0], other]; E.invalidateStats();
  assert.ok(E.validateSchedule(d2).some(m => /전날 표의 다음날 배식조/.test(m)));
});

test('편집 순위: explainAssignment(rank)가 전체 후보 순서·비교 항목·점수 구성을 내고, 점수 구성 합 = score()', () => {
  const ws = roster(18, 2, 'rk');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));
  genRun(ws, '2026-06-01', 10);
  const s = E.getDB().schedules['2026-06-10'];
  ['D:06:30', 'D:10:30', 'N:2', 'P', 'meal', 'nextMeal', 'mess0', 'nextMess1'].forEach(key => {
    const x = E.explainAssignment(s, key, { rank: true });
    assert.equal(x.kind, 'rank', key);
    assert.ok(Array.isArray(x.order) && x.order.length > 0, key + ' 순위 없음');
    x.order.forEach((o, i) => {
      assert.equal(o.rank, i + 1);
      assert.ok(o.keys.length > 0, key + ' 비교 항목 없음');
      if (o.parts.length) assert.ok(Math.abs(o.parts.reduce((a, p) => a + p.v, 0) - o.total) < 1e-9, key + ' 합계 불일치');
    });
    // 순위 후보와 제외 대상은 겹치지 않는다
    const bl = new Set(x.blocked.map(b => b.id));
    assert.ok(!x.order.some(o => bl.has(o.id)), key);
  });
  // scoreParts 합 = score (주간·야간)
  const st = E.buildStats('2026-06-10');
  E.getDB().workers.forEach(w => {
    [{ isNight: false, k: '10:30' }, { isNight: true, k: null }].forEach(({ isNight, k }) => {
      const o = { stats: st, todayHours: {}, isNight, dayGrp: 'wed', nightGrp: 'weekday', bunchoId: 2 };
      assert.equal(E.scoreParts(w, k, o).reduce((a, p) => a + p.v, 0), E.score(w, k, o));
    });
  });
});

/* ---------- 2026-12-15(화) 배식조 점심·저녁 조정 (2h · 전날/당일 야간 가능) ---------- */
test('2026-12-15 배식조 시간: 이전은 토2h/그외3h, 2026-12-15부터 전 요일 2h', () => {
  assert.equal(E.MESS_2H_SINCE, '2026-12-15');
  assert.equal(E.messAllowsNight('2026-12-14'), false);
  assert.equal(E.messAllowsNight('2026-12-15'), true);
  assert.equal(E.messHours('2026-12-12'), 2); // 토 (이전)
  assert.equal(E.messHours('2026-12-13'), 3); // 일 (이전)
  assert.equal(E.messHours('2026-12-14'), 3); // 월 (이전)
  assert.equal(E.messHours('2026-12-15'), 2); // 화 (시행일)
  assert.equal(E.messHours('2026-12-16'), 2); // 수
  assert.equal(E.messHours('2026-12-20'), 2); // 일 (시행 이후)
});

test('2026-12-14(월)→15(화) 경계: 월 배식조는 기존(3h·야간 불가), 화 배식조부터 전날(월)·당일(화) 야간 후보 포함 및 연속 야간 제약 유지', () => {
  const ws = roster(18, 0, 'm2h');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));

  // 2026-12-13(일) ~ 2026-12-31(목) 19일 연속 생성
  genRun(ws, '2026-12-13', 19);
  const S = E.getDB().schedules;

  // 1) 2026-12-13(일): 12/14(월) 배식조는 아직 기존 규칙 → 12/13 야간 제외
  const s13 = S['2026-12-13'];
  const pool13 = E.nightPool(s13);
  s13.nextMessIds.forEach(id => {
    assert.ok(!Object.values(s13.night).includes(id), '12/13 야간에 12/14 배식조가 들어가면 안 됨');
    assert.ok(pool13.blocked.some(b => b.id === id && b.reason === '다음날 배식조'), '12/13 nightPool은 12/14 배식조를 제외해야 함');
  });

  // 2) 2026-12-14(월): 당일 배식조는 3h·야간 제외, 다음날(12/15 화) 배식조는 월 야간 후보에 포함
  const s14 = S['2026-12-14'];
  const h14 = E.schedHoursByWorker(s14);
  const pool14 = E.nightPool(s14);
  const ex14N = E.explainAssignment(s14, 'N:1', { rank: true });
  s14.messIds.forEach(id => {
    assert.equal(h14[id], 3, '12/14(월) 배식조는 3시간');
    assert.ok(!Object.values(s14.night).includes(id), '12/14(월) 배식조는 당일 야간 불가');
    assert.ok(pool14.blocked.some(b => b.id === id && b.reason === '당일 배식조'));
  });
  s14.nextMessIds.forEach(id => {
    assert.ok(!E.xmessEx(s14).nightEx.includes(id), '12/14 xmessEx는 12/15 배식조를 야간열외에 넣지 않음');
    assert.ok(!pool14.blocked.some(b => b.id === id && /배식조/.test(b.reason)), '12/14 nightPool에서 12/15 배식조는 배식조 사유로 제외되지 않음');
    assert.ok(!ex14N.blocked.some(b => b.id === id && /배식조/.test(b.reason)), '12/14 explainAssignment에서 12/15 배식조는 배식조 사유로 제외되지 않음');
  });

  // 3) 2026-12-15(화) 이후 전 기간 검증
  let prevNightAndMessCnt = 0, sameDayNightAndMessCnt = 0;
  Object.keys(S).filter(d => d >= '2026-12-15').sort().forEach(ds => {
    const s = S[ds], prev = S[E.addDays(ds, -1)];
    const sp = E.schedHoursSplit(s), tot = E.schedHoursByWorker(s);
    const pool = E.nightPool(s);
    const exN = E.explainAssignment(s, 'N:1', { rank: true });
    const exD = E.explainAssignment(s, 'D:10:30', { rank: true });
    assert.deepEqual(prev.nextMessIds, s.messIds, ds + ' 전날 다음날 배식조 이어받기 유지');
    s.messIds.forEach(id => {
      // 근무시간 2h (야간도 섰으면 CCTV 2h 추가되어 합계 4h)
      assert.equal(sp[id].x, 2, ds + ' 배식조 시간은 2h');
      const stoodNight = Object.values(s.night).includes(id);
      assert.equal(tot[id], stoodNight ? 4 : 2, ds + ' 배식조 총시간 불일치');
      if (stoodNight) sameDayNightAndMessCnt++;
      if (Object.values(prev.night).includes(id)) prevNightAndMessCnt++;
      // 저장된 dayEx에 배식조가 섞여 들어가지 않아야 함
      assert.ok(!(s.dayEx || []).includes(id), ds + ' 저장 dayEx에 배식조가 들어가면 안 됨');
      // 당일 주간 CCTV·고정칸·순찰·밥교대·당직·상황병은 여전히 제외
      const dayUsed = [...Object.values(s.assign || {}), ...Object.values(s.fixed || {}), s.patrolExtra, s.mealId, s.dutyId, s.situationId];
      assert.ok(!dayUsed.includes(id), ds + ' 배식조가 주간/고정/순찰/밥교대/역할에 배정됨');
      assert.ok(exD.blocked.some(b => b.id === id && /배식조/.test(b.reason)), ds + ' 주간 설명에서는 배식조 제외');
      // 야간 후보에는 배식조 사유로 제외되지 않음
      assert.ok(!pool.blocked.some(b => b.id === id && /배식조/.test(b.reason)), ds + ' nightPool에서 배식조 제외 없음');
      assert.ok(!exN.blocked.some(b => b.id === id && /배식조/.test(b.reason)), ds + ' 야간 설명에서 배식조 제외 없음');
    });
    // 전날 야간과 당일 야간 연속 배정 없음 (일반 제약 그대로 적용)
    const prevN = new Set(Object.values(prev.night || {}).filter(Boolean));
    Object.values(s.night || {}).forEach(id => {
      if (id) assert.ok(!prevN.has(id), ds + ' 불필요한 야간 연속 발생: ' + id);
    });
    assert.deepEqual(E.validateSchedule(s), [], ds + ' 검증 오류: ' + E.validateSchedule(s).join(' | '));
  });
  assert.ok(prevNightAndMessCnt > 0, '12/15 이후 전날 야간 → 당일 배식조 배정이 실제로 발생해야 함');
  assert.ok(sameDayNightAndMessCnt > 0, '12/15 이후 당일 배식조 → 당일 야간 배정이 실제로 발생해야 함');

  // 4) 야간 분모 확인: 12/14 배식조는 그날 nightDen 미산입, 12/15 배식조는 그날 nightDen 산입
  const stBefore14 = E.buildStats('2026-12-14'), stAfter14 = E.buildStats('2026-12-15');
  s14.messIds.forEach(id => {
    assert.equal(stAfter14[id].nightDen - stBefore14[id].nightDen, 0, '12/14 배식조는 nightDen 제외');
  });
  const s15 = S['2026-12-15'];
  const stBefore15 = E.buildStats('2026-12-15'), stAfter15 = E.buildStats('2026-12-16');
  s15.messIds.forEach(id => {
    assert.equal(stAfter15[id].nightDen - stBefore15[id].nightDen, 1, '12/15 배식조는 nightDen 포함');
  });
});

test('2026-12-15 배식조: 전날(12/14) 야간자를 화요일 배식조로 연계해도 경고 없고, 당일(12/15) 야간 연속 시 일반 야간 연속 경고가 뜬다', () => {
  const ws = roster(18, 0, 'mcon');
  ws.forEach(w => { w.canXmess = true; });
  E.setDB(freshDB({ workers: ws.map((w, i) => E.normWorker(w, i)) }));

  // 12/14(월) 표 생성 후, 12/15 배식조 1명(target)을 12/14 1번초에 수동 배치
  const inp14 = E.autoInputFor('2026-12-14');
  inp14.dutyId = ws[0].id; inp14.situationId = ws[1].id;
  inp14.nextDutyId = ws[2].id; inp14.nextSituationId = ws[3].id;
  inp14.next2DutyId = ws[4].id; inp14.next2SituationId = ws[5].id;
  const s14 = E.generateDay(inp14);
  const target = s14.nextMessIds[0];
  // target이 아직 12/14 야간이 아니면 1번초에 넣는다
  if (!Object.values(s14.night).includes(target)) s14.night[1] = target;
  E.getDB().schedules['2026-12-14'] = s14; E.invalidateStats();
  assert.ok(!E.validateSchedule(s14).some(m => m.includes('야간/전체열외') || m.includes('배식조')),
    '12/14 야간에 12/15 배식조 배정은 정상: ' + E.validateSchedule(s14).join(' | '));

  // 12/15(화) 자동 생성: target이 전날 야간자여도 배식조로 그대로 연계되고, 당일 야간(연속)은 피한다
  const inp15 = E.autoInputFor('2026-12-15');
  inp15.nextDutyId = ws[4].id; inp15.nextSituationId = ws[5].id;
  inp15.next2DutyId = ws[6].id; inp15.next2SituationId = ws[7].id;
  const s15 = E.generateDay(inp15);
  E.getDB().schedules['2026-12-15'] = s15; E.invalidateStats();
  assert.ok(s15.messIds.includes(target), '전날(12/14) 야간자도 12/15 배식조로 연계되어야 함');
  assert.ok(!Object.values(s15.night).includes(target), '전날(12/14) 야간 선 배식조는 12/15 야간 연속을 피해야 함');
  assert.deepEqual(E.validateSchedule(s15), [], '12/15 검증 오류 없어야 함');

  // nightPool에서 target은 '이틀 연속(c2)' 티어에 있어야 한다 (정상 ok도 아니고 blocked도 아님)
  const pool15 = E.nightPool(s15);
  assert.ok(pool15.tiers.find(t => t.key === 'c2').list.some(e => e.id === target), '전날 야간 선 12/15 배식조는 nightPool c2 티어');
  assert.ok(!pool15.blocked.some(b => b.id === target), '12/15 배식조는 nightPool blocked가 아님');

  // 수동으로 12/15 야간에도 넣으면 일반 '야간 연속' 경고가 뜨고 '야간/전체열외' 경고는 뜨지 않는다
  const dup = JSON.parse(JSON.stringify(s15));
  dup.night[2] = target;
  const msgs = E.validateSchedule(dup);
  assert.ok(msgs.some(m => m.includes('야간 연속')), '전날+당일 야간 시 일반 야간 연속 경고 발생');
  assert.ok(!msgs.some(m => m.includes('야간/전체열외')), '배식조 열외 경고는 발생하지 않음');
});

