/* 평일외출 · 종교 회귀 테스트 */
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
    roleType: i % 2 ? 'duty' : 'situation', canMeal: true, canXmess: i >= 4, active: true }, i));
  return ws;
}
const WED = '2026-12-09', THU = '2026-12-10', FRI = '2026-12-11', SUN = '2026-12-13';
const base = (ds, ws, extra = {}) => Object.assign({
  date: ds, workHoliday: false, nextWorkHoliday: E.dayGroup(E.addDays(ds, 1), false) === 'weekend',
  dutyId: ws[0].id, situationId: ws[1].id, nextDutyId: ws[2].id, nextSituationId: ws[3].id,
  prevDutyId: ws[18].id, prevSituationId: ws[19].id,
}, extra);

test('normPrebook: 평일외출은 하루 단위', () => {
  const p = E.normPrebook({ kind: 'outing', wid: 'x', start: '2026-12-10', end: '2026-12-12' });
  assert.equal(p.kind, 'outing'); assert.equal(p.end, '2026-12-10');
});

test('다음날 외출자는 다음날 밥교대·다음날 배식조 후보에서 빠진다', () => {
  const ws = roster(20, 'oa');
  E.setDB(freshDB({ workers: ws }));
  const s0 = E.generateDay(base(WED, ws));
  const picked = [s0.nextMealId, ...s0.nextMessIds].filter(Boolean);
  assert.ok(picked.length >= 2);
  const s1 = E.generateDay(base(WED, ws, { nextOuting: picked }));
  picked.forEach(id => {
    assert.notEqual(s1.nextMealId, id);
    assert.ok(!s1.nextMessIds.includes(id));
  });
  assert.deepEqual(s1.nextOuting.slice().sort(), picked.slice().sort());
});

test('외출 당일(월~목): 저녁 고정칸·순찰·밥교대·배식조에 없고, 다음날 밥교대여도 17:30은 대체된다', () => {
  const ws = roster(20, 'ob');
  E.setDB(freshDB({ workers: ws }));
  const x = ws[10].id;
  const s = E.generateDay(base(WED, ws, { nextMealId: x, outing: [x] }));
  assert.equal(s.nextMealId, x);                 // 다음날 밥교대 지정은 그대로
  assert.ok(s.fixed['17:30'] && s.fixed['17:30'] !== x);
  assert.notEqual(s.patrolExtra, x);
  assert.notEqual(s.mealId, x);
  assert.ok(!s.messIds.includes(x));
  E.getDB().schedules[WED] = s;
  const v = E.validateSchedule(s);
  assert.ok(!v.some(m => /외출 시간 겹침/.test(m)), v.join('\n'));
  // 대체자는 16:30과 붙지 않는다
  assert.notEqual(s.assign['16:30'], s.fixed['17:30']);
  const why = E.explainAssignment(s, 'E:17:30');
  assert.match(why.lines.join(' '), /외출/);
});

test('외출 당일(금): 15:30·16:30·17:00 순찰 제외', () => {
  const ws = roster(20, 'oc');
  E.setDB(freshDB({ workers: ws }));
  const outs = [ws[6].id, ws[7].id, ws[8].id, ws[9].id];
  const s = E.generateDay(base(FRI, ws, { outing: outs }));
  outs.forEach(id => {
    assert.notEqual(s.assign['15:30'], id);
    assert.notEqual(s.assign['16:30'], id);
    assert.notEqual(s.patrolExtra, id);
    assert.ok(s.slotEx[id].includes('15:30') && s.slotEx[id].includes('16:30'));
  });
  assert.deepEqual(s.outing.slice().sort(), outs.slice().sort());
});

test('휴무일에는 외출을 무시한다', () => {
  const ws = roster(20, 'od');
  E.setDB(freshDB({ workers: ws }));
  const s = E.generateDay(base(WED, ws, { workHoliday: true, outing: [ws[9].id] }));
  assert.deepEqual(s.outing, []);
  const s2 = E.generateDay(base(FRI, ws, { nextOuting: [ws[9].id] }));   // 다음날 토요일
  assert.deepEqual(s2.nextOuting, []);
});

test('전날 표의 다음날 외출과 평일외출 일정이 당일 외출로 이어진다', () => {
  const ws = roster(20, 'oe');
  E.setDB(freshDB({ workers: ws, prebook: [E.normPrebook({ kind: 'outing', wid: ws[12].id, start: THU })] }));
  const s0 = E.generateDay(base(WED, ws, { nextOuting: [ws[11].id] }));
  E.getDB().schedules[WED] = s0;
  assert.ok(s0.nextOuting.includes(ws[12].id) === false);   // 입력을 주면 입력이 그대로
  const auto = E.generateDay(E.autoInputFor(THU));
  assert.deepEqual(auto.outing.slice().sort(), [ws[11].id, ws[12].id].sort());
  // 일정은 전날 표에서도 다음날 밥교대·배식조 후보에서 뺀다(입력이 없을 때)
  const s1 = E.generateDay(base(WED, ws));
  assert.ok(s1.nextOuting.includes(ws[12].id));
  assert.notEqual(s1.nextMealId, ws[12].id);
});

test('검증: 다음날 외출자를 다음날 당직·이틀 뒤 상황병으로 지정하면 경고', () => {
  const ws = roster(20, 'of');
  E.setDB(freshDB({ workers: ws }));
  const s = E.generateDay(base(WED, ws, { next2SituationId: ws[5].id, nextOuting: [ws[2].id, ws[5].id] }));
  const v = E.validateSchedule(s);
  assert.ok(v.some(m => m.includes('다음날 당직 ' + ws[2].name + ' — 다음날 외출자')), v.join('\n'));
  assert.ok(v.some(m => m.includes('이틀 뒤 상황병 ' + ws[5].name)), v.join('\n'));
});

test('종교: 일요일만 09:30 열외', () => {
  const ws = roster(20, 'og');
  E.setDB(freshDB({ workers: ws }));
  const rel = ws.slice(4, 14).map(w => w.id);
  const s = E.generateDay(base(SUN, ws, { workHoliday: true, religion: rel }));
  rel.forEach(id => assert.notEqual(s.assign['09:30'], id));
  assert.deepEqual(s.religion.slice().sort(), rel.slice().sort());
  const why = s.assign['09:30'] ? E.explainAssignment(s, 'D:09:30') : null;
  if (why) assert.ok(why.blocked.some(b => /종교/.test(b.reason)));
  const w = E.generateDay(base(WED, ws, { religion: rel }));
  assert.deepEqual(w.religion, []);
});

test('근무표 점수: 100점 만점, 항목별 최대 감점, 미배정은 규칙 감점', () => {
  const ws = roster(20, 'sc');
  E.setDB(freshDB({ workers: ws }));
  const s = E.generateDay(base(WED, ws));
  E.getDB().schedules[WED] = s;
  const r = E.scoreSchedule(s);
  assert.ok(r.total >= 0 && r.total <= 100);
  assert.equal(r.total, r.cats.reduce((a, c) => a + c.val, 0));
  r.cats.forEach(c => assert.ok(c.lost <= c.max));
  const t = JSON.parse(JSON.stringify(s));
  t.assign['09:30'] = null; t.assign['10:30'] = null; t.night[1] = null; t.night[2] = null; t.night[3] = null; t.night[4] = null;
  const r2 = E.scoreSchedule(t);
  const rule = r2.cats.find(c => c.k === 'rule');
  assert.equal(rule.lost, 40);                     // 6칸 × 8 = 48 → 최대 40
  assert.ok(r2.items.some(i => /미배정 6칸/.test(i.text)));
  assert.equal(E.scoreGrade(90).l, '매우 좋음'); assert.equal(E.scoreGrade(64).c, 'err');
});

test('CCTV 외 시간 분리: 밥교대·배식조·순찰 가중은 CCTV에서 빠진다', () => {
  const ws = roster(20, 'sp');
  E.setDB(freshDB({ workers: ws }));
  const s = E.generateDay(base(WED, ws));
  const h = E.schedHoursByWorker(s), sp = E.schedHoursSplit(s);
  Object.keys(h).forEach(id => { const r = sp[id]; assert.ok(Math.abs(r.c + r.m + r.x + r.p - h[id]) < 1e-9); });
  assert.equal(sp[s.mealId].c, 0);
  assert.ok(sp[s.mealId].m > 0);
  s.messIds.forEach(id => assert.ok(sp[id].x > 0));
});

test('카운트 기준일: 근무시간·배정률은 기준일부터, 06:30·밥교대 순번은 전체 기록', () => {
  const ws = roster(20, 'cf');
  const db = freshDB({ workers: ws });
  E.setDB(db);
  for (const d of ['2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02']) {
    db.schedules[d] = E.generateDay(E.autoInputFor(d)); E.invalidateStats();
  }
  const all = E.buildStats('2026-12-03');
  db.settings.countFrom = '2026-12-01'; E.invalidateStats();
  const cut = E.buildStats('2026-12-03');
  const sum = (st, f) => Object.values(st).reduce((a, r) => a + f(r), 0);
  assert.ok(sum(cut, r => r.hours) < sum(all, r => r.hours));
  assert.ok(sum(cut, r => r.denom) < sum(all, r => r.denom));
  assert.equal(sum(cut, r => r.nightNum), 8);                 // 12/1·12/2 두 장 × 4번초
  assert.equal(sum(cut, r => r.rotAllNum), sum(all, r => r.rotAllNum));   // 06:30 순번 유지
  assert.equal(sum(cut, r => r.mealNum), sum(all, r => r.mealNum));       // 밥교대 순번 유지
  assert.equal(sum(cut, r => r.patrolNum), sum(all, r => r.patrolNum));   // 순찰 순번 유지
  // 월 보기는 그 달 기록 그대로
  const nov = E.buildStats(null, '2026-11');
  assert.ok(sum(nov, r => r.hours) > 0);
});

test('카운트 기준일 마이그레이션: 설정에 키가 없을 때만 2026-12-01', () => {
  assert.equal(E.migrate({ workers: [], settings: { patrolBonus: 0.5 } }).settings.countFrom, '2026-12-01');
  assert.equal(E.migrate({ workers: [], settings: { countFrom: '' } }).settings.countFrom, '');
  assert.equal(E.migrate({ workers: [], settings: { countFrom: '2027-01-01' } }).settings.countFrom, '2027-01-01');
  assert.equal(E.migrate({ workers: [] }).settings.countFrom, '');
});
