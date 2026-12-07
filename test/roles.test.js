/* ============================================================
   역할(당직·상황병·밥교대) 교체 연동과 역할 관련 점검 회귀 테스트
   - validateSchedule이 역할자의 열외 칸 배정·고정칸 불일치·전날 표 연계 불일치를 잡는지
   - repairRoleChange가 당직·상황병 교체 시 연관 칸만 고치는지
   - linkedRoleChanges가 앞뒤 표의 19:30·21:30·18:30·20:30과 역할 지정을 함께 바꾸는지
   ============================================================ */
"use strict";
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');

function freshDB(over = {}) {
  return Object.assign({
    version: 2, lastBackupAt: null, workers: [], schedules: {}, prebook: [], holidays: {},
    settings: JSON.parse(JSON.stringify(E.DEFAULT_SETTINGS))
  }, over);
}
function roster(n, prefix) {
  const ws = [];
  for (let i = 0; i < n; i++) ws.push(E.normWorker({ id: prefix + i, name: prefix.toUpperCase() + i, roleReady: true,
    roleType: i % 2 ? 'duty' : 'situation', canMeal: true, canXmess: i < 6, active: true }, i));
  return ws;
}
const clone = o => JSON.parse(JSON.stringify(o));
/* 당직·상황병을 사전등록으로 돌려 가며 days일 생성 — 앞뒤 표의 역할이 서로 이어진다 */
function build(n, prefix, start, days) {
  const ws = roster(n, prefix);
  const D = ws.filter(w => w.roleType === 'duty'), S = ws.filter(w => w.roleType === 'situation');
  const pb = []; let ds = start;
  for (let d = 0; d < days + 2; d++) {
    pb.push(E.normPrebook({ kind: 'duty', wid: D[d % D.length].id, start: ds, end: ds, id: prefix + 'd' + d }));
    pb.push(E.normPrebook({ kind: 'situation', wid: S[d % S.length].id, start: ds, end: ds, id: prefix + 's' + d }));
    ds = E.addDays(ds, 1);
  }
  E.setDB(freshDB({ workers: ws, prebook: pb }));
  ds = start;
  for (let d = 0; d < days; d++) { E.getDB().schedules[ds] = E.generateDay(E.autoInputFor(ds)); E.invalidateStats(); ds = E.addDays(ds, 1); }
  E.getDB().prebook = []; E.invalidateStats();   // 이후 점검은 예약 충돌과 무관하게
  return { ws, D, S };
}
const ROLE_MSG = /역할 열외인데|역할 중복|와 다름|과 다름|불일치|운항병\(|비활성 기간/;

test('생성된 표에는 역할 관련 점검 항목이 없다', () => {
  for (const [n, p] of [[10, 'ga'], [14, 'gb'], [18, 'gc']]) {
    build(n, p, '2026-06-01', 10);
    Object.values(E.getDB().schedules).forEach(s =>
      assert.deepEqual(E.validateSchedule(s).filter(m => ROLE_MSG.test(m)), [], p + ' ' + s.date));
  }
});

test('점검: 역할자가 열외 칸에 들어가면 경고 (주간·순찰·야간)', () => {
  build(14, 'va', '2026-06-01', 5);
  const s = E.getDB().schedules['2026-06-03'];
  const put = (key, id) => E.validateSchedule(E.schedKeySet(clone(s), key, id, s));
  const free = E.DAY_SLOTS.find(sl => !s.fixed[sl] && sl !== '06:30');
  // 주간·순찰: 당일·전날 당직/상황병, 당일 밥교대
  [[s.dutyId, '당직'], [s.situationId, '상황병'], [s.prevDutyId, '전날 당직'], [s.prevSituationId, '전날 상황병'], [s.mealId, '밥교대']].forEach(([id, lab]) => {
    assert.ok(put('D:' + free, id).some(m => m.includes(lab) && m.includes('역할 열외인데 ' + free)), lab + ' 주간');
    assert.ok(put('P', id).some(m => m.includes(lab) && m.includes('17:00 순찰')), lab + ' 순찰');
  });
  // 야간: 위 + 다음날 당직/상황병, 다음날 밥교대 (당일 밥교대는 부족 시 폴백이라 제외)
  [[s.dutyId, '당직'], [s.nextDutyId, '다음날 당직'], [s.nextSituationId, '다음날 상황병'], [s.nextMealId, '다음날 밥교대']].forEach(([id, lab]) => {
    assert.ok(put('N:2', id).some(m => m.includes(lab) && m.includes('2번초')), lab + ' 야간');
  });
});

test('점검: 역할 고정칸이 역할자와 다르거나, 전날 표와 역할이 어긋나면 경고', () => {
  const { ws } = build(14, 'vb', '2026-06-01', 5);
  const s = E.getDB().schedules['2026-06-03'];
  const other = ws.find(w => ![s.dutyId, s.situationId, s.nextDutyId, s.nextSituationId, s.prevDutyId, s.prevSituationId, s.mealId, s.nextMealId].includes(w.id)).id;
  // 19:30 칸만 바꿈 → 다음날 당직과 다름
  assert.ok(E.validateSchedule(E.schedKeySet(clone(s), 'E:19:30', other, s)).some(m => m.startsWith('19:30') && m.includes('다음날 당직')));
  // 당직 지정만 바꿈 → 전날 표의 다음날 당직과 불일치
  assert.ok(E.validateSchedule(Object.assign(clone(s), { dutyId: other })).some(m => m.includes('전날 표의 다음날 당직')));
  // 같은 사람이 당직·다음날 당직
  assert.ok(E.validateSchedule(Object.assign(clone(s), { nextDutyId: s.dutyId })).some(m => m.startsWith('역할 중복')));
});

test('repairRoleChange: 당직·상황병 교체 시 연관 칸만 고치고 다른 사람에게 새 문제를 만들지 않는다', () => {
  let checked = 0;
  for (const [n, p] of [[12, 'ra'], [16, 'rb']]) {
    const { ws } = build(n, p, '2026-06-01', 6);
    const s = E.getDB().schedules['2026-06-04'];   // 목요일 — 14:30 상황병 고정칸이 있다
    const roles = [s.dutyId, s.situationId, s.nextDutyId, s.nextSituationId, s.prevDutyId, s.prevSituationId, s.mealId, s.nextMealId];
    const pool = ws.filter(w => !roles.includes(w.id) && !E.schedMessIds(s).includes(w.id) && !E.schedNextMessIds(s).includes(w.id));
    for (const kind of ['duty', 'sit', 'nextDuty', 'nextSit']) {
      for (const X of pool.slice(0, 4).map(w => w.id)) {
        const before = new Set(E.validateSchedule(s));
        const { sched: t, changes, unresolved, fixedChanges } = E.repairRoleChange(s, kind, X);
        checked++;
        const dayHit = E.DAY_SLOTS.filter(sl => t.assign[sl] === X), nightHit = [1, 2, 3, 4].filter(b => t.night[b] === X);
        if (kind === 'duty' || kind === 'sit') {
          assert.deepEqual(dayHit, [], kind + ' 주간 칸에 남음'); assert.notEqual(t.patrolExtra, X);
        }
        assert.deepEqual(nightHit, [], kind + ' 야간에 남음');
        if (kind === 'sit') assert.equal(t.fixed['14:30'], X, '상황병 고정칸');
        if (kind === 'nextDuty') assert.equal(t.fixed['19:30'], X);
        if (kind === 'nextSit') assert.equal(t.fixed['18:30'], X);
        assert.ok(fixedChanges.every(c => c.to === X));
        // 다른 칸은 그대로
        const touched = new Set(changes.map(c => c.key).concat(unresolved.map(u => u.key), fixedChanges.map(c => c.key)));
        E.DAY_SLOTS.forEach(sl => { if (!touched.has('D:' + sl)) assert.equal(t.assign[sl] || null, s.assign[sl] || null, kind + ' ' + sl); });
        [1, 2, 3, 4].forEach(b => { if (!touched.has('N:' + b)) assert.equal(t.night[b] || null, s.night[b] || null, kind + ' ' + b + '번초'); });
        // 새로 생긴 문제는 고른 사람 자신의 것이거나(역할 연계 등) 채우지 못한 칸뿐
        const nm = E.nameOf(X);
        const fresh = E.validateSchedule(t).filter(m => !before.has(m) && !m.includes(nm) && !/미배정|불일치/.test(m));
        assert.deepEqual(fresh, [], kind + ' 새 문제');
      }
    }
  }
  assert.ok(checked >= 16, '검증 표본이 너무 적음 '+checked);
});

test('linkedRoleChanges: 당직을 바꾸면 전날 19:30·다음날 21:30도 바뀌고, 이어진 표들의 점검이 깨끗하다', () => {
  const { ws, D, S } = build(14, 'la', '2026-06-01', 7);
  const db = E.getDB(), day = '2026-06-04';
  const s = db.schedules[day];
  const X = D.find(w => ![s.dutyId, s.nextDutyId, s.prevDutyId, db.schedules['2026-06-06'].dutyId].includes(w.id)
    && !E.schedMessIds(db.schedules['2026-06-05']).includes(w.id) && !E.schedMessIds(s).includes(w.id) && !E.schedNextMessIds(db.schedules['2026-06-03']).includes(w.id)).id;
  const before = {}; Object.keys(db.schedules).forEach(d => before[d] = new Set(E.validateSchedule(db.schedules[d])));
  const r = E.repairRoleChange(s, 'duty', X);
  const linked = E.linkedRoleChanges(s, r.sched);
  assert.deepEqual(linked.filter(L => L.ops.length).map(L => L.date), ['2026-06-03', '2026-06-05']);
  db.schedules[day] = r.sched; linked.forEach(L => { db.schedules[L.date] = L.sched; }); E.invalidateStats();
  assert.equal(db.schedules['2026-06-03'].nextDutyId, X); assert.equal(db.schedules['2026-06-03'].fixed['19:30'], X);
  assert.equal(db.schedules['2026-06-05'].prevDutyId, X); assert.equal(db.schedules['2026-06-05'].fixed['21:30'], X);
  assert.equal(db.schedules['2026-06-02'].next2DutyId, X, '이틀 전 표의 이틀 뒤 당직 기록');
  // 전날 당직(근무취침)은 다음날 주간·야간에서 빠진다
  const n = db.schedules['2026-06-05'];
  assert.ok(!E.DAY_SLOTS.some(sl => n.assign[sl] === X) && ![1, 2, 3, 4].some(b => n.night[b] === X));
  // 다른 사람에게 새 문제가 생기지 않는다 (고른 사람 자신의 겹침은 점검에 정상 표시)
  const nm = E.nameOf(X);
  Object.keys(db.schedules).forEach(d => {
    const fresh = E.validateSchedule(db.schedules[d]).filter(m => !before[d].has(m) && !/미배정/.test(m) && !m.includes(nm));
    assert.deepEqual(fresh, [], d);
  });
});

test('linkedRoleChanges: 다음날 당직·상황병 교체는 다음날 표의 당직·상황병과 이틀 뒤 21:30·20:30으로 이어진다', () => {
  const { D, S } = build(16, 'lb', '2026-06-01', 7);
  const db = E.getDB(), s = db.schedules['2026-06-03'];
  const busy = new Set(['2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05'].flatMap(d => {
    const x = db.schedules[d]; return [x.dutyId, x.situationId, x.nextDutyId, x.nextSituationId, x.mealId, x.nextMealId, ...E.schedMessIds(x), ...E.schedNextMessIds(x)];
  }));
  const XD = D.find(w => !busy.has(w.id)).id, XS = S.find(w => !busy.has(w.id)).id;
  let t = E.repairRoleChange(s, 'nextDuty', XD).sched;
  t = E.repairRoleChange(t, 'nextSit', XS).sched;
  const linked = E.linkedRoleChanges(s, t);
  const L = d => (linked.find(x => x.date === d) || {}).sched;
  assert.equal(L('2026-06-04').dutyId, XD); assert.equal(L('2026-06-04').situationId, XS);
  assert.equal(L('2026-06-05').prevDutyId, XD); assert.equal(L('2026-06-05').fixed['21:30'], XD);
  assert.equal(L('2026-06-05').prevSituationId, XS); assert.equal(L('2026-06-05').fixed['20:30'], XS);
  assert.equal(L('2026-06-02').next2DutyId, XD); assert.equal(L('2026-06-02').next2SituationId, XS);
  // 상황병 고정칸(06-04 목 14:30)도 새 상황병
  assert.equal(L('2026-06-04').fixed['14:30'], XS);
});

test('linkedRoleChanges: 원래 지정을 따르지 않는 표와 지난 표(minDate 이전)는 바꾸지 않는다', () => {
  const { D } = build(14, 'lc', '2026-06-01', 6);
  const db = E.getDB(), s = db.schedules['2026-06-04'];
  const X = D.find(w => ![s.dutyId, s.nextDutyId, s.prevDutyId].includes(w.id)).id;
  const t = Object.assign(clone(s), { dutyId: X });
  // 지난 표: 06-03은 기준일(06-04) 이전 → skipped
  const a = E.linkedRoleChanges(s, t, '2026-06-04');
  assert.deepEqual(a.map(L => L.date), ['2026-06-05']);
  assert.deepEqual(a.skipped, ['2026-06-03']);
  // 따로 고친 표: 06-05의 전날 당직이 이미 다른 사람이면 건드리지 않는다
  db.schedules['2026-06-05'].prevDutyId = D.find(w => w.id !== X && w.id !== s.dutyId).id;
  const b = E.linkedRoleChanges(s, t);
  assert.deepEqual(b.filter(L => L.ops.length).map(L => L.date), ['2026-06-03']);
});
