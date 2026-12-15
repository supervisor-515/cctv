/* ============================================================
   CCTV 근무표 자동배정 — 배정 엔진 / 통계 / 검증 (DOM 비의존)
   index.html에서 <script src="engine.js">로 로드되며,
   Node에서도 require()로 불러와 테스트할 수 있습니다.
   ============================================================ */
"use strict";

/* ---------- 시간 구조 상수 ---------- */
const DAY_SLOTS = ['06:30','07:30','08:30','09:30','10:30','11:30','12:30','13:30','14:30','15:30','16:30'];
const EVENING   = ['17:30','18:30','19:30','20:30','21:30'];
const NIGHT_BUNCHO = [
  {id:1, slots:['22:30','02:30']},
  {id:2, slots:['23:30','03:30']},
  {id:3, slots:['00:30','04:30']},
  {id:4, slots:['01:30','05:30']},
];
// 06:30 기준 24슬롯 시계순 (인접 판정용)
const SLOT_ORDER = ['06:30','07:30','08:30','09:30','10:30','11:30','12:30','13:30','14:30','15:30','16:30',
  '17:30','18:30','19:30','20:30','21:30','22:30','23:30','00:30','01:30','02:30','03:30','04:30','05:30'];
const MORNING_AFTER_NIGHT = ['06:30','07:30','08:30']; // 전날 야간자 다음날 열외
// 유조차 운전병(정)이 부분근무로 설 수 있는 주간 칸 (토·일·휴일 한정, 이 중 1칸)
const FUEL_DAY_SLOTS = ['12:30','13:30','14:30','15:30','16:30'];
/* 시간대 열외(부분 열외) 밴드 — 주간 11칸을 셋으로 끊고 야간은 번초 4개.
   저녁(17:30~21:30)은 역할 고정이라 열외 대상이 아니다. */
const EX_BANDS = [
  {id:'morning',   label:'아침', range:'06:30~08:30', units:['06:30','07:30','08:30']},
  {id:'forenoon',  label:'오전', range:'09:30~11:30', units:['09:30','10:30','11:30']},
  {id:'afternoon', label:'오후', range:'12:30~16:30', units:['12:30','13:30','14:30','15:30','16:30']},
  {id:'night',     label:'야간', range:'1~4번초',    units:['N1','N2','N3','N4']},
];
// 열외 단위: 주간은 슬롯명, 야간은 번초('N1'~'N4')
const EX_UNITS = EX_BANDS.reduce((a,b)=> a.concat(b.units), []);
// 밥교대 근무시간(07:00~08:30 · 13:00~15:00 · 17:00~18:30)과 겹치는 주간 슬롯.
// 이 중 하나라도 열외면 밥교대를 설 수 없다 — 오전(09:30~11:30)만 열외면 밥교대 가능.
const MEAL_WORK_SLOTS = ['06:30','07:30','08:30','12:30','13:30','14:30'];
// 17:00 추가 순찰이 걸리는 슬롯(16:30 = 16:30~17:30)
const PATROL_SLOT = '16:30';
const STORE_KEY = 'cctv_roster_v2';

/* ---------- 기본 설정/가중치 ---------- */
const DEFAULT_WEIGHTS = {
  // 신병은 하루 개수(2칸)만 우선 보장하고, '어느 시간대'인지는 시간대 공정성(slotFairKey + slotRate)으로
  // 분산시킨다 → 신병이 이른 칸(아침·09:30)만 도맡지 않도록. 특정 시간대·번초 반복은 강하게 막는다.
  avgHours:0.8, todayHours:1.6, groupRate:1.8, slotRate:7.0,
  nightRate:1.8, bunchoRate:3.0, mealRate:2.2, patrolRate:2.2,
  recruitBias:-0.3
};
const WEIGHT_LABELS = {
  avgHours:'누적평균시간', todayHours:'당일 이미받은시간', groupRate:'그룹 배정률',
  slotRate:'슬롯 배정률(그룹별)', nightRate:'야간 배정률', bunchoRate:'번초 배정률',
  mealRate:'밥교대 배정률', patrolRate:'순찰 배정률', recruitBias:'신병 보정'
};
// navFixed: 운항병 주간 고정 슬롯(설정에서 수정 가능). weekday=월~목, friday=금.
const DEFAULT_NAV_FIXED = {weekday:['09:30','13:30'], friday:['09:30','14:30']};
const NIGHT_HOURS = 2;   // 야간 번초 1개 = 실제 근무 2시간
/* 밥교대 근무시간: 평일 월~목 5h, 금 4.5h, 토·일·휴일 2h */
function mealHours(ds, workHoliday){
  if(dayGroup(ds, workHoliday)==='weekend') return 2;
  return dow(ds)===5 ? 4.5 : 5;
}
/* 2026-12-15(화)부터 배식조는 점심·저녁만 수행 — 2시간, 전날·당일 야간 후보 포함(일반 제약 동일 적용) */
const MESS_2H_SINCE = '2026-12-15';
function messAllowsNight(ds){ return !!(ds && ds >= MESS_2H_SINCE); }
/* 배식조 근무시간: 2026-12-15부터 전 요일 2h, 그 이전은 토요일 2h · 그 외(평일·일·휴일) 3h */
function messHours(ds){ return messAllowsNight(ds) || dow(ds)===6 ? 2 : 3; }
/* 평일('wd') / 주말·휴일('we') 분리 집계 기준 */
function dayType(ds, workHoliday){ return dayGroup(ds, workHoliday)==='weekend' ? 'we' : 'wd'; }
/* 표 하나의 당일·다음날 배식조 목록 (신형 messIds 우선, 구형 xmessId 호환 합산) */
function schedMessIds(s){
  if(!s) return [];
  if(Array.isArray(s.messIds) && s.messIds.length) return s.messIds;
  return s.xmessId ? [s.xmessId] : [];
}
function schedNextMessIds(s){
  if(!s) return [];
  if(Array.isArray(s.nextMessIds) && s.nextMessIds.length) return s.nextMessIds;
  return s.nextXmessId ? [s.nextXmessId] : [];
}
const DEFAULT_SETTINGS = {patrolBonus:0.5, countFrom:'', enable1430OnHoliday:false, navFixed:JSON.parse(JSON.stringify(DEFAULT_NAV_FIXED)), weights:{...DEFAULT_WEIGHTS}};

/* ---------- 상태 ---------- */
let DB = {version:2, lastBackupAt:null, workers:[], schedules:{}, prebook:[], holidays:{}, settings:JSON.parse(JSON.stringify(DEFAULT_SETTINGS))};


function migrate(obj){
  const out = {version:2, lastBackupAt:null, workers:[], schedules:{}, prebook:[], holidays:{}, settings:JSON.parse(JSON.stringify(DEFAULT_SETTINGS))};
  if(!obj || typeof obj!=='object') return out;
  out.prebook = (Array.isArray(obj.prebook)?obj.prebook:[]).map(normPrebook).filter(Boolean);
  if(obj.holidays && typeof obj.holidays==='object' && !Array.isArray(obj.holidays)){
    Object.keys(obj.holidays).forEach(k=>{ if(/^\d{4}-\d{2}-\d{2}$/.test(k)) out.holidays[k]=String(obj.holidays[k]||'휴무'); });
  }
  out.lastBackupAt = obj.lastBackupAt || null;
  out.officers = normOfficers(obj.officers);
  // settings — v2 체계 무효화에 따른 자동 복귀(settings.v2 제거)
  if(obj.settings){
    out.settings = Object.assign({}, DEFAULT_SETTINGS, obj.settings);
    delete out.settings.v2;
    // 카운트 기준일: 이 설정이 생기기 전 데이터는 2026-12-01부터 새로 센다(한 번만 — 이후엔 저장된 값을 따른다)
    out.settings.countFrom = !('countFrom' in obj.settings) ? '2026-12-01'
      : /^\d{4}-\d{2}-\d{2}$/.test(obj.settings.countFrom||'') ? obj.settings.countFrom : '';
    out.settings.weights = Object.assign({}, DEFAULT_WEIGHTS, obj.settings.weights||{});
    // 운항병 고정 슬롯: 유효한 주간 슬롯만 남기고, 없으면 기본값
    const nf = obj.settings.navFixed || {};
    const cleanSlots = (arr, def)=> Array.isArray(arr) ? arr.filter(s=>DAY_SLOTS.includes(s)) : def.slice();
    out.settings.navFixed = {
      weekday: cleanSlots(nf.weekday, DEFAULT_NAV_FIXED.weekday),
      friday:  cleanSlots(nf.friday,  DEFAULT_NAV_FIXED.friday)
    };
  }
  // workers — 구버전 필드 보정
  const ws = obj.workers || obj.people || [];
  out.workers = ws.map((w,i)=>normWorker(w,i));
  // schedules — 구버전이 배열일 수도
  const sc = obj.schedules || {};
  if(Array.isArray(sc)){ sc.forEach(s=>{ if(s&&s.date) out.schedules[s.date]=normSched(s); }); }
  else { Object.keys(sc).forEach(k=>{ out.schedules[k]=normSched(sc[k]); }); }
  return out;
}
/* 당직사관·당직사령 명단 — 관리자가 관리하고, 구성원이 날짜별로 이 명단에서 골라 기록한다(officerLog, 서버) */
const OFFICER_ROLES={sagwan:'당직사관', saryeong:'당직사령'};
function normOfficers(o){
  const out={sagwan:[], saryeong:[]};
  Object.keys(out).forEach(r=>{
    const seen=new Set();
    ((o&&Array.isArray(o[r]))?o[r]:[]).forEach((x,i)=>{
      const name=String(x&&x.name||'').trim().slice(0,30); if(!name) return;
      const id=String(x.id||('o'+r[1]+Date.now().toString(36)+i+Math.random().toString(36).slice(2,6))); if(seen.has(id)) return; seen.add(id);
      out[r].push({id, name});
    });
  });
  return out;
}
function normWorker(w,i){
  const isNav = !!w.isNavigator;
  return {
    id: w.id || ('w'+Date.now().toString(36)+i+Math.random().toString(36).slice(2,6)),
    name: w.name || ('근무자'+(i+1)),
    roleReady: w.roleReady!==undefined ? !!w.roleReady : !!(w.roleType && w.roleType!=='recruit'),
    // 운항병: 당직·상황병 모두 서지 않음(roleType은 내부값 'duty' 고정, 당직·상황병 목록에서 제외).
    //   평일 주간 고정 2칸 + 금·토 야간 주 1회, 주말·휴일은 일반 배정. 밥교대 제외, 배식조 주말·휴일만. 활성 1명만.
    roleType: isNav ? 'duty' : ((w.roleType==='duty'||w.roleType==='situation') ? w.roleType : 'duty'),
    // 말년: 메커니즘상 신병과 동일 취급(roleReady=false)이되 카운트 초기화는 하지 않음.
    isNavigator: isNav,
    isVeteran: !!w.isVeteran,
    // 안식교: 구분과 별개인 표시 — 토요일 07:30~14:30 열외, 토요일 밥교대·배식조 제외
    isSabbath: !!w.isSabbath,
    canMeal: w.canMeal!==undefined ? !!w.canMeal : true,
    canXmess: !!w.canXmess,   // 배식조 가능(토글) — 매일 2명 순번제(평일/토/일·휴일 3구분)
    xmessSince: /^\d{4}-\d{2}-\d{2}$/.test(w.xmessSince||'') ? w.xmessSince : null,   // 토글을 켠 날 — 과거 추가배식조 분모 시작
    baseHours: Number(w.baseHours)||0,
    active: w.active!==undefined ? !!w.active : true,
    countResetAt: w.countResetAt || null,
    enlistDate: /^\d{4}-\d{2}-\d{2}$/.test(w.enlistDate||'') ? w.enlistDate : null,   // 입대일 — 전역일·복무율 표시용(배정과 무관)
    createdAt: w.createdAt || null,
    inactivePeriods: Array.isArray(w.inactivePeriods)? w.inactivePeriods.filter(p=>p&&p.start) : []
  };
}
/* 전역일 = 입대일 + 18개월 - 1일 (예: 2026-01-05 입대 → 2027-07-04 전역). 그 달에 같은 날이 없으면 말일 기준. */
const SERVICE_MONTHS = 18;
function dischargeDate(enlist){
  if(!enlist) return null;
  const y=+enlist.slice(0,4), m=+enlist.slice(5,7)-1+SERVICE_MONTHS, d=+enlist.slice(8,10);
  const last=new Date(y, m+1, 0).getDate();
  const t=new Date(y, m, Math.min(d,last));
  return addDays(t.getFullYear()+'-'+pad(t.getMonth()+1)+'-'+pad(t.getDate()), -1);
}
/* 복무율 — 입대일 00:00(0%) → 전역일 00:00(100%), 밀리초 단위 */
function serviceProgress(enlist, nowMs){
  const dis=dischargeDate(enlist); if(!dis) return null;
  const a=new Date(enlist+'T00:00:00').getTime(), b=new Date(dis+'T00:00:00').getTime();
  const pct=Math.min(100, Math.max(0, (nowMs-a)/(b-a)*100));
  const day0=new Date(nowMs); const today=day0.getFullYear()+'-'+pad(day0.getMonth()+1)+'-'+pad(day0.getDate());
  const dd=(x,y)=> Math.round((new Date(y+'T00:00:00')-new Date(x+'T00:00:00'))/86400000);
  return {enlist, discharge:dis, pct, dayN: dd(enlist,today)+1, left: dd(today,dis), total: dd(enlist,dis)+1};   // 총 복무일은 입대일·전역일 모두 포함
}
const PREBOOK_KINDS=['vacation','exday','exboth','duty','situation','outing','fueltruck','fuelsub'];
const PREBOOK_KR={vacation:'휴가', exday:'주간 열외', exboth:'모두 열외', duty:'당직 예약', situation:'상황병 예약',
                  outing:'평일외출', fueltruck:'유조차 운전병', fuelsub:'유조차 대체'};
/* 그 날짜가 속한 주의 월요일 (월~일 주 단위) */
function weekMonday(ds){ const d=dow(ds); return addDays(ds, d===0 ? -6 : 1-d); }
function normPrebook(p){
  if(!p || !p.wid || !p.start) return null;
  if(p.kind==='sitday' || p.kind==='mess') return null;   // 폐지된 v2 주간 상황병·주 단위 고정배식조 일정 자동 정리
  const kind = PREBOOK_KINDS.includes(p.kind)? p.kind : 'vacation';
  // 유조차 운전병은 주 단위(월~일) — 어느 날짜를 찍든 그 주 전체로 맞춘다
  if(kind==='fueltruck'){
    const mon = weekMonday(p.start);
    return {
      id: p.id || ('pb'+Date.now().toString(36)+Math.random().toString(36).slice(2,7)),
      kind, wid: p.wid, start: mon, end: addDays(mon,6)
    };
  }
  return {
    id: p.id || ('pb'+Date.now().toString(36)+Math.random().toString(36).slice(2,7)),
    kind,
    wid: p.wid,
    start: p.start,
    end: kind==='outing' ? p.start : ((p.end && p.end>=p.start)? p.end : p.start)   // 평일외출은 하루 단위
  };
}
/* 그 주에 등록된 유조차 운전병 항목 (없으면 null) */
function fuelTruckOn(ds){ return (DB.prebook||[]).find(p=> p.kind==='fueltruck' && ds>=p.start && ds<=p.end) || null; }
/* 유조차 운전병의 열외는 '전 주 일요일 야간 ~ 그 주 일요일 주간'.
   다음 날(월요일)부터 유조차인 운전병 — 그날(일요일)은 야간만 열외 */
function fuelTruckNext(ds){ const n=addDays(ds,1); return (DB.prebook||[]).find(p=> p.kind==='fueltruck' && p.start===n) || null; }
/* 끝나는 일요일의 운전병 — 주간만 열외(오후 1칸은 부분근무), 야간은 일반 근무 후보.
   분모에서는 빠지고 그날 야간 근무만 분자에 들어간다. 다음날 밥교대 후보에도 들어간다.
   다음 주도 같은 사람이면 가운데 일요일이라 야간도 빠지므로 null(종전처럼 전체 열외) */
function fuelEndWid(ds){
  const p=fuelTruckOn(ds); if(!p || ds!==p.end) return null;
  const n=fuelTruckNext(ds);
  return n && n.wid===p.wid ? null : p.wid;
}
/* 그 표에서 '끝나는 일요일' 처리를 받은 운전병(주간 열외 dayEx로 저장된 경우만) — 없으면 null */
function fuelEndOf(s){
  const wid=fuelEndWid(s.date);
  return wid && (s.dayEx||[]).includes(wid) && !(s.bothEx||[]).includes(wid) ? wid : null;
}
/* 유조차 운전병(정)이 그날 설 수 있는 자리 — 토·일·휴일: 12:30 이후 주간 1칸, (휴일 아닌) 금: 야간 번초 1개.
   그 외 평일은 완전 열외. 휴일 여부는 workHoliday(그 표의 '직장 휴무일')를 넘기면 그 값,
   안 넘기면 공휴일·지정 휴무일로 판단한다. 휴일인 금요일은 오후 1칸만 선다(야간 대신 — 하루 한 자리).
   이 부분근무는 카운트(분자)에서도 빠진다 — 월~토는 bothEx라 분모에서도 빠진다.
   끝나는 일요일은 dayEx(주간만 열외)라 그날 야간은 일반 근무 후보 — 분모에서는 빠지고 야간만 분자에 잡힌다. */
function fuelAllowedOn(ds, workHoliday){
  const d = dow(ds);
  const hol = workHoliday===undefined || workHoliday===null ? isHolidayDate(ds) : !!workHoliday;
  if(d===6 || d===0 || hol) return {day:FUEL_DAY_SLOTS.slice(), night:false};
  if(d===5) return {day:[], night:true};
  return {day:[], night:false};
}
/* 그 표에서 유조차 운전병(정)에게 허용되는 '한 자리' — 자동 배정이든 직접 고친 칸이든 한 칸까지는 정상.
   운전병은 생성 때 기록(s.fuelId)이 있으면 그 사람, 없으면 그 주 유조차 등록자 중 그날 전체 열외(bothEx)인 사람
   (끝나는 일요일은 주간 열외(dayEx)인 사람).
   반환 {wid, key:'D:hh:mm'|'N:b'|null} — 허용 칸(토·일·휴일 오후 / 금 야간) 중 실제로 선 첫 자리. 운전병이 없으면 null */
function fuelAllowedKey(s){
  const p=fuelTruckOn(s.date);
  const ex = p && ((s.bothEx||[]).includes(p.wid) || (p.wid===fuelEndWid(s.date) && (s.dayEx||[]).includes(p.wid)));
  const wid = s.fuelId || (ex ? p.wid : null);
  if(!wid) return null;
  const al=fuelAllowedOn(s.date, s.workHoliday);
  const d=al.day.find(sl=> s.assign && s.assign[sl]===wid);
  if(d) return {wid, key:'D:'+d};
  const b=al.night ? NIGHT_BUNCHO.find(x=> s.night && s.night[x.id]===wid) : null;
  return {wid, key: b ? 'N:'+b.id : null};
}
/* 해당 날짜에 걸리는 사전등록 목록 */
function prebookOn(ds){ return (DB.prebook||[]).filter(p=> ds>=p.start && ds<=p.end); }

/* ---------- 휴무일 ---------- */
/* 대한민국 공휴일 2025~2027 (대체공휴일 포함, 참고용 내장 데이터) */
const KR_HOLIDAYS = {
  '2025-01-01':'신정','2025-01-27':'임시공휴일','2025-01-28':'설연휴','2025-01-29':'설날','2025-01-30':'설연휴',
  '2025-03-01':'삼일절','2025-03-03':'대체공휴일','2025-05-05':'어린이날·석가탄신일','2025-05-06':'대체공휴일',
  '2025-06-03':'대통령선거','2025-06-06':'현충일','2025-08-15':'광복절',
  '2025-10-03':'개천절','2025-10-05':'추석연휴','2025-10-06':'추석','2025-10-07':'추석연휴','2025-10-08':'대체공휴일','2025-10-09':'한글날',
  '2025-12-25':'성탄절',
  '2026-01-01':'신정','2026-02-16':'설연휴','2026-02-17':'설날','2026-02-18':'설연휴',
  '2026-03-01':'삼일절','2026-03-02':'대체공휴일','2026-05-05':'어린이날','2026-05-24':'석가탄신일','2026-05-25':'대체공휴일',
  '2026-06-03':'지방선거','2026-06-06':'현충일','2026-08-15':'광복절','2026-08-17':'대체공휴일',
  '2026-09-24':'추석연휴','2026-09-25':'추석','2026-09-26':'추석연휴',
  '2026-10-03':'개천절','2026-10-05':'대체공휴일','2026-10-09':'한글날','2026-12-25':'성탄절',
  '2027-01-01':'신정','2027-02-05':'설연휴','2027-02-06':'설날','2027-02-07':'설연휴','2027-02-08':'대체공휴일',
  '2027-03-01':'삼일절','2027-05-05':'어린이날','2027-05-13':'석가탄신일','2027-06-06':'현충일',
  '2027-08-15':'광복절','2027-08-16':'대체공휴일',
  '2027-09-14':'추석연휴','2027-09-15':'추석','2027-09-16':'추석연휴',
  '2027-10-03':'개천절','2027-10-04':'대체공휴일','2027-10-09':'한글날','2027-10-11':'대체공휴일',
  '2027-12-25':'성탄절','2027-12-27':'대체공휴일'
};
/* 휴무일 이름: 직접 지정 > 내장 공휴일 > null */
function holidayName(ds){ return (DB.holidays&&DB.holidays[ds]) || KR_HOLIDAYS[ds] || null; }
function isHolidayDate(ds){ return !!holidayName(ds); }

/* ---------- 시간대 열외(slotEx) 헬퍼 ----------
   slotEx = { 근무자id: ['06:30','N3',...] } — '부분' 열외만 담는다.
   주간 전체는 dayEx, 야간 전체는 nightEx, 종일+분모제외는 bothEx가 계속 맡는다. */
function normSlotEx(raw, eve){   // eve: 저녁 칸(17:30~21:30)도 허용 — 새 시스템(v2) 표에서만
  const out={};
  Object.entries(raw||{}).forEach(([wid,units])=>{
    const list=[...new Set((Array.isArray(units)?units:[]).filter(u=>EX_UNITS.includes(u) || (eve && EVENING.includes(u))))];
    if(list.length) out[wid]=list;
  });
  return out;
}
/* 배정 변수(주간 슬롯 / 야간 번초) → 열외 단위 키 */
function exUnitOf(v){ return v.type==='day' ? v.key : 'N'+v.bunchoId; }
/* wid가 그 단위에서 빠져 있는가 */
function slotExcluded(ctx, wid, unit){
  const u=(ctx && ctx.slotEx || {})[wid];
  return !!u && u.includes(unit);
}
/* 부분 열외가 밥교대 근무시간과 겹치는가 */
function mealBlockedBySlotEx(ctx, wid){
  const u=(ctx && ctx.slotEx || {})[wid];
  return !!u && u.some(x=>MEAL_WORK_SLOTS.includes(x));
}

const idList = a => Array.isArray(a) ? [...new Set(a.filter(Boolean))] : [];
function normSched(s){
  s = s||{};
  const messIds = Array.isArray(s.messIds) ? s.messIds.filter(Boolean) : [];
  const nextMessIds = Array.isArray(s.nextMessIds) ? s.nextMessIds.filter(Boolean) : [];
  const out = {
    date: s.date,
    workHoliday: !!s.workHoliday,
    nextWorkHoliday: !!s.nextWorkHoliday,
    nextMealAuto: !!s.nextMealAuto,
    dutyId:s.dutyId||null, situationId:s.situationId||null,
    nextDutyId:s.nextDutyId||null, nextSituationId:s.nextSituationId||null, nextMealId:s.nextMealId||null,
    // 이틀 뒤 당직/상황병 — 다음날 밥교대·배식조 후보에서 미리 빼기 위한 정보(고정 슬롯은 생기지 않음)
    next2DutyId:s.next2DutyId||null, next2SituationId:s.next2SituationId||null,
    prevDutyId:s.prevDutyId||null, prevSituationId:s.prevSituationId||null,
    mealId:s.mealId||null,
    // 배식조 매일 2명: 오늘(messIds — CCTV 열외·근무시간/분모 산입), 다음날(nextMessIds — 오늘 야간 열외).
    // 구 추가배식조(xmessId/nextXmessId)는 과거 표 호환용으로 보존하며 통계에서 배식조(평일)에 합산된다.
    messIds, nextMessIds, nextMessAuto:!!s.nextMessAuto,
    dailyMess: !!s.dailyMess || (!s.v2 && messIds.length>0),
    xmessId:s.xmessId||null, nextXmessId:s.nextXmessId||null, nextXmessAuto:!!s.nextXmessAuto,
    dayEx:s.dayEx||[], nightEx:s.nightEx||[], bothEx:s.bothEx||[], slotEx:normSlotEx(s.slotEx, !!s.v2),
    assign:{...(s.assign||{})}, night:s.night||{},
    fixed:{...(s.fixed||{})}, patrolExtra:s.patrolExtra||null,
    fuelId:s.fuelId||null,   // 그날 유조차 부분근무를 선 정(正) 운전병 — 검증에서 허용 칸 판정에 사용
    relaxed:s.relaxed||{}, warnings:s.warnings||[], tier:s.tier||1,
    activeIds: Array.isArray(s.activeIds) ? s.activeIds : null,
    // 평일외출(당일 · 다음날)과 일요일 종교 — 칸 열외는 slotEx에 합쳐 저장하고, 이 목록은 화면·검증·설명용
    outing: idList(s.outing), nextOuting: idList(s.nextOuting), religion: idList(s.religion),
    generatedAt:s.generatedAt||null
  };
  // 구버전 수동 수정으로 같은 고정칸이 양쪽에 남은 경우 복구한다.
  // 화면은 assign을 우선 표시했으므로 그 사람을 유지하고 fixed 하나로 합친다.
  if(s.v2){   // 무효화된 과거 v2 표 — 열람용 보존(통계·연계·검증에서는 완전 무시)
    const g = o => { const r={}; Object.entries(o||{}).forEach(([k,v])=>{ if('ABCH'.includes(k)) r[k]=v||null; }); return r; };
    Object.assign(out, {v2:true, gate:g(s.gate), nextGate:g(s.nextGate), daySitId:s.daySitId||null, nextDaySitId:s.nextDaySitId||null,
      messIds, nextMessIds, outing:(s.outing||[]).filter(Boolean)});
  }
  ['13:30','14:30'].forEach(slot=>{
    if(out.assign[slot] && out.fixed[slot]){
      out.fixed[slot]=out.assign[slot];
      delete out.assign[slot];
    }
  });
  return out;
}

/* ---------- 날짜/그룹 유틸 ---------- */
function pad(n){return String(n).padStart(2,'0');}
function todayStr(){const d=new Date();return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());}
/* 생성된 시간표 중 가장 최신(최대) 날짜. 없으면 null.
   열람용 과거(v2) 표도 포함한다 — 근무표 탭은 실제 마지막 표를 열고, 생성 탭은 그 다음날을 제안해야
   보관된 v2 표 위에 새 표를 덮어쓰지 않는다(통계·배정·전날 연계에서는 v2 표를 계속 무시). */
function latestSchedDate(){ const ks=Object.keys(DB.schedules); return ks.length? ks.sort().slice(-1)[0] : null; }
/* 전날/그저께 유효 근무표 (무효화된 v2 표는 연계하지 않고 무시) */
function prevV1Sched(ds){ const s=DB.schedules[addDays(ds,-1)]; return s && !s.v2 ? s : null; }
function prev2V1Sched(ds){ const s=DB.schedules[addDays(ds,-2)]; return s && !s.v2 ? s : null; }
function addDays(ds,n){const d=new Date(ds+'T00:00:00');d.setDate(d.getDate()+n);return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());}
function dow(ds){return new Date(ds+'T00:00:00').getDay();} // 0=일..6=토
const DOW_KR=['일','월','화','수','목','금','토'];

function dayGroup(ds, workHoliday){
  if(workHoliday) return 'weekend';
  const d=dow(ds);
  if(d===6||d===0) return 'weekend';
  if(d===3) return 'wed';
  if(d===5) return 'fri';
  return 'mtth'; // 월화목
}
const DAYGROUP_KR={mtth:'월화목', wed:'수', fri:'금', weekend:'토일/휴무'};
function mealGroup(ds, workHoliday){
  const d=dow(ds);
  return (workHoliday||d===6||d===0) ? 'weekend' : 'weekday';
}
// 야간 그룹: 다음날이 평일/휴일
function nightGroup(ds, nextWorkHoliday){
  const nd=dow(addDays(ds,1));
  if(nextWorkHoliday) return 'holiday';
  return (nd===6||nd===0) ? 'holiday' : 'weekday';
}

/* ---------- 근무자 헬퍼 ---------- */
function W(id){ return DB.workers.find(w=>w.id===id); }
function nameOf(id){ const w=W(id); return w?w.name:(id?'(삭제됨)':'—'); }
function isRecruit(w){ return !w.roleReady; }   // 신병·말년 모두 배정 메커니즘상 신병 취급
function isNavigator(w){ return !!w.isNavigator; }
function isVeteran(w){ return !!w.isVeteran; }
function activeWorkers(){ return DB.workers.filter(w=>w.active); }
/* 활성 운항병 1명(없으면 null) */
/* ---------- 안식교 ----------
   토요일(휴일이어도)은 07:30~14:30 주간 칸 고정 열외(06:30·15:30·16:30·저녁·야간은 그대로).
   이 열외가 밥교대 시간과 겹쳐 토요일 밥교대에서도 빠지고, 토요일 배식조에서도 뺀다. */
const SABBATH_SAT_SLOTS = ['07:30','08:30','09:30','10:30','11:30','12:30','13:30','14:30'];
function sabbathWorkers(){ return DB.workers.filter(w=>w.active && w.isSabbath); }
function sabbathSatSlotEx(ds){
  const out={}; if(dow(ds)!==6) return out;
  sabbathWorkers().forEach(w=>{ out[w.id]=SABBATH_SAT_SLOTS.slice(); });
  return out;
}
/* 그날 토요일 열외라 배식조에 못 넣는가 */
function sabbathOff(w, ds){ return !!(w && w.isSabbath) && dow(ds)===6; }
/* 표 입력(ctx)에 안식교 열외를 합친다 — 사용자가 고른 열외는 그대로 두고 더하기만 */
function applySabbathRules(ds, ctx){
  Object.entries(sabbathSatSlotEx(ds)).forEach(([wid,us])=>{ ctx.slotEx[wid]=[...new Set([...(ctx.slotEx[wid]||[]), ...us])]; });
  return ctx;
}
/* ---------- 평일외출 ----------
   월~목 17:30~21:00, 금 16:00~21:30 (평일만). 생성 탭에서 '다음날 외출'로 고르거나 일정(평일외출)으로 등록한다.
   - 외출 전날 표: 다음날 밥교대·다음날 배식조 후보에서 뺀다.
   - 외출 당일 표: 외출 시간과 겹치는 칸에 넣지 않는다 — 주간 칸(금 15:30·16:30)은 시간대 열외(slotEx)로,
     저녁 고정칸(17:30~20:30)은 역할 칸이라 17:30만 대체 배정(다음날 밥교대가 외출자면 다른 사람이 17:30·순찰),
     18:30·19:30·20:30(다음날 상황병·당직, 전날 상황병)은 검증 경고로 알린다. 17:00 순찰·밥교대·배식조도 제외.
   - 분모는 유지된다(부분 열외와 같음). */
const OUTING_EVE = ['17:30','18:30','19:30','20:30'];
function outingDayOk(ds, workHoliday){ return dayGroup(ds, !!workHoliday)!=='weekend'; }
function outingDaySlots(ds){ return dow(ds)===5 ? ['15:30','16:30'] : []; }
function outingTime(ds){ return dow(ds)===5 ? '16:00~21:30' : '17:30~21:00'; }
function outingSlotsText(ds){ return [...outingDaySlots(ds), ...OUTING_EVE].join('·')+'·17:00 순찰'; }
function prebookOutingIds(ds){ return (DB.prebook||[]).filter(p=> p.kind==='outing' && p.start===ds).map(p=>p.wid); }
/* ---------- 종교 (일반종교) ----------
   일요일 표에서 생성 탭으로 그때그때 고른 인원은 09:30 칸만 열외. 밥교대·배식조 영향 없음. */
const RELIGION_SLOT = '09:30';
function religionDayOk(ds){ return dow(ds)===0; }
function activeNavigator(){ return DB.workers.find(w=>w.active && w.isNavigator) || null; }
/* 운항병 주간 고정 슬롯: 월~목 09:30·13:30 / 금 09:30·14:30 / 주말·휴무 없음(일반 풀 참여) */
function navFixedDaySlots(ds, workHoliday){
  if(dayGroup(ds, workHoliday)==='weekend') return [];   // 토·일·휴무: 고정 없음
  const nf = (DB.settings && DB.settings.navFixed) || DEFAULT_NAV_FIXED;
  return (dow(ds)===5 ? (nf.friday||[]) : (nf.weekday||[])).slice();
}
/* 운항병의 과거 금/토 야간 횟수 (균등 배분 판단용 — 무효 v2 표 제외) */
function navNightBalance(navId){
  let fri=0, sat=0;
  Object.keys(DB.schedules).forEach(ds=>{
    const s=DB.schedules[ds];
    if(!s || s.v2 || !(s.night && Object.values(s.night).includes(navId))) return;
    const d=dow(ds); if(d===5) fri++; else if(d===6) sat++;
  });
  return {fri, sat};
}

function inInactive(w, ds){
  return (w.inactivePeriods||[]).some(p=>{
    const s=p.start, e=p.end||'9999-12-31';
    return ds>=s && ds<=e;
  });
}
// 그 날짜에 '존재/가용'한가 (분모 계산용 기본조건 — 배식조는 근무시간이 산입되므로 분모에 포함)
function presentOn(w, ds, sched){
  if(inInactive(w,ds)) return false;
  if(sched){
    if((sched.bothEx||[]).includes(w.id)) return false;            // 전체열외 → 분모 제외
    if(fuelEndOf(sched)===w.id) return false;                      // 유조차 끝나는 일요일 → 분모 제외(야간만 분자)
    if(sched.v2 && v2Exempt(sched).includes(w.id)) return false;   // 열람용 v2 표 호환
    if(Array.isArray(sched.activeIds)) return sched.activeIds.includes(w.id); // 생성시 활성자 스냅샷이 정답
    // 스냅샷 없는 구버전 표: 그 표가 만들어질 때 근무자가 아직 없었으면 제외(신규 추가자는 분모 0부터)
    if(w.createdAt && sched.generatedAt && sched.generatedAt < w.createdAt) return false;
  }
  return true;
}

/* ---------- 통계/배정률 엔진 ---------- */
/* 성능: buildStats는 모든 근무표를 매번 처음부터 훑어 비싸므로 캐시한다.
   결과는 DB(workers·schedules·patrolBonus)에만 의존하는 순수 계산이고,
   외부에서는 읽기만 하므로 동일 DB 상태에서는 캐시 재사용이 안전하다.
   DB가 바뀌는 시점(save)에서만 무효화 → 배정(배치) 로직은 전혀 손대지 않음. */
let _statsCache = new Map();
/* validateSchedule도 달력 한 달치(매 셀)에서 반복 호출되므로 같은 방식으로 캐시한다.
   전날 표·사전등록·근무자 이름에도 의존하지만, DB 변경 시점(save)에 전체 무효화하므로 안전하다. */
let _validCache = new Map();
/* 카운트 기준일 — 누적 비교(근무시간·배정률)를 이 날짜부터 센다. '' 이면 전체 기록 */
function countFromDate(){ return (DB.settings && DB.settings.countFrom) || ''; }
function invalidateStats(){ _statsCache.clear(); _validCache.clear(); if(typeof _scoreCache!=='undefined') _scoreCache.clear(); }
/* ignoreReset: 카운트 화면 표시용 — 신병→역할 전환(countResetAt) 이전 기록도 포함해 센다.
   type: 'wd'(평일 표만) · 'we'(주말·휴일 표만) · ''/null(전체) — 평일·주말·휴일 분리 집계 */
function buildStats(uptoDate, month, ignoreReset, type){
  const mk = month && typeof month==='object' ? month.from+'~'+month.to : (month||'');
  const key = mk + '\u0001' + ((uptoDate==null) ? '\u0000ALL' : uptoDate) + (ignoreReset?'\u0001R':'') + '\u0001' + (type||'');
  const hit = _statsCache.get(key);
  if(hit) return hit;
  const st = _computeStats(uptoDate, month, !!ignoreReset, type||'');
  // 06:30 순번은 평일/주말 구분 없이 하나로 돈다 — 종류별 통계에도 전체 기록의 순번 값을 덮어쓴다
  if(type){
    const all = buildStats(uptoDate, month, ignoreReset, '');
    Object.keys(st).forEach(id=>{ const a=all[id]; if(!a) return;
      st[id].rotAllNum=a.rotAllNum; st[id].rotAllDen=a.rotAllDen;
      st[id].tieDay=Object.assign({}, st[id].tieDay, {[ROTATION_SLOT]: a.tieDay[ROTATION_SLOT]||''}); });
  }
  _statsCache.set(key, st);
  return st;
}
/* 모든 저장 근무표(열람용 v2 표 제외)를 날짜순으로 훑어 각 근무자의
   분모(겪은 근무표 수)와 분자(배정 횟수)·근무시간을 누적 → 배정률 산출.
   - 야간 번초 2h, 밥교대 월~목 5h / 금 4.5h / 토·일·휴일 2h, 배식조 토 2h / 그 외 3h
   - 배식조 날은 근무일(denom)과 근무시간(hours)에 포함하고, CCTV/야간/밥교대/순찰 분모에서는 제외
   - 과거 추가배식조(xmessId) 기록은 평일 배식조 1회 + 3h + 분모로 합산
   - 기존 누적시간(baseHours)은 평일/주말 분리와 맞지 않아 제외(0 시작) */
function _computeStats(uptoDate, month, ignoreReset, type){
  // month: 'YYYY-MM'(그 달) 또는 {from,to}(기간, 양끝 포함) — 기간이어도 계산 규칙은 같고 표 범위만 달라진다
  const countFrom = !month ? countFromDate() : '';
  const inScope = !month ? ()=>true : typeof month==='object' ? d=> d>=month.from && d<=month.to : d=> d.slice(0,7)===month;
  const dates = Object.keys(DB.schedules).filter(d=> !DB.schedules[d].v2 && (!uptoDate || d<uptoDate) && inScope(d)
    && (!type || dayType(d, DB.schedules[d].workHoliday)===type)).sort();
  const st = {};
  DB.workers.forEach(w=>{
    st[w.id]={
      hours: 0, nonHours: 0,   // nonHours: 그중 CCTV 외(밥교대·배식조·순찰 가중) — 표시용, 배정에는 쓰지 않음
      wkndHours:0, wkndDen:0,
      denom:0, dutyCnt:0, sitCnt:0,
      groupNum:{mtth:0,wed:0,fri:0,weekend:0}, groupDen:{mtth:0,wed:0,fri:0,weekend:0},
      slotNum:{}, slotDen:0, slotLast:{},
      slotGNum:{mtth:{},wed:{},fri:{},weekend:{}},
      nightNum:0, nightDen:0, nightGNum:{weekday:0,holiday:0}, nightGDen:{weekday:0,holiday:0},
      bunchoNum:{1:0,2:0,3:0,4:0},
      // 동점 최종 기준용 '실제로 마지막에 선 날짜' — 카운트 초기화와 무관하게 기록(초기화된 사람이 '한 번도 안 선 사람'처럼 먼저 뽑히지 않게)
      tieDay:{}, tieNight:{1:'',2:'',3:'',4:''}, tiePatrol:'',
      // 06:30 순번용 배정률 — 신병·비신병이 한 줄로 도는 순번이라 카운트 초기화와 무관하게 전체 기록으로 센다
      rotAllNum:0, rotAllDen:0,
      // 배식조 순번용(매일 2명, 평일 / 토 / 일·휴일 3구분) + 과거 추가배식조 호환 합산
      messNum:{weekday:0,sat:0,sun:0}, messDen:{weekday:0,sat:0,sun:0}, messLast:'',
      xmessNum:0, xmessDen:0, lastXmess:'',
      mealNum:0, mealDen:0, mealGNum:{weekday:0,weekend:0}, mealGDen:{weekday:0,weekend:0}, lastMeal:null,
      patrolNum:0, patrolDen:0, patrolGNum:{weekday:0,weekend:0}, patrolGDen:{weekday:0,weekend:0}
    };
    DAY_SLOTS.forEach(s=>st[w.id].slotNum[s]=0);
    DAY_SLOTS.forEach(s=>{ ['mtth','wed','fri','weekend'].forEach(g=>st[w.id].slotGNum[g][s]=0); });
  });
  // 과거 추가배식조 분모 시작일: 부대에서 처음 추가배식조(또는 매일 배식조) 기록이 있는 날
  let xStart='9999-99-99';
  Object.keys(DB.schedules).forEach(d=>{
    const sc=DB.schedules[d];
    if(!sc.v2 && (sc.xmessId || sc.dailyMess) && d<xStart) xStart=d;
  });
  for(const ds of dates){
    const s = DB.schedules[ds];
    const fk = fuelAllowedKey(s), fuelKey = fk && fk.key;   // 유조차 부분근무 칸 — 분자(횟수·시간)에서 뺀다
    const fuelEnd = fuelEndOf(s);                            // 끝나는 일요일 운전병 — 그날은 야간만 분자에 넣는다
    const g = dayGroup(ds, s.workHoliday);
    const ng = nightGroup(ds, s.nextWorkHoliday);
    const mg = mealGroup(ds, s.workHoliday);
    const xg = messGroup(ds, s.workHoliday);
    const isWknd = (g==='weekend');
    const mess = schedMessIds(s);
    // 카운트 초기화(countResetAt): 그 날짜 이전 기록은 분모·분자·누적시간·밥교대 분모/횟수를 모두 0 취급
    // (06:30 순번·배식조 순번·마지막 수행일은 구분과 무관한 순번이라 유지).
    // 카운트 기준일(settings.countFrom, 부대 전체): 근무시간·시간대·야간 배정률·당직/상황병 횟수만 그날부터 센다.
    //   밥교대·순찰 순번은 개인 초기화만 따르고, 06:30·배식조 순번과 마지막 수행일은 계속 전체 기록. 월·기간 보기에는 적용하지 않는다.
    const okReset = {}, okBase = {};   // wid -> 개인 초기화 이후인가 / 거기에 기준일 이후인가
    const afterBase = ds >= countFrom;
    const addH = (id, x)=>{ if(!okBase[id]) return; st[id].hours += x; if(isWknd) st[id].wkndHours += x; };
    const addN = (id, x)=>{ if(okBase[id]) st[id].nonHours += x; };
    DB.workers.forEach(w=>{
      const r=st[w.id];
      const afterReset = ignoreReset || !w.countResetAt || ds>=w.countResetAt;
      okReset[w.id] = afterReset; okBase[w.id] = afterReset && afterBase;
      const present = presentOn(w, ds, s);
      const isMess = mess.includes(w.id);
      // 배식조 분모: 매일 2명 배식조 표(dailyMess)는 전 요일, 과거 표는 평일(또는 실제 주말 기록이 있는 날)에 집계
      if(s.dailyMess || (isWknd && mess.length)){
        if(w.canXmess && !(isNavigator(w) && !isWknd) && (isMess || (present && ds>=(w.xmessSince||'')))){ r.messDen[xg]++; r.xmessDen++; }
      }else if(!isWknd){
        if(w.canXmess && !isNavigator(w) && (isMess || (present && ds>=(w.xmessSince||xStart)))){ r.messDen.weekday++; r.xmessDen++; }
      }
      if(!present && !isMess) return;
      if(isMess){
        // 배식조 날: 근무일(denom)과 근무시간(2h/3h)에 산입하되 주간 CCTV·밥교대·순찰 분모에서는 제외.
        // 2026-12-15부터는 배식조도 당일 야간 후보이므로 야간 분모(nightDen·nightGDen)에는 산입한다.
        if(okBase[w.id]){
          r.denom++; if(isWknd) r.wkndDen++;
          if(messAllowsNight(ds) && present){ r.nightDen++; r.nightGDen[ng]++; }
        }
        return;
      }
      r.rotAllDen++;
      if(okBase[w.id]){
        r.denom++; r.slotDen++;
        if(isWknd) r.wkndDen++;
        r.groupDen[g]++; r.nightDen++; r.nightGDen[ng]++;
      }
      if(afterReset){
        // 순찰 분모: 16:30/17:30 근무자가 아니어야 후보 → 근사적으로 가용일수
        const at1630 = s.assign && s.assign['16:30']===w.id;
        const at1730 = s.fixed && s.fixed['17:30']===w.id;
        if(!at1630 && !at1730){ r.patrolDen++; r.patrolGDen[mg]++; }
        // 밥교대 분모: 신병 전환(countResetAt) 이후만 집계 (신병 시절이 소급되어 전환 직후 몰리는 현상 방지)
        r.mealDen++; r.mealGDen[mg]++;
      }
    });
    // 분자 (초기화 기준일 이후만 집계 — addH도 okReset로 게이트되어 누적시간이 함께 잘림)
    DAY_SLOTS.forEach(slot=>{
      const id = s.assign && s.assign[slot];
      if(id && st[id] && okBase[id] && fuelKey!=='D:'+slot){
        st[id].slotNum[slot]++; st[id].groupNum[g]++;
        st[id].slotGNum[g][slot]++;
        st[id].slotLast[slot]=ds;   // 날짜 오름차순 순회 → 마지막(최근) 배정일이 남음
        addH(id, slotHours(slot)); addN(id, slotHours(slot)-1);
      }
      if(id && st[id]) st[id].tieDay[slot]=ds;
      if(id && st[id] && slot==='06:30') st[id].rotAllNum++;
    });
    NIGHT_BUNCHO.forEach(b=>{
      const id = s.night && s.night[b.id];
      if(id && st[id] && okBase[id] && fuelKey!=='N:'+b.id){
        st[id].nightNum++; st[id].nightGNum[ng]++; st[id].bunchoNum[b.id]++;
        addH(id, NIGHT_HOURS);
      }
      if(id && st[id]) st[id].tieNight[b.id]=ds;
    });
    // 배식조(매일 2명 + 과거 추가배식조 합산): 토 2h, 그 외 3h
    mess.forEach(id=>{
      if(!st[id]) return;
      st[id].messNum[xg]++; st[id].messLast=ds;
      st[id].xmessNum++; st[id].lastXmess=ds;
      addH(id, messHours(ds)); addN(id, messHours(ds));
    });
    // 밥교대: 월~목 5h, 금 4.5h, 토·일·휴일 2h (신병 전환 이후만 횟수·시간 집계, lastMeal은 유지)
    if(s.mealId && st[s.mealId]){
      st[s.mealId].lastMeal=ds;
      if(okReset[s.mealId]){
        st[s.mealId].mealNum++; st[s.mealId].mealGNum[mg]++;
        addH(s.mealId, mealHours(ds, s.workHoliday)); addN(s.mealId, mealHours(ds, s.workHoliday));
      }
    }
    // 순찰(전용 추가자)
    if(s.patrolExtra && st[s.patrolExtra] && okReset[s.patrolExtra]){
      st[s.patrolExtra].patrolNum++; st[s.patrolExtra].patrolGNum[mg]++; addH(s.patrolExtra, DB.settings.patrolBonus); addN(s.patrolExtra, DB.settings.patrolBonus);
    }
    if(s.patrolExtra && st[s.patrolExtra]) st[s.patrolExtra].tiePatrol=ds;
    // 고정 역할 슬롯 시간(부하 반영). 14:30(당일상황)·13:30(금요일 당일상황)도 고정 슬롯이므로 여기서 1회만 집계.
    const fx = s.fixed||{};
    ['18:30','19:30','20:30','21:30','14:30','13:30'].forEach(k=>{ if(fx[k]&&st[fx[k]]&&fx[k]!==fuelEnd) addH(fx[k], 1); });
    if(fx['17:30']&&st[fx['17:30']]&&fx['17:30']!==fuelEnd){ addH(fx['17:30'], 1 + DB.settings.patrolBonus); addN(fx['17:30'], DB.settings.patrolBonus); }
    // 당직/상황병 카운트(표시용, 초기화 기준일 이후만)
    if(s.dutyId&&st[s.dutyId]&&okBase[s.dutyId]) st[s.dutyId].dutyCnt++;
    if(s.situationId&&st[s.situationId]&&okBase[s.situationId]) st[s.situationId].sitCnt++;
  }
  return st;
}
function slotHours(slot){ return slot==='07:30' ? 1+DB.settings.patrolBonus : 1; }
/* 근무표 한 장에서 각자 받은 시간 — _computeStats와 같은 계산(주간칸 1h·07:30/17:30/순찰 가중·야간 2h·고정 역할칸·밥교대·배식조).
   근무표 화면의 '사람별 오늘 근무' 표시용(배정 로직은 쓰지 않음). 유조차 부분근무 칸도 똑같이 뺀다. */
function schedHoursByWorker(s){
  const ex2 = s.v2 ? v2Exempt(s) : [];
  const fk = s.v2 ? null : fuelAllowedKey(s), fuelKey = fk && fk.key, fuelEnd = s.v2 ? null : fuelEndOf(s);
  const h={}, add=(id,x)=>{ if(id && !ex2.includes(id)) h[id]=(h[id]||0)+x; };
  DAY_SLOTS.forEach(slot=>{ if(fuelKey!=='D:'+slot) add(s.assign&&s.assign[slot], slotHours(slot)); });
  NIGHT_BUNCHO.forEach(b=>{ if(fuelKey!=='N:'+b.id) add(s.night&&s.night[b.id], NIGHT_HOURS); });
  add(s.patrolExtra, DB.settings.patrolBonus);
  const fx=s.fixed||{}, addF=(id,x)=>{ if(id!==fuelEnd) add(id,x); };   // 끝나는 일요일 운전병은 야간만 센다
  ['18:30','19:30','20:30','21:30','14:30','13:30'].forEach(k=> addF(fx[k], 1));
  addF(fx['17:30'], 1+DB.settings.patrolBonus);
  if(s.v2){ Object.entries(s.gate||{}).forEach(([k,id])=> add(id, v2GateHours(k, s.date)));
    (s.messIds||[]).forEach(id=> add(id, messHours(s.date))); }
  else{
    if(s.mealId) add(s.mealId, mealHours(s.date, s.workHoliday));
    schedMessIds(s).forEach(id=> add(id, messHours(s.date)));
  }
  return h;
}
/* schedHoursByWorker를 CCTV(c) / 밥교대(m) / 배식조(x) / 순찰 가중(p: 07:30·17:30 근무자, 17:00 추가 순찰)으로 나눈 것 — 표시용 */
function schedHoursSplit(s){
  const tot=schedHoursByWorker(s), pb=DB.settings.patrolBonus, out={};
  const g=id=> out[id]||(out[id]={c:0,m:0,x:0,p:0});
  if(!s.v2){
    if(s.mealId) g(s.mealId).m+=mealHours(s.date, s.workHoliday);
    schedMessIds(s).forEach(id=> g(id).x+=messHours(s.date));
    const a=s.assign||{}, fx=s.fixed||{};
    [a['07:30'], fx['17:30'], s.patrolExtra].forEach(id=>{ if(id) g(id).p+=pb; });
  }
  Object.entries(tot).forEach(([id,h])=>{ const r=g(id); r.c=Math.max(0, h-r.m-r.x-r.p); });
  return out;
}
function rate(num,den){ return den>0 ? num/den : 0; }
function avgHours(r){ return r.denom>0 ? r.hours/r.denom : r.hours; }
// 운항병 배정 평균: 토·일·휴무 근무만으로 계산(분모=주말 근무일수, 분자=주말 근무시간).
// 주중 고정 스케줄의 큰 부하가 주말 배정 우선순위를 왜곡하지 않도록 분리한다.
function weekendAvgHours(r){ return r.wkndDen>0 ? r.wkndHours/r.wkndDen : 0; }
// 주간 슬롯 총량. 고정 역할 시간과 별도로 '일반 주간칸이 한 사람에게 몰리는지'를 보기 위한 보조 페널티.
function daySlotTotal(r){ return Object.values(r.slotNum||{}).reduce((a,b)=>a+(Number(b)||0),0); }

/* ---------- 분모 보정 (같은 기간 환산) ----------
   누적 '횟수'를 그대로 비교하면 분모가 짧은 사람(신병→역할 전환 카운트 초기화·중도 합류·
   장기 휴가 복귀)이 남들의 누적을 따라잡을 때까지 계속 먼저 뽑힌다. 초기화로 없애준 기록만큼을
   도로 갚게 되는 셈이라 전환자는 몇 달간 평균이 높게 유지된다.
   → 각자 분모로 나눈 뒤 공통 기준일수(부대에서 가장 긴 분모)로 환산해서 비교한다.
   분모가 아주 짧으면 표본이 모자라 환산값이 요동치므로 부대 평균 비율(prior)로 당겨준다. */
const FAIR_SHRINK = 10;   // 사전분포 가중(일). 분모가 이만큼 쌓이면 실제 비율이 절반 반영된다.
function shrunkRate(num, den, prior){ return (num + FAIR_SHRINK*prior) / (den + FAIR_SHRINK); }
/* 누적 횟수를 '모두가 같은 기간이었다면 몇 번'으로 환산 */
function scaledCnt(num, den, prior, ref){ return shrunkRate(num, den, prior) * ref; }

// stats 객체를 키로 메모이즈 — buildStats가 새 객체를 내면 자동으로 폐기된다(_statsCache와 같은 수명).
const _fairCache = new WeakMap();
function fairRef(stats, g){
  let m=_fairCache.get(stats); if(!m){ m={}; _fairCache.set(stats,m); }
  return m[g] || (m[g] = _buildFairRef(stats, g));
}
function _buildFairRef(stats, g){
  let refG=0, refS=0, refN=0, gDen=0, sDen=0, nDen=0, totNum=0;
  const gNum={}, sNum={}, bNum={1:0,2:0,3:0,4:0};
  const FS = DAY_SLOTS;
  FS.forEach(sl=>{ gNum[sl]=0; sNum[sl]=0; });
  activeWorkers().forEach(w=>{
    const r=stats[w.id]; if(!r) return;
    const gd=r.groupDen[g]||0, sd=r.slotDen||0, nd=r.nightDen||0;
    gDen+=gd; sDen+=sd; nDen+=nd;
    refG=Math.max(refG,gd); refS=Math.max(refS,sd); refN=Math.max(refN,nd);
    FS.forEach(sl=>{ gNum[sl]+=(r.slotGNum[g]||{})[sl]||0; sNum[sl]+=r.slotNum[sl]||0; });
    [1,2,3,4].forEach(b=>{ bNum[b]+=r.bunchoNum[b]||0; });
    totNum += daySlotTotal(r);
  });
  const gP={}, sP={}, bP={};
  FS.forEach(sl=>{ gP[sl]= gDen>0? gNum[sl]/gDen : 0; sP[sl]= sDen>0? sNum[sl]/sDen : 0; });
  [1,2,3,4].forEach(b=>{ bP[b]= nDen>0? bNum[b]/nDen : 0; });
  return {refG, refS, refN, gP, sP, bP, totP: sDen>0? totNum/sDen : 0};
}

/* ---------- 분포 통계 (공정성 지표) ---------- */
function stdev(arr){ if(!arr.length) return 0; const m=arr.reduce((a,b)=>a+b,0)/arr.length; return Math.sqrt(arr.reduce((a,b)=>a+(b-m)*(b-m),0)/arr.length); }
function cv(arr){ if(!arr.length) return 0; const m=arr.reduce((a,b)=>a+b,0)/arr.length; if(m===0)return 0; const v=arr.reduce((a,b)=>a+(b-m)*(b-m),0)/arr.length; return Math.sqrt(v)/m; }
function gini(arr){ const a=arr.filter(x=>x>=0).slice().sort((x,y)=>x-y); const n=a.length; if(n===0)return 0; const s=a.reduce((x,y)=>x+y,0); if(s===0)return 0; let cum=0; for(let i=0;i<n;i++) cum+=(2*(i+1)-n-1)*a[i]; return cum/(n*s); }

if(typeof window!=='undefined') window._app = {get DB(){return DB;}, buildStats, dayGroup, nightGroup, mealGroup, activeNavigator}; // 디버그용

/* ============================================================
   배정 엔진
   ============================================================ */

/* 후보 공통: 활성 + 그 날짜 가용 + reset 이후(밥교대 제외) */
function baseEligible(ds){
  return activeWorkers().filter(w=> !inInactive(w,ds));
}

/* 주간 슬롯 후보 (열외 적용)
   운항병: 주중(월~금)엔 고정 스케줄만 서므로 일반 주간 풀에서 제외. 토·일·휴무엔 일반 근무자처럼 포함. */
function dayCandidates(ds, ctx){
  const ex = new Set([
    ctx.prevDutyId, ctx.dutyId, ctx.prevSituationId, ctx.situationId,
    ctx.mealId, ...ctx.dayEx, ...ctx.bothEx
  ].filter(Boolean));
  const weekday = dayGroup(ds, ctx.workHoliday)!=='weekend';
  return baseEligible(ds).filter(w=> !ex.has(w.id) && !(weekday && isNavigator(w)));
}
/* 야간 번초 후보 — 운항병은 야간을 사전배정(금/토 1회)으로만 서므로 항상 제외 */
function nightCandidates(ds, ctx){
  const ex = new Set([
    ctx.prevDutyId, ctx.dutyId, ctx.nextDutyId,
    ctx.prevSituationId, ctx.situationId, ctx.nextSituationId,
    ctx.nextMealId,            // 다음날 밥교대 → 내일 야간 투입 가능성 → 오늘 야간 금지(야간 이틀연속 방지)
    ...ctx.nightEx, ...ctx.bothEx
  ].filter(Boolean));
  return baseEligible(ds).filter(w=> !ex.has(w.id) && !isNavigator(w));
}
/* 밥교대 후보: 투입가능 + 전날·당일 당직/상황병·주간열외 제외
   + 전날 야간자 회피(야간 후보 부족 시 밥교대가 야간에 투입될 수 있음 → 이틀연속 방지)
   + 다음날 당직/상황병 회피(밥교대 다음날 바로 역할 근무 → 연속 부담). 각 단계는 후보 고갈 시에만 완화. */
/* 밥교대 텀 — 한 번 섰으면 최소 7일은 쉬게 한다(그 날짜 앞뒤 6일 안에 밥교대가 있으면 후보에서 뺀다).
   이미 생성된 앞뒤 표의 mealId를 본다. 후보가 전혀 없을 때만 완화(mealCandidates의 소프트 제약 1순위). */
const MEAL_GAP_DAYS = 7;
function recentMeals(mds){
  const m = new Map();   // wid -> 가장 가까운 밥교대 날짜 (무효 v2 표 제외)
  for(let i=1;i<MEAL_GAP_DAYS;i++) [addDays(mds,-i), addDays(mds,i)].forEach(d=>{
    const s=DB.schedules[d]; if(s && !s.v2 && s.mealId && !m.has(s.mealId)) m.set(s.mealId, d);
  });
  return m;
}
function mealCandidates(ds, ctx){
  const ex = new Set([
    ctx.prevDutyId, ctx.dutyId, ctx.prevSituationId, ctx.situationId,
    ...ctx.dayEx, ...ctx.bothEx, ...(ctx.outing||[])   // 외출자는 밥교대(17:00~18:30) 불가
  ].filter(Boolean));
  const prevN = ctx._prevNight || new Set();
  // 운항병은 고정 부하가 커 밥교대 후보에서 제외
  const base = baseEligible(ds).filter(w=> w.canMeal && w.roleReady!==false && !isNavigator(w)
                                          && !ex.has(w.id) && !mealBlockedBySlotEx(ctx, w.id));
  const nextRole  = new Set([ctx.nextDutyId, ctx.nextSituationId].filter(Boolean));
  const prev2Role = new Set([ctx.prev2DutyId, ctx.prev2SituationId].filter(Boolean));
  // 소프트 제약을 순서대로 적용 — 어떤 단계가 후보를 0명으로 만들면 그 단계만 건너뛴다(미배정 방지)
  const recent = recentMeals(ds);
  const soft = [
    w=> !recent.has(w.id),       // 앞뒤 6일 안에 밥교대 → 최소 7일 텀 (가장 우선 — 후보가 이들뿐일 때만 완화)
    w=> !prevN.has(w.id),        // 전날 야간자 (야간 폴백 시 이틀 연속 우려)
    w=> !nextRole.has(w.id),     // 다음날 당직/상황병 → 밥교대 다음날 바로 역할 근무
    w=> !prev2Role.has(w.id)     // 이틀 전 당직/상황병 → 19:30·당직·21:30에 이어 4일째 연속 부담
  ];
  let pool = base;
  soft.forEach(f=>{ const nx = pool.filter(f); if(nx.length) pool = nx; });
  return pool;
}

/* 공정성 점수 (낮을수록 우선) */
/* 종합 점수(낮을수록 우선)를 항목별로 나눈 목록 [{k, label, v}] — score()는 이 합이다.
   편집 화면의 '점수 보기'가 같은 항목을 그대로 보여 준다. */
function scoreParts(w, slotKey, opts){
  const W_ = DB.settings.weights, r = opts.stats[w.id];
  const P = [], add = (k, label, v)=> P.push({k, label, v});
  // 운항병은 토·일 배정 우선순위를 주말 전용 평균으로 판단(주중 고정부하 제외)
  add('avg', isNavigator(w) ? '평균 근무시간(주말)' : '평균 근무시간', W_.avgHours * (isNavigator(w) ? weekendAvgHours(r) : avgHours(r)));
  add('today', '오늘 근무시간', W_.todayHours * (opts.todayHours[w.id]||0));
  if(opts.isNight){
    add('nightG', '야간 배정률(평일전야/휴일전야)', W_.groupRate * rate(r.nightGNum[opts.nightGrp], r.nightGDen[opts.nightGrp]));
    add('night', '야간 배정률(전체)', W_.nightRate * rate(r.nightNum, r.nightDen));
    add('buncho', '이 번초 배정률', W_.bunchoRate * rate(r.bunchoNum[opts.bunchoId], r.nightDen));
    // 번초 반복은 비율만 보면 약하게 먹기 때문에 원횟수도 같이 페널티(주간과 같게 분모 보정).
    const fn = fairRef(opts.stats, opts.dayGrp);
    add('bunchoCnt', '이 번초 누적(환산)', 0.45 * scaledCnt(r.bunchoNum[opts.bunchoId]||0, r.nightDen||0, fn.bP[opts.bunchoId]||0, fn.refN));
  }else{
    const g = opts.dayGrp;
    const slotCnt = r.slotNum[slotKey]||0;                       // 전체(그룹 무관) 해당 슬롯 횟수
    const gSlotCnt = (r.slotGNum[g]||{})[slotKey]||0;            // 같은 그룹에서 해당 슬롯 횟수
    add('group', '요일그룹 배정률', W_.groupRate * rate(r.groupNum[g], r.groupDen[g]));
    // 핵심: 오늘과 같은 그룹(월화목/수/금/토일)에서 이 시간대에 들어간 '비율'이 낮은 사람부터.
    // 전체 비율만 보면 '수요일마다 06:30'처럼 그룹 안에서 반복되는 쏠림이 묻히기 때문에,
    // 통계 탭의 그룹별 슬롯 배정률(slotGNum/groupDen)을 그대로 배정 기준으로 쓴다.
    add('slot', '이 시간대 배정률(같은 요일그룹)', W_.slotRate * rate(gSlotCnt, r.groupDen[g]));
    // 원횟수 페널티: 같은 그룹 같은 시간대 반복은 강하게, 그룹 무관 전체 반복은 보조로 민다.
    // (시간대 공정성을 더 강하게: 같은 사람이 같은 시간대를 반복해 받는 쏠림을 키운 계수로 민다)
    // 분모가 다른 사람끼리 비교되므로 '같은 기간이었다면 몇 번'으로 환산해서 쓴다.
    const f = fairRef(opts.stats, g);
    add('slotGCnt', '이 시간대 누적(같은 요일그룹·환산)', 1.3 * scaledCnt(gSlotCnt, r.groupDen[g]||0, f.gP[slotKey]||0, f.refG));
    add('slotCnt', '이 시간대 누적(전체·환산)', 0.4 * scaledCnt(slotCnt, r.slotDen||0, f.sP[slotKey]||0, f.refS));
    // 보조 보정: 고정 역할이 적다는 이유로 일반 주간칸 전체가 한 명에게 몰리는 현상 방지.
    add('dayTotal', '주간칸 총량(환산)', 0.08 * scaledCnt(daySlotTotal(r), r.slotDen||0, f.totP, f.refS));
  }
  if(isRecruit(w)) add('recruit', '신병 보정', W_.recruitBias);            // 음수면 약간 우선
  return P;
}
function score(w, slotKey, opts){
  return scoreParts(w, slotKey, opts).reduce((s, p)=> s + p.v, 0);
}

/* 당일 배정 개수의 '균등 비교 기준값'.
   신병은 기본 하루 2개씩 받도록 1개를 깎아서 비교한다.
   동률 시 신병/비신병 우선순위는 recruitOrder() 참고 — 합치면
   신병 2개씩 → 비신병 1개씩(점수순) → 그래도 넘치면 비신병 2개째(점수순) → 신병 3개째 … 순서가 된다. */
function effTodayCount(wid, cnt){
  const w = W(wid);
  cnt = cnt||0;
  return (w && isRecruit(w)) ? Math.max(0, cnt-1) : cnt;
}

/* 같은 기준개수(동률)에서의 신병/비신병 우선순위.
   주간: 기본 단계(기준개수 0)에는 신병 먼저(하루 2개 보장) / 넘침 단계(1+)에는 비신병 먼저.
   야간: 신병 우선 없음 — 야간·번초 배정률 점수로만 경쟁.
   (신병 우선이 야간에도 적용되면 야간 변수가 먼저 처리되는 솔버 특성상
    신병이 매일 야간·같은 번초만 도맡는 쏠림이 생긴다) */
function recruitOrder(w, effCnt, isNight){
  const rec = w && isRecruit(w);
  if(effCnt>0) return rec?1:0;     // 넘침: 비신병 먼저 (신병 3개째는 최후)
  if(isNight) return 0;            // 야간 기본 단계: 동순위 → 점수로 결정
  return rec?0:1;                  // 주간 기본 단계: 신병 먼저 (2개 채움)
}

/* 시간대(슬롯) 공정성 정렬키 — 같은 그룹에서 이 시간대를 많이 받은 사람일수록 큰 값(후순위).
   당일 개수(cnt) 다음, '신병 우선(rec)'보다 먼저 적용한다.
   이유: rec가 sc보다 앞서면 신병은 동률(cnt)일 때 무조건 먼저 뽑혀 MRV가 먼저 푸는
   이른 칸(아침/09:30)을 도맡는다. 시간대 공정성을 rec 앞에 두면 '그 시간대를 이미 많이 한
   사람'은 신병이라도 후순위가 되어, 신병이 이른 칸만 가져가는 쏠림이 끊긴다.
   개수(cnt)는 1순위로 그대로라 인당 근무개수·평균시간 균등은 영향받지 않는다.
   야간 번초는 0(영향 없음 — 번초 공정성은 bunchoRate가 담당). */
function slotFairKey(wid, v, ctx){
  if(!v || v.type!=='day') return 0;
  const r = ctx.stats[wid]; if(!r) return 0;
  const g = ctx._dayGrp;
  const f = fairRef(ctx.stats, g);
  // 누적 횟수를 그대로 쓰면 분모가 짧은 사람이 남들 누적을 따라잡을 때까지 계속 먼저 뽑힌다
  // → 같은 기간 환산값으로 비교한다(분모가 짧을 땐 부대 평균 쪽으로 당겨짐).
  const gSlotCnt = scaledCnt((r.slotGNum[g]||{})[v.key]||0, r.groupDen[g]||0, f.gP[v.key]||0, f.refG);
  const slotCnt  = scaledCnt(r.slotNum[v.key]||0, r.slotDen||0, f.sP[v.key]||0, f.refS);
  // 정수 버킷: 미세 차이로 신병 우선이 흔들리지 않게 하되, 1회 이상 차이는 분명히 반영
  return Math.round(gSlotCnt*2 + slotCnt*0.5);
}

/* ----- 06:30 순번제(로테이션) -----
   06:30은 점수 경쟁이 아니라 순번으로 돈다: 신병/비신병 구분 없이
   ①06:30 배정률(06:30 횟수 ÷ 근무에 포함된 날)이 낮은 사람 → ②동률이면 마지막 06:30이 가장 오래된(또는 한 적 없는) 사람.
   횟수가 아니라 배정률로 보므로 전입·휴가 복귀·역할 전환으로 분모가 짧은 사람이 남들 횟수를 따라잡으려
   연달아 06:30을 받지 않는다. 배정률은 카운트 초기화와 무관한 전체 기록 기준.
   하드 제약(전날 야간자 아침 금지·인접·열외 등)에 걸린 사람은 건너뛰고 다음 순번이 들어간다
   (배정률이 그대로라 다음 기회에 다시 1순위). */
const ROTATION_SLOT = '06:30';
function isRotationVar(v){ return v && v.type==='day' && v.key===ROTATION_SLOT; }
function rotCompare(a, b){
  return (a.rotRate-b.rotRate) || (a.rotLast<b.rotLast?-1:a.rotLast>b.rotLast?1:0);
}
/* 동점 최종 기준 — 이 칸(주간)·이 번초(야간)를 마지막으로 선 날짜. ''(한 적 없음)이 가장 먼저 */
function lastKey(wid, v, ctx){
  const r = ctx.stats[wid]; if(!r) return '';
  return v.type==='day' ? ((r.tieDay&&r.tieDay[v.key])||'') : ((r.tieNight&&r.tieNight[v.bunchoId])||'');
}
function lastCmp(a, b){ return a.last<b.last ? -1 : a.last>b.last ? 1 : 0; }
function rotKeys(wid, ctx){
  const r = ctx.stats[wid];
  if(!r) return {rotRate:0, rotLast:''};
  return {rotRate: r.rotAllDen>0 ? r.rotAllNum/r.rotAllDen : 0, rotLast: (r.tieDay&&r.tieDay[ROTATION_SLOT])||''};
}

/* ----- 신병 간 공평성 -----
   같은 날 신병이 받는 개수가 갈릴 때(예: 신병 3명이 2·2·1개) 누가 덜 받을지를 정한다:
   ①당일 원개수(effTodayCount로 깎기 전) 적은 신병 먼저 — 신병끼리 번갈아 채워 몰림 방지 →
   ②누적 평균시간이 적은 신병 먼저 — 평균시간 많은 신병이 적은 개수를 받는다.
   평균시간은 0.25h 버킷으로 비교해 미세 차이는 기존 순서(시간대 공정성 등, 안정 정렬)가 유지된다.
   정렬이 끝난 후보 목록에서 '신병이 있던 자리'끼리만 재배열하므로 비신병과의 상대 순서
   (당일 개수·시간대 공정성·신병 우선)는 그대로다. 06:30 순번제 슬롯에는 적용하지 않는다. */
function recruitAvgBucket(wid, ctx){
  const r = ctx.stats[wid];
  return r ? Math.round(avgHours(r)*4) : 0;
}
function rebalanceRecruits(list){
  const pos=[], recs=[];
  list.forEach((e,i)=>{ if(e.isRec){ pos.push(i); recs.push(e); } });
  if(recs.length<2) return list;
  recs.sort((a,b)=> (a.raw-b.raw) || (a.ravg-b.ravg));
  pos.forEach((p,k)=>{ list[p]=recs[k]; });
  return list;
}

/* 인접 판정 */
function slotsOf(varObj){ return varObj.type==='day' ? [varObj.key] : NIGHT_BUNCHO.find(b=>b.id===varObj.bunchoId).slots; }
function adjacent(slotsA, slotsB){
  for(const a of slotsA) for(const b of slotsB){
    const ia=SLOT_ORDER.indexOf(a), ib=SLOT_ORDER.indexOf(b);
    if(Math.abs(ia-ib)===1) return true;
  }
  return false;
}

function addSlotsToMap(map, wid, slots){
  if(!wid || !slots || !slots.length) return map;
  map[wid] = (map[wid] || []).concat(slots);
  return map;
}
function cloneSlotMap(map){
  const out = {};
  Object.entries(map || {}).forEach(([wid, slots])=>{ out[wid] = (slots || []).slice(); });
  return out;
}
function baseOccupiedSlots(ctx){
  return cloneSlotMap(ctx && ctx._fixedSlotsByWorker);
}
function slotsByWorkerFromFixed(fixed){
  const out = {};
  Object.entries(fixed || {}).forEach(([slot, wid])=>addSlotsToMap(out, wid, [slot]));
  return out;
}
function hasAdjacentOccupied(ctx, wid, slots){
  const m = baseOccupiedSlots(ctx);
  return !!(m[wid] && adjacent(m[wid], slots));
}

/* ----- 백트래킹 솔버 -----
   variables: [{type:'day',key} | {type:'night',bunchoId}]
   tier flags: allowPrevNightMorning, allowReuse, allowAdjacent  */
function solve(vars, domains, ctx, tier, prevNight){
  const flags = {
    allowPrevNightMorning: false,                          // 하드 제약: 전날 야간자 아침(06:30/07:30/08:30) 절대 금지
    allowReuse: tier>=2,                                   // 완화1: 인원 부족 시 중복 투입(같은 날 두 칸)
    allowConsecNight: tier>=3,                             // 완화2: 전날 야간자 오늘 야간(이틀연속) — 중복보다 나중에 양보
    allowTripleNight: tier>=4,                             // 완화3: 3일 연속 야간 — 인원이 정말 없어 야간칸이 빌 때만 최후로 허용
    allowAdjacent: false                                   // 하드 제약: 인접(연속) 슬롯 절대 금지 (완화하지 않음)
  };
  const twoConsec = ctx._twoConsec || new Set();           // 어제·그저께 모두 야간 → 오늘 야간 시 3연속
  // 빠른 불가능 판정(비둘기집): 중복 투입이 막힌 단계에서 후보 합집합이 변수 수보다 적으면
  // 어차피 완전해가 없으므로 예산(6만 노드)을 태우지 않고 즉시 실패 처리한다.
  if(!flags.allowReuse){
    const uniq=new Set(); domains.forEach(d=>d.forEach(w=>uniq.add(w)));
    if(uniq.size < vars.length) return {ok:false, assign:{}};
  }
  const assign = {};        // varKey -> workerId
  // 고정 슬롯(특히 17:30 다음날 밥교대)을 인접 판정에 먼저 포함한다.
  // 기존에는 자동배정끼리만 인접을 막아서 16:30+17:30 같은 구멍이 생길 수 있었다.
  const usedSlotsByWorker = baseOccupiedSlots(ctx); // workerId -> [slot,...]
  const order = vars.map((v,i)=>i);
  let nodes = 0; const BUDGET = 60000;

  function varKey(v){ return v.type==='day' ? 'D'+v.key : 'N'+v.bunchoId; }
  function eligible(v, wid){
    if(assign && Object.values(assign).includes(wid) && !flags.allowReuse) return false;
    // 하드 제약(완화 불가): 한 사람은 같은 날 야간 번초 1개까지 — 1번초+3번초 같은 이중 야간 금지
    if(v.type==='night'){
      for(const k in assign){ if(k[0]==='N' && assign[k]===wid) return false; }
    }
    const sl = slotsOf(v);
    // 전날 야간자 → 다음날 아침 슬롯 열외
    if(!flags.allowPrevNightMorning && v.type==='day' && MORNING_AFTER_NIGHT.includes(v.key) && prevNight.has(wid)) return false;
    // 전날 야간자 → 오늘 야간 금지(야간 이틀 연속)
    if(!flags.allowConsecNight && v.type==='night' && prevNight.has(wid)) return false;
    // 이틀 연속 야간자 → 오늘 야간 금지(3일 연속 방지). tier4에서만 최후로 허용
    if(!flags.allowTripleNight && v.type==='night' && twoConsec.has(wid)) return false;
    // 인접 금지 (이미 다른 슬롯에 같은 사람)
    if(!flags.allowAdjacent && usedSlotsByWorker[wid]){
      if(adjacent(usedSlotsByWorker[wid], sl)) return false;
    }
    return true;
  }
  function place(v, wid){
    assign[varKey(v)] = wid;
    usedSlotsByWorker[wid] = (usedSlotsByWorker[wid]||[]).concat(slotsOf(v));
  }
  function unplace(v, wid){
    delete assign[varKey(v)];
    usedSlotsByWorker[wid] = usedSlotsByWorker[wid].filter(x=>!slotsOf(v).includes(x));
    if(usedSlotsByWorker[wid].length===0) delete usedSlotsByWorker[wid];
  }

  const todayHours = {...ctx._todayHours};
  const todayCount = {...(ctx._todayCount||{})};
  function bt(remaining){
    if(remaining.length===0) return true;
    if(++nodes>BUDGET) throw 'budget';
    // MRV: 현재 가용 후보 가장 적은 변수
    // 단 06:30(순번제)은 항상 먼저 확정 — 로테이션 1순위가 다른 슬롯에 선점되지 않게.
    let best=-1, bestList=null, bestSize=1e9;
    for(const idx of remaining){
      if(isRotationVar(vars[idx])){
        best=idx; bestList=domains[idx].filter(wid=>eligible(vars[idx],wid)); bestSize=bestList.length;
        break;
      }
    }
    if(best<0) for(const idx of remaining){
      const v=vars[idx];
      const list = domains[idx].filter(wid=>eligible(v,wid));
      if(list.length<bestSize){ bestSize=list.length; best=idx; bestList=list; }
      if(bestSize===0) break;
    }
    if(bestSize===0) return false; // 막힘 → 백트랙
    const v=vars[best];
    const dg=ctx._dayGrp, ng=ctx._nightGrp;
    // 후보 정렬(사전식): ①당일 기준개수 적은 사람 먼저(고정 포함 — 신병은 1개를 깎아 비교) →
    //   ②시간대 공정성(이 시간대를 적게 받은 사람 먼저) — 신병이 이른 칸만 도맡지 않도록 rec보다 앞 →
    //   ③동률이면 기본 단계는 신병 먼저, 넘침 단계는 비신병 먼저
    //   (신병 2개씩 → 비신병 1개씩 → 비신병 2개째 → 신병 3개째 순) →
    //   ④공정성 점수(평균시간·배정률 등) 오름차순
    const _prevN = ctx._prevNight || new Set();
    bestList = bestList.map(wid=>{
      const w=W(wid);
      const o={stats:ctx.stats, todayHours, isNight:v.type==='night', dayGrp:dg, nightGrp:ng,
               bunchoId:v.type==='night'?v.bunchoId:null};
      const cnt=effTodayCount(wid, todayCount[wid]);
      // 야간: 전날 야간 안 선 사람 우선(연속 야간 최소화). 주간은 0(영향 없음)
      const recentNight = (v.type==='night' && _prevN.has(wid)) ? 1 : 0;
      return {wid, cnt, recentNight, fair:slotFairKey(wid, v, ctx), rec:recruitOrder(w, cnt, v.type==='night'), sc:score(w, v.type==='day'?v.key:null, o),
              isRec: !!(w&&isRecruit(w)), raw: todayCount[wid]||0, ravg: recruitAvgBucket(wid, ctx), last: lastKey(wid, v, ctx), ...rotKeys(wid, ctx)};
    });
    if(isRotationVar(v)){
      // 06:30 순번제: 횟수 적은 순 → 오래된 순. 동률만 기존 공정성 순서로.
      bestList.sort((a,b)=> rotCompare(a,b) || (a.cnt-b.cnt) || (a.fair-b.fair) || (a.rec-b.rec) || (a.sc-b.sc) || lastCmp(a,b));
    }else if(v.type==='night'){
      // 야간: '전날 야간 안 선 사람'을 당일 개수보다 먼저 본다.
      // (개수를 먼저 보면 연속 허용 단계에서 전날 야간자가 개수가 적다는 이유로 먼저 뽑혀
      //  비연속 후보가 남아 있는데도 이틀 연속이 생긴다)
      bestList.sort((a,b)=> (a.recentNight-b.recentNight) || (a.cnt-b.cnt) || (a.fair-b.fair) || (a.rec-b.rec) || (a.sc-b.sc) || lastCmp(a,b));
    }else{
      bestList.sort((a,b)=> (a.cnt-b.cnt) || (a.fair-b.fair) || (a.rec-b.rec) || (a.sc-b.sc) || lastCmp(a,b));
      rebalanceRecruits(bestList);
    }
    bestList = bestList.map(x=>x.wid);

    const rest = remaining.filter(i=>i!==best);
    for(const wid of bestList){
      place(v,wid);
      const add = v.type==='day'? slotHours(v.key) : NIGHT_HOURS;
      todayHours[wid]=(todayHours[wid]||0)+add;
      todayCount[wid]=(todayCount[wid]||0)+1;
      if(bt(rest)) return true;
      todayCount[wid]--;
      todayHours[wid]-=add;
      unplace(v,wid);
    }
    return false;
  }
  try{
    const ok = bt(order);
    return {ok, assign:{...assign}};
  }catch(e){
    return {ok:false, assign:{...assign}, budget:true};
  }
}

/* 부분 채움(그리디): 솔버가 완전해를 못 찾을 때 남은 칸 최대한 채움 */
function greedyFill(vars, domains, ctx, prevNight, partial){
  const assign = {...partial};
  const used = new Set(Object.values(assign));
  const usedSlots = baseOccupiedSlots(ctx);
  Object.entries(assign).forEach(([k,wid])=>{
    const v = vars.find(v=> (v.type==='day'?'D'+v.key:'N'+v.bunchoId)===k);
    if(v) usedSlots[wid]=(usedSlots[wid]||[]).concat(slotsOf(v));
  });
  const todayHours={...ctx._todayHours};
  const todayCount={...(ctx._todayCount||{})};
  Object.values(assign).forEach(id=>{ if(id) todayCount[id]=(todayCount[id]||0)+1; });  // partial 반영
  // 06:30(순번제)부터 채워 로테이션 1순위가 다른 칸에 먼저 쓰이지 않게 한다 (안정 정렬 → 나머지 순서 유지)
  const fillOrder = vars.map((_,i)=>i).sort((a,b)=>(isRotationVar(vars[a])?0:1)-(isRotationVar(vars[b])?0:1));
  fillOrder.forEach(idx=>{
    const v=vars[idx];
    const key=v.type==='day'?'D'+v.key:'N'+v.bunchoId;
    if(assign[key]) return;
    // 하드 제약: 전날 야간자는 아침(06:30/07:30/08:30) 금지 — 위반보다 미배정
    const banMorning = (v.type==='day' && MORNING_AFTER_NIGHT.includes(v.key));
    const isNight = v.type==='night';
    const sl = slotsOf(v);
    const noAdj = wid => !(usedSlots[wid] && adjacent(usedSlots[wid], sl));   // 하드 제약: 인접 슬롯 절대 금지
    // 하드 제약(완화 불가): 같은 날 야간 번초 1개까지 — 이중 야간 금지
    const hasNight = wid => { for(const k in assign){ if(k[0]==='N' && assign[k]===wid) return true; } return false; };
    const twoConsec = ctx._twoConsec || new Set();
    const okHard = wid => !(banMorning && prevNight.has(wid)) && noAdj(wid) && !(isNight && hasNight(wid));
    const okMid  = wid => okHard(wid) && !(isNight && twoConsec.has(wid));    // 3일 연속 야간 금지(2연속까지 허용)
    const okSoft = wid => okMid(wid)  && !(isNight && prevNight.has(wid));    // 야간 연속 회피(소프트)
    // 1차: 미사용+연속회피, 2차: 중복허용+연속회피, 3차: 2연속허용(3연속 금지), 4차(최후): 3연속까지 허용
    let pool = domains[idx].filter(wid=>!used.has(wid) && okSoft(wid));
    if(pool.length===0) pool = domains[idx].filter(okSoft);
    if(pool.length===0) pool = domains[idx].filter(wid=>!used.has(wid) && okMid(wid));
    if(pool.length===0) pool = domains[idx].filter(okMid);
    if(pool.length===0) pool = domains[idx].filter(wid=>!used.has(wid) && okHard(wid));
    if(pool.length===0) pool = domains[idx].filter(okHard);
    if(pool.length===0) return;              // 채울 사람 없음 → 미배정 (인접/아침 금지는 끝까지 유지)
    const o={stats:ctx.stats, todayHours, isNight:v.type==='night', dayGrp:ctx._dayGrp,
             nightGrp:ctx._nightGrp, bunchoId:v.type==='night'?v.bunchoId:null};
    // 사전식: 당일 기준개수(신병은 1개 깎음 → 기본 2개씩) → 시간대 공정성(적게 받은 사람 먼저) → 기본 단계 신병 먼저·넘침 단계 비신병 먼저 → 점수
    // 06:30은 순번제(누적 횟수 → 오래된 순), 그 외 주간칸은 신병끼리 재배열(rebalanceRecruits) 적용
    pool = pool.map(wid=>{
      const w=W(wid);
      const cnt=effTodayCount(wid, todayCount[wid]);
      const recentNight = (isNight && prevNight.has(wid)) ? 1 : 0;   // 전날 야간자는 야간 후순위(연속 최소화)
      return {wid, cnt, recentNight, fair:slotFairKey(wid, v, ctx), rec:recruitOrder(w, cnt, v.type==='night'), sc:score(w, v.type==='day'?v.key:null, o),
              isRec: !!(w&&isRecruit(w)), raw: todayCount[wid]||0, ravg: recruitAvgBucket(wid, ctx), last: lastKey(wid, v, ctx), ...rotKeys(wid, ctx)};
    });
    if(isRotationVar(v)){
      pool.sort((a,b)=> rotCompare(a,b) || (a.cnt-b.cnt) || (a.fair-b.fair) || (a.rec-b.rec) || (a.sc-b.sc) || lastCmp(a,b));
    }else if(isNight){
      pool.sort((a,b)=> (a.recentNight-b.recentNight) || (a.cnt-b.cnt) || (a.fair-b.fair) || (a.rec-b.rec) || (a.sc-b.sc) || lastCmp(a,b));
    }else{
      pool.sort((a,b)=> (a.cnt-b.cnt) || (a.fair-b.fair) || (a.rec-b.rec) || (a.sc-b.sc) || lastCmp(a,b));
      rebalanceRecruits(pool);
    }
    const wid=pool[0].wid;
    assign[key]=wid; used.add(wid);
    todayCount[wid]=(todayCount[wid]||0)+1;
    usedSlots[wid]=(usedSlots[wid]||[]).concat(sl);   // 인접 판정 위해 점유 슬롯 누적
  });
  return assign;
}

/* 불필요한 야간 연속 되돌리기.
   완화 사다리는 tier 단위로 한꺼번에 켜지기 때문에(tier3=야간 연속 허용), 정작 그 칸은
   비연속 후보로 채울 수 있는데도 전날 야간자가 들어가는 경우가 생긴다.
   해를 찾은 뒤 야간 칸을 훑어, 전날 야간을 서지 않은 투입 가능자가 남아 있으면 교체한다.
   (하드 제약인 인접 금지·이중 야간 금지는 그대로 지킨다) */
function dropNeedlessConsecNights(vars, domains, ctx, assign, prevNight){
  if(!prevNight || !prevNight.size) return assign;
  const keyOf = v => v.type==='day' ? 'D'+v.key : 'N'+v.bunchoId;
  const todayCount = {...(ctx._todayCount||{})};
  Object.values(assign).forEach(id=>{ if(id) todayCount[id]=(todayCount[id]||0)+1; });
  function occupiedExcept(exceptKey){
    const m = baseOccupiedSlots(ctx);
    Object.entries(assign).forEach(([k,wid])=>{
      if(k===exceptKey || !wid) return;
      const vv = vars.find(v=> keyOf(v)===k);
      if(vv) addSlotsToMap(m, wid, slotsOf(vv));
    });
    return m;
  }
  vars.forEach((v,i)=>{
    if(v.type!=='night') return;
    const key = keyOf(v), cur = assign[key];
    if(!cur || !prevNight.has(cur)) return;               // 연속이 아닌 칸은 건드리지 않음
    const occ = occupiedExcept(key), sl = slotsOf(v);
    const hasOtherNight = wid => Object.entries(assign).some(([k,w])=> k!==key && k[0]==='N' && w===wid);
    const cands = (domains[i]||[]).filter(wid=>
      wid!==cur && !prevNight.has(wid) &&
      !hasOtherNight(wid) &&                              // 이중 야간 금지
      !(occ[wid] && adjacent(occ[wid], sl))               // 인접 금지(고정 슬롯 포함)
    );
    if(!cands.length) return;                             // 대체 불가 → 연속 유지(불가피)
    const o = {stats:ctx.stats, todayHours:ctx._todayHours, isNight:true,
               dayGrp:ctx._dayGrp, nightGrp:ctx._nightGrp, bunchoId:v.bunchoId};
    // 오늘 덜 받은 사람 우선(미투입자가 맨 앞) → 공정성 점수
    cands.sort((a,b)=> ((todayCount[a]||0)-(todayCount[b]||0)) || (score(W(a),null,o)-score(W(b),null,o))
                    || lastCmp({last:lastKey(a,v,ctx)}, {last:lastKey(b,v,ctx)}));
    const pick = cands[0];
    assign[key]=pick;
    todayCount[pick]=(todayCount[pick]||0)+1;
    todayCount[cur]=(todayCount[cur]||0)-1;
  });
  return assign;
}

/* 국소 개선: 제약 위반 없는 후보로만 교체(1-opt)하거나 두 칸의 배정자를 맞바꿔(2-opt)
   점수합 감소 (해를 악화시키지 않음, 균등도 유지) */
function localImprove(vars, domains, ctx, assign, prevNight){
  let improved=true, guard=0;
  const keyOf=v=> v.type==='day'?'D'+v.key:'N'+v.bunchoId;
  function used(exceptKey){ const s=new Set(); Object.entries(assign).forEach(([k,v])=>{ if(k!==exceptKey) s.add(v); }); return s; }
  function occupiedSlotsExcept(...exceptKeys){
    const m = baseOccupiedSlots(ctx);
    Object.entries(assign).forEach(([k,wid])=>{
      if(exceptKeys.includes(k) || !wid) return;
      const vv = vars.find(v=> keyOf(v)===k);
      if(vv) addSlotsToMap(m, wid, slotsOf(vv));
    });
    return m;
  }
  function scoreOpts(v){
    return {stats:ctx.stats, todayHours:ctx._todayHours, isNight:v.type==='night', dayGrp:ctx._dayGrp,
            nightGrp:ctx._nightGrp, bunchoId:v.type==='night'?v.bunchoId:null};
  }
  /* wid를 v에 둘 때 하드 제약 검사 — ig(무시할 키)들을 비운 상태 기준 (2-opt 스왑 검증용) */
  function hardOk(v, wid, ...ig){
    const occ = occupiedSlotsExcept(...ig);
    if(occ[wid] && adjacent(occ[wid], slotsOf(v))) return false;                       // 인접 금지(고정 포함)
    if(v.type==='day' && MORNING_AFTER_NIGHT.includes(v.key) && prevNight.has(wid)) return false; // 전날 야간자 아침 금지
    if(v.type==='night'){
      if(prevNight.has(wid)) return false;                                             // 야간 이틀연속 도입 금지
      for(const k in assign){ if(!ig.includes(k) && k[0]==='N' && assign[k]===wid) return false; } // 이중 야간 금지
    }
    return true;
  }
  /* 2-opt: 서로 다른 두 칸의 배정자를 맞바꿈 — 개인별 배정 개수가 안 변해 균등이 깨지지 않고,
     1-opt(한 칸 교체)로는 못 빠져나오는 국소최적을 탈출한다 */
  function twoOptPass(){
    let changed=false;
    for(let i=0;i<vars.length;i++){
      const vi=vars[i], ki=keyOf(vi), a=assign[ki]; if(!a || isRotationVar(vi)) continue; // 06:30 순번제 보호
      const oi=scoreOpts(vi);
      for(let j=i+1;j<vars.length;j++){
        const vj=vars[j], kj=keyOf(vj), b=assign[kj];
        if(!b || a===b || isRotationVar(vj)) continue;
        if(!domains[i].includes(b) || !domains[j].includes(a)) continue;
        if(!hardOk(vi,b,ki,kj) || !hardOk(vj,a,ki,kj)) continue;
        const oj=scoreOpts(vj);
        const cur = score(W(a), vi.type==='day'?vi.key:null, oi) + score(W(b), vj.type==='day'?vj.key:null, oj);
        const alt = score(W(b), vi.type==='day'?vi.key:null, oi) + score(W(a), vj.type==='day'?vj.key:null, oj);
        if(alt < cur - 0.25){ assign[ki]=b; assign[kj]=a; changed=true; break; }
      }
    }
    return changed;
  }
  // 당일 개수(고정 포함 + 현재 배정) — 스왑이 균등을 깨지 않도록 감시
  const todayCount={...(ctx._todayCount||{})};
  Object.values(assign).forEach(id=>{ if(id) todayCount[id]=(todayCount[id]||0)+1; });
  while(improved && guard++<40){
    improved=false;
    for(let i=0;i<vars.length;i++){
      const v=vars[i], key=v.type==='day'?'D'+v.key:'N'+v.bunchoId;
      const cur=assign[key]; if(!cur) continue;
      if(isRotationVar(v)) continue;   // 06:30은 순번제 — 점수 교체로 로테이션을 깨지 않는다
      const o={stats:ctx.stats, todayHours:ctx._todayHours, isNight:v.type==='night', dayGrp:ctx._dayGrp,
               nightGrp:ctx._nightGrp, bunchoId:v.type==='night'?v.bunchoId:null};
      const curSc=score(W(cur), v.type==='day'?v.key:null, o);
      const uset=used(key);
      const occ=occupiedSlotsExcept(key);
      const sl=slotsOf(v);
      for(const wid of domains[i]){
        if(uset.has(wid)) continue;
        if(occ[wid] && adjacent(occ[wid], sl)) continue; // 하드 제약: 고정 슬롯 포함 인접 금지
        if(v.type==='day' && MORNING_AFTER_NIGHT.includes(v.key) && prevNight.has(wid)) continue; // 하드 제약
        if(v.type==='night' && prevNight.has(wid)) continue; // 야간 이틀연속 도입 금지
        // 균등 유지: 새 배정자의 당일 기준개수(신병은 1개 깎음)가 기존 배정자 이상이 되면(피크 상승) 스왑 금지
        if(effTodayCount(wid, (todayCount[wid]||0) + 1) > effTodayCount(cur, todayCount[cur])) continue;
        // 신병 간 균형 유지: 평균시간이 많거나 같은 신병 쪽으로 개수가 더 늘어나는 교체 금지
        if(isRecruit(W(wid)) && isRecruit(W(cur)) &&
           (todayCount[wid]||0)+1 > (todayCount[cur]||0)-1 &&
           recruitAvgBucket(wid, ctx) >= recruitAvgBucket(cur, ctx)) continue;
        const sc=score(W(wid), v.type==='day'?v.key:null, o);
        if(sc < curSc - 0.25){
          assign[key]=wid; improved=true;
          todayCount[wid]=(todayCount[wid]||0)+1; todayCount[cur]=(todayCount[cur]||0)-1;
          break;
        }
      }
    }
    // 1-opt가 더 못 줄이면 2-opt(맞교환) 시도 — 성공하면 다음 라운드에서 1-opt 재시도
    if(!improved) improved = twoOptPass();
  }
  return assign;
}

/* ----- 밥교대 자동배정 (배정률 순) -----
   사전식 균등: ① 오늘 그룹(평일/주말·휴일) 배정률이 낮은 사람 →
               ② 전체 밥교대 배정률이 낮은 사람 →
               ③ 마지막 밥교대가 가장 오래된(또는 한 적 없는) 사람 →
               ④ 평균 근무시간이 낮은 사람.
   (단순 누적 횟수 대신 배정률을 쓰므로 중도 전입·신병 전환 직후 밥교대가 몰리지 않는다) */
function assignMeal(ds, ctx){
  if(ctx.mealId) return ctx.mealId; // 수동 지정/이전됨
  const cands = mealCandidates(ds, ctx);
  if(cands.length===0) return null;
  const mg = mealGroup(ds, ctx.workHoliday);
  const scored = cands.map(w=>{
    const r=ctx.stats[w.id];
    const gr = rate(r.mealGNum[mg], r.mealGDen[mg]);
    const tr = rate(r.mealNum, r.mealDen);
    let sc = DB.settings.weights.mealRate * gr + DB.settings.weights.avgHours * avgHours(r) * 0.5;
    if(isRecruit(w)) sc += DB.settings.weights.recruitBias;
    return {id:w.id, gr, tr, last: r.lastMeal||'', sc};
  }).sort((a,b)=> (a.gr-b.gr) || (a.tr-b.tr) ||
                  (a.last<b.last?-1:a.last>b.last?1:0) || (a.sc-b.sc));
  return scored[0].id;
}

/* ----- 배식조 (매일 2명, 평일 / 토 / 일·휴일 3구분 배정률 순번제) -----
   D-1 표에서 '다음날 배식조 2명'으로 뽑아 D-1 야간에서 빼고, D 표에서는 당일 CCTV·순찰·밥교대 열외.
   근무시간(토 2h, 그 외 3h)은 평균 근무시간과 분모(denom)에 산입(CCTV·야간·밥교대·순찰 분모는 제외).
   후보 제외: 당일/전날/다음날 당직·상황병(D일 저녁 고정칸 포함), 당일 밥교대, 휴가·열외·유조차,
              전날 야간자, 운항병(평일만 제외, 주말·휴일 가능), 안식교(토요일 제외).
   소프트 제약: 이틀 연속 금지 (다른 후보 없을 때만 완화). */
function isXmessDay(ds, workHoliday){ return !workHoliday && dayGroup(ds,false)!=='weekend' && !isHolidayDate(ds); }
/* 표 하나의 열외 세트에 당일·다음날 배식조(신형 messIds + 구형 xmessId)를 합친 것 — 후보·검증 계산용(저장은 하지 않음) */
function xmessEx(s){
  const day=[...(s.dayEx||[])], both=[...(s.bothEx||[])], night=[...(s.nightEx||[])];
  const allowToday = messAllowsNight(s.date), allowNext = messAllowsNight(addDays(s.date, 1));
  schedMessIds(s).forEach(id=>{
    if(!id) return;
    if(allowToday){ if(!day.includes(id)) day.push(id); }
    else if(!both.includes(id)) both.push(id);
  });
  if(!allowNext) schedNextMessIds(s).forEach(id=>{ if(id && !night.includes(id)) night.push(id); });
  return {dayEx:day, nightEx:night, bothEx:both};
}
/* 매일 2명 배식조 순위 산출
   t = {ds, wh, out:Set, prevNight:Set|null, prevMess:Set, today:{date,workHoliday,messIds}|null} */
function messRank(t, taken, allStats){
  const xg = messGroup(t.ds, t.wh), wk = dayGroup(t.ds, t.wh)!=='weekend';
  const tm = t.today ? (t.today.messIds||[]) : [];
  const txg = t.today ? messGroup(t.today.date, t.today.workHoliday) : null;
  const twk = t.today ? dayGroup(t.today.date, t.today.workHoliday)!=='weekend' : false;
  let pool = activeWorkers().filter(w=> w.canXmess && !inInactive(w, t.ds)
    && !(isNavigator(w) && wk)
    && !sabbathOff(w, t.ds)
    && !t.out.has(w.id) && !taken.has(w.id)
    && !(!messAllowsNight(t.ds) && t.prevNight && t.prevNight.has(w.id)));
  const nx = pool.filter(w=> !t.prevMess.has(w.id));
  if(nx.length) pool = nx;
  return pool.map(w=>{
    const q = allStats[w.id] || {messNum:{weekday:0,sat:0,sun:0}, messDen:{weekday:0,sat:0,sun:0}, messLast:''};
    const mine = tm.includes(w.id);
    const addDen = txg && !(isNavigator(w) && twk);
    const n = k => (q.messNum[k]||0) + (mine && txg===k ? 1 : 0);
    const d = k => (q.messDen[k]||0) + (addDen && txg===k ? 1 : 0);
    const tn = n('weekday')+n('sat')+n('sun'), td = d('weekday')+d('sat')+d('sun');
    return {
      id: w.id,
      rate: d(xg)>0 ? n(xg)/d(xg) : 0,
      rate2: td>0 ? tn/td : 0,
      last: mine ? t.today.date : (q.messLast||''),
      ord: DB.workers.findIndex(x=>x.id===w.id),
      num: n(xg), den: d(xg)
    };
  }).sort((a,b)=> (a.rate-b.rate) || (a.rate2-b.rate2) || (a.last<b.last?-1:a.last>b.last?1:0) || (a.ord-b.ord));
}
/* 다음날 사전등록 중 배식조·밥교대 불가 인원(휴가·열외·유조차. 단 유조차는 역할일 때 제외) */
function nextPrebookOff(nds, roleSet){
  return prebookOn(nds).filter(p=>{
    if(p.kind==='duty' || p.kind==='situation') return false;
    if((p.kind==='fueltruck' || p.kind==='fuelsub') && roleSet.has(p.wid)) return false;
    return true;
  }).map(p=>p.wid);
}
/* 레거시 호환 래퍼 */
function xmessCandidates(nds, ctx){
  const roles = new Set([ctx.nextDutyId, ctx.nextSituationId, ctx.dutyId, ctx.situationId, ctx.next2DutyId, ctx.next2SituationId, ctx.nextMealId].filter(Boolean));
  const pbEx = new Set(nextPrebookOff(nds, roles));
  const wk = dayGroup(nds, !!ctx.nextWorkHoliday)!=='weekend';
  return activeWorkers().filter(w=> w.canXmess && !inInactive(w, nds) && !(isNavigator(w) && wk) && !sabbathOff(w, nds) && !roles.has(w.id) && !pbEx.has(w.id));
}
function xmessRank(nds, ctx, stats){
  const roles = new Set([ctx.nextDutyId, ctx.nextSituationId, ctx.dutyId, ctx.situationId, ctx.next2DutyId, ctx.next2SituationId, ctx.nextMealId].filter(Boolean));
  const curMess = Array.isArray(ctx.messIds) ? ctx.messIds : (ctx.xmessId ? [ctx.xmessId] : []);
  const t = {ds:nds, wh:!!ctx.nextWorkHoliday, out:new Set([...roles, ...nextPrebookOff(nds, roles)]), prevNight:null,
             prevMess:new Set(curMess), today: ctx.date ? {date:ctx.date, workHoliday:!!ctx.workHoliday, messIds:curMess} : null};
  return messRank(t, new Set(), stats);
}

/* ----- 다음날 밥교대 자동배정 (다음날 기준으로 assignMeal 재사용) ----- */
function autoNextMeal(ds, ctx){
  const nextDs = addDays(ds,1);
  const prev = prevV1Sched(ds);
  const nextRoles = new Set([ctx.nextDutyId, ctx.nextSituationId, ctx.dutyId, ctx.situationId, ctx.next2DutyId, ctx.next2SituationId].filter(Boolean));
  const pbNextOff = nextPrebookOff(nextDs, nextRoles);
  const fixedNextMess = Array.isArray(ctx._manualNextMess) ? ctx._manualNextMess : [];
  const nctx = {
    date: nextDs,
    workHoliday: !!ctx.nextWorkHoliday,
    dutyId: ctx.nextDutyId||null, situationId: ctx.nextSituationId||null,   // 다음날 당직/상황병
    prevDutyId: ctx.dutyId||null, prevSituationId: ctx.situationId||null,    // 다음날의 '전날' = 오늘
    // 다음날 기준의 '다음날' = 이틀 뒤 → 이틀 뒤 당직/상황병은 내일 밥교대 후보에서 제외
    nextDutyId: ctx.next2DutyId||null, nextSituationId: ctx.next2SituationId||null,
    // 다음날 기준의 '이틀 전' = 어제 → 어제 당직/상황병도 내일 밥교대 후보에서 제외
    prev2DutyId: prev ? (prev.dutyId||null) : null,
    prev2SituationId: prev ? (prev.situationId||null) : null,
    // 오늘 밥교대자(연속 방지) + 오늘 배식조(당일 17:30 저녁 배식 충돌 방지) + 내일 사전등록 휴가/열외/유조차 + 수동 지정 다음날 배식조 제외
    dayEx: [ctx.mealId, ...(ctx.messIds||[]), ...fixedNextMess, ...pbNextOff].filter(Boolean),
    bothEx: [...(ctx._userBothEx||[])].filter(id=> prebookOn(nextDs).some(p=>p.wid===id && p.kind!=='duty' && p.kind!=='situation')),
    slotEx: sabbathSatSlotEx(nextDs),   // 다음날이 토요일이면 안식교 인원은 밥교대 시간과 겹쳐 후보에서 빠진다
    outing: ctx.nextOuting||[],         // 다음날 외출자는 다음날 밥교대 불가
    mealId: null,
    stats: ctx._allStats || buildStats(nextDs)
  };
  return assignMeal(nextDs, nctx);
}
/* 다음날 밥교대 값 해석: ''·미지정=자동, '__none__'=없음, 그 외=지정 인원 */
function resolveNextMeal(ds, ctx){
  const v = ctx.nextMealId;
  if(v === '__none__') return {id:null, auto:false};
  if(v) return {id:v, auto:false};
  return {id: autoNextMeal(ds, ctx), auto:true};
}
/* ----- 순찰(17:30 추가, 0.5h) 자동배정 -----
   16:30 근무자·17:30 근무자 제외 + 주간 근무 가능 풀(당직/상황·전날·밥교대·배식조·열외 제외)에서
   평일/주말·휴일 그룹별 순찰 배정률이 가장 낮은 한 명 선정 */
function patrolCandidates(ds, ctx, assign, fixed){
  const ex = new Set([assign['16:30'], fixed['17:30'], ...ctx.bothEx, ...(ctx.outing||[])].filter(Boolean));
  // 17:00 순찰은 16:30 슬롯(16:30~17:30) 안에 들어간다 — 그 칸이 열외면 제외
  return dayCandidates(ds, ctx).filter(w=> !ex.has(w.id) && !slotExcluded(ctx, w.id, PATROL_SLOT));
}
function assignPatrol(ds, ctx, assign, fixed){
  const cands = patrolCandidates(ds, ctx, assign, fixed);
  if(cands.length===0) return null;
  const pg = mealGroup(ds, ctx.workHoliday);  // 평일 / 주말·휴일
  const scored = cands.map(w=>{
    const r=ctx.stats[w.id];
    let sc = DB.settings.weights.patrolRate * rate(r.patrolGNum[pg], r.patrolGDen[pg]);
    sc += DB.settings.weights.avgHours * avgHours(r) * 0.4;
    if(isRecruit(w)) sc += DB.settings.weights.recruitBias;
    return {id:w.id, sc, last:r.tiePatrol||''};
  }).sort((a,b)=> (a.sc-b.sc) || lastCmp(a,b));
  return scored[0].id;
}

/* 17:30(+17:00 순찰) 대체 — 다음날 밥교대가 오늘 외출일 때. 주간 후보 중 외출자·고정칸 근무자(18:30 인접 등)·
   16:30 시간대 열외자를 빼고, 순찰 배정률과 평균 근무시간이 낮은 사람(assignPatrol과 같은 기준). */
function pick1730Sub(ds, ctx, fixed){
  const busy = new Set([...Object.values(fixed), ...(ctx.outing||[]), ...(ctx.nextOuting||[]), ...(ctx.nextMessIds||[])].filter(Boolean));
  const cands = dayCandidates(ds, ctx).filter(w=> !busy.has(w.id) && !slotExcluded(ctx, w.id, PATROL_SLOT));
  if(!cands.length) return null;
  const pg = mealGroup(ds, ctx.workHoliday);
  return cands.map(w=>{
    const r=ctx.stats[w.id];
    let sc = DB.settings.weights.patrolRate * rate(r.patrolGNum[pg], r.patrolGDen[pg]) + DB.settings.weights.avgHours * avgHours(r) * 0.4;
    if(isRecruit(w)) sc += DB.settings.weights.recruitBias;
    return {id:w.id, sc, last:r.tiePatrol||''};
  }).sort((a,b)=> (a.sc-b.sc) || lastCmp(a,b))[0].id;
}

/* ============================================================
   일일 생성 오케스트레이션
   ============================================================ */
function generateDay(input){
  const ds = input.date, nds = addDays(ds,1);
  const prev = prevV1Sched(ds);
  const prev2 = prev2V1Sched(ds);
  const ctx = {
    date:ds, workHoliday:!!input.workHoliday,
    dutyId: input.dutyId|| (prev?prev.nextDutyId:null) || null,
    situationId: input.situationId|| (prev?prev.nextSituationId:null) || null,
    nextDutyId: input.nextDutyId||null,
    nextSituationId: input.nextSituationId||null,
    // 이틀 뒤 당직/상황병(고정 슬롯 없음) — 다음날 밥교대·배식조 후보 제외용
    next2DutyId: input.next2DutyId||null,
    next2SituationId: input.next2SituationId||null,
    nextMealId: input.nextMealId,   // raw: ''/미지정=자동, '__none__'=없음, id=지정
    mealId: input.mealId|| (prev?prev.nextMealId:null) || null,
    prevDutyId: prev ? prev.dutyId : (input.prevDutyId||null),
    prevSituationId: prev ? prev.situationId : (input.prevSituationId||null),
    dayEx: input.dayEx||[], nightEx: input.nightEx||[], bothEx: input.bothEx||[],
    slotEx: normSlotEx(input.slotEx),
    nextWorkHoliday: !!input.nextWorkHoliday,
  };
  applySabbathRules(ds, ctx);
  // 평일외출 — 입력이 없으면 전날 표의 '다음날 외출'과 일정(평일외출)에서 가져온다(일괄 생성과 같은 결과)
  const okAct = id => { const w=W(id); return !!w && w.active && !inInactive(w, ds); };
  ctx.outing = outingDayOk(ds, ctx.workHoliday)
    ? idList(Array.isArray(input.outing) ? input.outing : [...(prev ? (prev.nextOuting||[]) : []), ...prebookOutingIds(ds)]).filter(okAct) : [];
  ctx.nextOuting = outingDayOk(nds, ctx.nextWorkHoliday)
    ? idList(Array.isArray(input.nextOuting) ? input.nextOuting : prebookOutingIds(nds)).filter(id=>{ const w=W(id); return !!w && w.active; }) : [];
  ctx.religion = religionDayOk(ds) ? idList(input.religion).filter(okAct) : [];
  ctx.outing.forEach(id=>{ const us=outingDaySlots(ds); if(us.length) ctx.slotEx[id]=[...new Set([...(ctx.slotEx[id]||[]), ...us])]; });
  ctx.religion.forEach(id=>{ ctx.slotEx[id]=[...new Set([...(ctx.slotEx[id]||[]), RELIGION_SLOT])]; });
  // 통계 분리: 밥교대·배식조는 전체 기간(allStats), CCTV·야간·순찰은 평일 / 주말·휴일 분리(dayStats)
  const allStats = buildStats(ds);
  const dayStats = buildStats(ds, null, false, dayType(ds, ctx.workHoliday));
  ctx.stats = allStats;
  ctx._allStats = allStats;
  ctx._todayHours = {};
  ctx._todayCount = {};   // 당일 배정 '개수'(고정 포함) — 균등 분배(1개씩 먼저)의 1차 기준
  ctx._dayGrp = dayGroup(ds, ctx.workHoliday);
  ctx._nightGrp = nightGroup(ds, ctx.nextWorkHoliday);   // 다음날 휴무 반영

  // 전날 야간자 집합 (밥교대·배식조·야간 연속 방지에 사용)
  const prevNight = new Set();
  if(prev && prev.night){ Object.values(prev.night).forEach(id=>{ if(id) prevNight.add(id); }); }
  ctx._prevNight = prevNight;
  // 이틀 연속 야간자(어제·그저께 모두 야간) → 오늘 야간 배정 시 3일 연속 → 차단 대상
  const twoConsec = new Set();
  if(prev2 && prev2.night){
    const p2 = new Set(Object.values(prev2.night).filter(Boolean));
    prevNight.forEach(id=>{ if(p2.has(id)) twoConsec.add(id); });
  }
  ctx._twoConsec = twoConsec;
  // 이틀 전 당직/상황병 — 오늘 밥교대 겹침 회피(소프트)
  ctx.prev2DutyId = prev2 ? (prev2.dutyId||null) : null;
  ctx.prev2SituationId = prev2 ? (prev2.situationId||null) : null;

  const warnings = [];
  const relaxed = {};
  const fixed = {};

  const userDayEx = ctx.dayEx.slice(), userBothEx = ctx.bothEx.slice(), userNightEx = ctx.nightEx.slice();
  const allowTodayMessNight = messAllowsNight(ds), allowNextMessNight = messAllowsNight(nds);
  ctx._userBothEx = userBothEx;

  /* 1) 당일 밥교대 + 당일 배식조 2명 결정
        - 수동 지정한 당일 배식조와 전날 표에서 넘어온 배식조(nextMessIds, 결격자 제외)는 밥교대 후보에서 먼저 뺀다.
        - 당일 밥교대 확정 후, 당일 배식조 2명을 채운다(수동 → 전날 연계 → 부족분 자동 선발). */
  const rawMess = Array.isArray(input.messIds) ? input.messIds.slice(0,2) : null;
  const manualTodayMess = rawMess ? rawMess.filter(v=> v && v!=='__none__') : [];
  // 슬롯 0·1: 명시적 수동 지정 먼저 반영, '__none__'은 비움, ''(자동)은 전날 연계 → 자동 순번
  const wantTodaySlots = rawMess ? [rawMess[0]||'', rawMess[1]||''] : ['', ''];
  const okW = id => { const w=W(id); return !!w && w.active && !inInactive(w, ds); };
  const messOutToday = new Set([
    ctx.dutyId, ctx.situationId, ctx.prevDutyId, ctx.prevSituationId,
    ctx.nextDutyId, ctx.nextSituationId, ctx.mealId, ...userBothEx, ...userDayEx, ...ctx.outing
  ].filter(Boolean));
  const prevCarry = (prev ? schedNextMessIds(prev) : []).filter(id=>
    id && okW(id) && !messOutToday.has(id) && (allowTodayMessNight || !prevNight.has(id)) && !sabbathOff(W(id), ds) && !(isNavigator(W(id)) && dayGroup(ds, ctx.workHoliday)!=='weekend')
  ).filter(id=> !manualTodayMess.includes(id)).slice(0, wantTodaySlots.filter(v=>v==='').length);
  if(allowTodayMessNight) ctx.dayEx = [...new Set([...userDayEx, ...manualTodayMess, ...prevCarry])];
  else ctx.bothEx = [...new Set([...userBothEx, ...manualTodayMess, ...prevCarry])];

  ctx.mealId = assignMeal(ds, ctx);
  if(!ctx.mealId) warnings.push('밥교대 후보가 없어 미배정되었습니다.');
  if(ctx.mealId) messOutToday.add(ctx.mealId);

  const prevMess = new Set(prev ? schedMessIds(prev) : []);
  const tTodayMess = {ds, wh:ctx.workHoliday, out:messOutToday, prevNight: allowTodayMessNight ? null : prevNight, prevMess, today:null};
  const messIds = [], mTaken = new Set();
  wantTodaySlots.forEach(v=>{ if(v && v!=='__none__' && !mTaken.has(v)){ messIds.push(v); mTaken.add(v); } });
  wantTodaySlots.forEach(v=>{
    if(v==='' && messIds.length<2){
      const carry = prevCarry.find(id=> !mTaken.has(id));
      if(carry){ messIds.push(carry); mTaken.add(carry); return; }
      const rk = messRank(tTodayMess, mTaken, allStats);
      if(rk.length){ messIds.push(rk[0].id); mTaken.add(rk[0].id); }
    }
  });
  ctx.messIds = messIds;
  if(wantTodaySlots.filter(v=>v!=='__none__').length > messIds.length && activeWorkers().some(w=>w.canXmess))
    warnings.push('배식조 후보가 부족합니다('+messIds.length+'/2).');
  if(allowTodayMessNight){ ctx.dayEx = [...new Set([...userDayEx, ...messIds])]; ctx.bothEx = userBothEx.slice(); }
  else ctx.bothEx = [...new Set([...userBothEx, ...messIds])];

  /* 1-2) 다음날 밥교대 해석 (오늘 밥교대와 동일인 회피, 수동 지정된 다음날 배식조 제외) */
  const rawNextMess = Array.isArray(input.nextMessIds) ? input.nextMessIds.slice(0,2) : null;
  ctx._manualNextMess = rawNextMess ? rawNextMess.filter(v=> v && v!=='__none__') : [];
  const _rnm = resolveNextMeal(ds, ctx);
  ctx.nextMealId = _rnm.id; ctx.nextMealAuto = _rnm.auto;

  /* 1-3) 다음날 배식조 2명 결정 — 다음날 밥교대·역할 확정 후 선발 (2026-12-15 이전만 오늘 야간에서 제외) */
  const nextRoles = new Set([
    ctx.nextDutyId, ctx.nextSituationId, ctx.dutyId, ctx.situationId,
    ctx.next2DutyId, ctx.next2SituationId, ctx.nextMealId
  ].filter(Boolean));
  const nextOff = [...(Array.isArray(input.nextOff) ? input.nextOff : nextPrebookOff(nds, nextRoles)), ...ctx.nextOuting];
  const tNextMess = {
    ds:nds, wh:ctx.nextWorkHoliday,
    out: new Set([...nextRoles, ...nextOff].filter(Boolean)),
    prevNight: null,
    prevMess: new Set(messIds),
    today: {date:ds, workHoliday:ctx.workHoliday, messIds}
  };
  const nextMessIds = [], nmTaken = new Set();
  const wantNextSlots = rawNextMess ? [rawNextMess[0]||'', rawNextMess[1]||''] : ['', ''];
  wantNextSlots.forEach(v=>{ if(v && v!=='__none__' && !nmTaken.has(v)){ nextMessIds.push(v); nmTaken.add(v); } });
  let nextMessAuto = false;
  wantNextSlots.forEach(v=>{
    if(v===''){
      nextMessAuto = true;
      const rk = messRank(tNextMess, nmTaken, allStats);
      if(rk.length){ nextMessIds.push(rk[0].id); nmTaken.add(rk[0].id); }
    }
  });
  ctx.nextMessIds = nextMessIds;
  ctx.nextMessAuto = nextMessAuto;
  if(wantNextSlots.filter(v=>v!=='__none__').length > nextMessIds.length && activeWorkers().some(w=>w.canXmess))
    warnings.push('다음날 배식조 후보가 부족합니다('+nextMessIds.length+'/2).');
  ctx.nightEx = allowNextMessNight ? userNightEx.slice() : [...new Set([...userNightEx, ...nextMessIds])];

  /* CCTV·야간·순찰 배정은 평일 / 주말·휴일 분리 통계(dayStats)로 전환 */
  ctx.stats = dayStats;

  /* 2) 고정 역할 슬롯 */
  // 당일 상황병 고정칸 (평일, 또는 휴무+설정ON). 금요일은 14:30 대신 13:30에 고정.
  const wd = dow(ds); const isWeekdaySit = (wd===1||wd===2||wd===4||wd===5);
  const allow1430 = ctx.workHoliday ? DB.settings.enable1430OnHoliday : isWeekdaySit;
  const sitFixSlot = (wd===5 && !ctx.workHoliday) ? '13:30' : '14:30';
  if(allow1430 && ctx.situationId) fixed[sitFixSlot]=ctx.situationId;
  if(ctx.nextMealId) fixed['17:30']=ctx.nextMealId;       // 다음날 밥교대 + 순찰
  if(ctx.nextSituationId) fixed['18:30']=ctx.nextSituationId;
  if(ctx.nextDutyId) fixed['19:30']=ctx.nextDutyId;
  if(ctx.prevSituationId) fixed['20:30']=ctx.prevSituationId;
  if(ctx.prevDutyId) fixed['21:30']=ctx.prevDutyId;
  // 다음날 밥교대가 오늘 외출자면 17:30(+순찰)은 다른 사람이 선다 — 다음날 밥교대 지정은 그대로
  if(ctx.nextMealId && ctx.outing.includes(ctx.nextMealId)){
    const sub = pick1730Sub(ds, ctx, fixed);
    if(sub) fixed['17:30']=sub; else { delete fixed['17:30']; warnings.push('17:30 대체 인원이 없어 미배정되었습니다(다음날 밥교대 외출).'); }
  }

  /* 2-1) 운항병 사전배정: 주중 고정 주간슬롯 + 금/토 야간 1회(균등).
     당직/상황병/배식조 등으로 그날 주간/야간 열외 대상이면 해당 고정을 자동으로 뺀다. */
  const nav = activeNavigator();
  const navDay = {};      // slot -> nav.id (assign에 병합)
  let navNight = null;    // {bunchoId} — 야간 번초 사전배정
  if(nav && !inInactive(nav, ds) && !ctx.bothEx.includes(nav.id)){
    // 주간 고정: 그날 주간 열외 대상(상황병·당직·전날역할·밥교대·배식조·주간열외)이 아니면 적용
    const dayEx = new Set([ctx.prevDutyId,ctx.dutyId,ctx.prevSituationId,ctx.situationId,ctx.mealId,...ctx.dayEx].filter(Boolean));
    if(!dayEx.has(nav.id)){
      navFixedDaySlots(ds, ctx.workHoliday).forEach(sl=>{
        if(!fixed[sl] && !slotExcluded(ctx, nav.id, sl)) navDay[sl]=nav.id;   // 시간대 열외면 그 칸만 빠짐
      });
    }
    // 야간: 금(wd5)/토(wd6)에 균등 배분으로 매주 1회. 야간 열외 대상이면 건너뜀(다른 날이 흡수).
    const nightEx = new Set([ctx.prevDutyId,ctx.dutyId,ctx.nextDutyId,ctx.prevSituationId,ctx.situationId,ctx.nextSituationId,ctx.nextMealId,...ctx.nightEx].filter(Boolean));
    const nightOk = !nightEx.has(nav.id) && !prevNight.has(nav.id);
    if(nightOk && (wd===5 || wd===6)){
      const {fri,sat} = navNightBalance(nav.id);
      let take=false;
      if(wd===5) take = (fri<=sat);                          // 금: 균형상 금이 밀리면 오늘 밤
      else{                                                  // 토: 전날(금) 야간을 안 섰으면 오늘 밤
        const didFri = prev && prev.night && Object.values(prev.night).includes(nav.id);
        take = !didFri;
      }
      if(take){
        // 번초 균등: 그동안 가장 적게 선 번초 선택
        const bn = ctx.stats[nav.id] ? ctx.stats[nav.id].bunchoNum : {1:0,2:0,3:0,4:0};
        const open = [1,2,3,4].filter(b=> !slotExcluded(ctx, nav.id, 'N'+b));   // 시간대 열외된 번초는 제외
        if(open.length){
          const pick = open.reduce((a,b)=> (bn[b]||0) < (bn[a]||0) ? b : a, open[0]);
          navNight = {bunchoId: pick};
        }
      }
    }
  }

  /* 2-2) 유조차 운전병(정) 부분근무 사전배정 — 금: 야간 1번초 / 토·일·휴일: 12:30 이후 1칸.
     bothEx에 그대로 남겨두므로 후보 풀(dayCandidates·nightCandidates·mealCandidates·순찰)과
     분모에서는 계속 빠진다. 여기서 명시적으로 꽂는 자리만 근무로 잡히고, 카운트(분자)에는 넣지 않는다.
     끝나는 일요일은 dayEx(주간만 열외)라 주간 후보에서만 빠지고 야간·다음날 밥교대는 일반 후보다.
     다음날 밥교대로 뽑히면 그날 오후 1칸은 배정하지 않는다.
     그날 당직/상황병 역할이 걸려 정상 근무하는 경우는 applyFuelTruckEx가 애초에 열외에
     넣지 않으므로, 사용자 열외 포함 여부로 '열외 중인 유조차 인원'만 골라낸다. */
  const fuelPb = fuelTruckOn(ds);
  const fuelW = fuelPb && (userBothEx.includes(fuelPb.wid) || (fuelPb.wid===fuelEndWid(ds) && userDayEx.includes(fuelPb.wid)))
    ? activeWorkers().find(w=> w.id===fuelPb.wid && !inInactive(w, ds)) : null;
  const fuelDay = {};     // slot -> 유조차 인원 id
  let fuelNight = null;   // {bunchoId}
  if(fuelW){
    const allow = fuelAllowedOn(ds, ctx.workHoliday);
    // 그날 역할에 걸리면 그 자리는 서지 않는다 — 주간: 당일·전날 당직/상황병(근무취침), 야간: 전날·당일·다음날 당직/상황병
    const dayRole = new Set([ctx.dutyId, ctx.prevDutyId, ctx.situationId, ctx.prevSituationId].filter(Boolean));
    const nightRole = new Set([ctx.dutyId, ctx.prevDutyId, ctx.nextDutyId, ctx.situationId, ctx.prevSituationId, ctx.nextSituationId].filter(Boolean));
    if(dayRole.has(fuelW.id)) allow.day = [];
    if(ctx.nextMealId===fuelW.id) allow.day = [];   // 다음날 밥교대(17:30 고정)로 뽑혔으면 오후 1칸은 서지 않는다
    if(nightRole.has(fuelW.id)) allow.night = false;
    const fr = ctx.stats[fuelW.id];
    if(allow.night && !prevNight.has(fuelW.id)){
      // 번초 균등: 그동안 가장 적게 선 번초 (운항병과 같은 기준). 운항병 선점 번초는 피한다.
      const bn = fr ? fr.bunchoNum : {1:0,2:0,3:0,4:0};
      // 유조차 전체 열외(bothEx)의 예외는 허용 칸에만 적용 — 사용자가 따로 지정한 시간대 열외 번초는 제외
      const free = [1,2,3,4].filter(b=> !(navNight && navNight.bunchoId===b) && !slotExcluded(ctx, fuelW.id, 'N'+b));
      if(free.length) fuelNight = {bunchoId: free.reduce((a,b)=> (bn[b]||0) < (bn[a]||0) ? b : a, free[0])};
    }
    // 토·일 주간: 그 사람의 해당 시간대 수행 횟수가 가장 적은 칸 (slotFairKey와 같은 기준)
    const open = allow.day.filter(sl=> !fixed[sl] && !navDay[sl] && !slotExcluded(ctx, fuelW.id, sl));
    if(open.length){
      const g = ctx._dayGrp;
      const k = sl => fr ? ((fr.slotGNum[g]||{})[sl]||0)*2 + (fr.slotNum[sl]||0)*0.5 : 0;
      fuelDay[open.reduce((a,b)=> k(b) < k(a) ? b : a, open[0])] = fuelW.id;
    }
  }
  ctx.fuelId = (fuelNight || Object.keys(fuelDay).length) ? fuelW.id : null;

  /* 3) 변수 집합: 주간 슬롯(고정·운항병/유조차 선점칸 제외) + 야간 번초(선점 번초 제외) */
  const occDay = new Set([...Object.keys(navDay), ...Object.keys(fuelDay)]);
  DAY_SLOTS.forEach(s=>{ if(fixed[s]) occDay.add(s); });   // 13:30/14:30 당일상황 고정칸
  const dayVars = DAY_SLOTS.filter(s=>!occDay.has(s)).map(key=>({type:'day',key}));
  // (예전엔 주간 칸 처리 순서를 무작위로 섞었지만, 06:30 순번제·시간대 환산 비교가 이른 칸 쏠림을
  //  이미 막고 있어 순서를 고정한다 — 같은 입력이면 항상 같은 근무표)
  const nightVars = NIGHT_BUNCHO.filter(b=> !(navNight && navNight.bunchoId===b.id) && !(fuelNight && fuelNight.bunchoId===b.id)).map(b=>({type:'night',bunchoId:b.id}));

  /* 3-1) 밥교대 인원은 기본적으로 야간 제외 — 야간 후보가 부족할 때만 폴백으로 자동 투입(5단계).
     단 야간열외(다음날 당직/상황병 등) 대상이면 폴백에서도 제외. */
  const mealNightExcluded = ctx.mealId &&
    new Set([ctx.prevDutyId,ctx.dutyId,ctx.nextDutyId,ctx.prevSituationId,ctx.situationId,ctx.nextSituationId,...ctx.nightEx,...ctx.bothEx].filter(Boolean)).has(ctx.mealId);

  // 인접 금지 기준점: 고정 슬롯을 자동배정 전에 먼저 점유 처리한다.
  // 이로써 16:30 자동 + 17:30 고정 같은 연속근무가 후보 단계에서 차단된다.
  ctx._fixedSlotsByWorker = slotsByWorkerFromFixed(fixed);
  // 운항병 사전배정 슬롯(주간 고정 + 야간 번초)도 인접 기준에 포함
  Object.entries(navDay).forEach(([sl,id])=>addSlotsToMap(ctx._fixedSlotsByWorker, id, [sl]));
  if(navNight) addSlotsToMap(ctx._fixedSlotsByWorker, nav.id, NIGHT_BUNCHO.find(b=>b.id===navNight.bunchoId).slots);

  /* 4) 도메인 */
  const dayCand = dayCandidates(ds, ctx).map(w=>w.id);
  const nightCand = nightCandidates(ds, ctx).map(w=>w.id)
    .filter(id=> id!==ctx.mealId); // 밥교대는 기본 야간 제외 (부족 시에만 폴백 투입)
  const vars = dayVars.concat(nightVars);
  // 시간대 열외는 칸마다 다르므로 도메인을 변수별로 거른다.
  // solve()·1-opt는 domains[i]를 그대로 돌고 2-opt도 domains 포함 여부를 검사한다.
  // 도메인은 반드시 이 함수로만 만든다 — 폴백(밥교대 야간 투입) 재시도에서도 같은 필터가 적용돼야 한다.
  const buildDomains = (nightExtra=[]) => vars.map(v=>{
    const unit = exUnitOf(v);
    return (v.type==='day'? dayCand : nightCand.concat(nightExtra)).filter(id=> !slotExcluded(ctx, id, unit));
  });
  const domains = buildDomains();

  // 당일 부하 사전 반영: 고정 역할 슬롯(14:30·17:30·18:30·19:30·20:30·21:30).
  // 이렇게 해야 '고정까지 포함해 하루 균등'이 되고, 다음날 상황/당직병(주간 후보엔 들어감)이 주간을 덧받지 않음.
  Object.entries(fixed).forEach(([slot,id])=>{
    if(!id) return;
    const h = slot==='17:30' ? (1 + DB.settings.patrolBonus) : 1;
    ctx._todayHours[id] = (ctx._todayHours[id]||0) + h;
    ctx._todayCount[id] = (ctx._todayCount[id]||0) + 1;
  });
  // 운항병 사전배정 부하도 반영(주간 고정 각 1h, 야간 번초 2h)
  Object.keys(navDay).forEach(sl=>{
    ctx._todayHours[nav.id] = (ctx._todayHours[nav.id]||0) + slotHours(sl);
    ctx._todayCount[nav.id] = (ctx._todayCount[nav.id]||0) + 1;
  });
  if(navNight){
    ctx._todayHours[nav.id] = (ctx._todayHours[nav.id]||0) + NIGHT_HOURS;
    ctx._todayCount[nav.id] = (ctx._todayCount[nav.id]||0) + 1;
  }

  /* 5) 완화 사다리 1→4 (전날 야간 아침 금지·인접 금지·3연속 야간은 최대한 미룸) — prevNight은 위에서 산출
     tier1 깨끗 → tier2 중복 투입 → tier3 야간 2연속 → tier4 야간 3연속(최후). 그래도 안 되면 부분 채움 */
  function runLadder(doms){
    for(let tier=1; tier<=4; tier++){
      const r = solve(vars, doms, ctx, tier, prevNight);
      if(r.ok) return {assign:r.assign, tier};
      if(tier===4) // 완전해 실패 → 부분 채움 (전날 야간 아침·인접 금지 유지)
        return {assign: greedyFill(vars, doms, ctx, prevNight, r.assign||{}), tier:5};
    }
  }
  let usedDomains = domains;
  let run = runLadder(domains);
  /* 5-1) 폴백: 야간 번초가 비었고 밥교대 인원을 투입할 수 있으면 야간 후보에 추가 후 재시도 */
  const filledCnt = a => Object.values(a).filter(Boolean).length;
  const nightUnfilled = a => nightVars.some(v=> !a['N'+v.bunchoId]);
  if(ctx.mealId && !mealNightExcluded && nightUnfilled(run.assign)){
    const domains2 = buildDomains([ctx.mealId]);
    const run2 = runLadder(domains2);
    if(run2.tier<5 || filledCnt(run2.assign) > filledCnt(run.assign)){
      run = run2; usedDomains = domains2;
    }
  }
  let result = run.assign;
  const usedTier = run.tier;
  if(usedTier===5) warnings.push('인원 부족으로 일부 슬롯을 채우지 못했습니다(미배정). 인접·아침 금지를 지키느라 비워둔 칸일 수 있습니다.');

  /* 6-1) 불필요한 야간 연속 되돌리기 — 비연속 후보가 남아 있으면 교체 */
  result = dropNeedlessConsecNights(vars, usedDomains, ctx, result, prevNight);

  /* 7) 국소 개선 */
  result = localImprove(vars, usedDomains, ctx, result, prevNight);

  // 야간 연속 경고는 tier가 아니라 '실제 결과' 기준으로 — 되돌리기로 해소되면 경고하지 않는다
  // (tier2 중복 투입은 인원 적은 부대에서 상시 발생하므로 경고하지 않음)
  {
    const consec = nightVars.map(v=>result['N'+v.bunchoId]).filter(id=> id && prevNight.has(id));
    const triple = consec.filter(id=> twoConsec.has(id));
    if(triple.length) warnings.push('완화: 인원 부족으로 야간 3일 연속을 허용했습니다(불가피) — '+[...new Set(triple)].map(nameOf).join(', '));
    else if(consec.length) warnings.push('완화: 인원 부족으로 야간 연속(전날 야간자 재투입)을 허용했습니다 — '+[...new Set(consec)].map(nameOf).join(', '));
  }
  if(ctx.mealId && nightVars.some(v=> result['N'+v.bunchoId]===ctx.mealId))
    warnings.push('야간 후보 부족으로 밥교대 인원을 야간 번초에 투입했습니다.');

  /* 8) 결과 조립 */
  const assign={}, night={};
  // (13:30/14:30 당일상황이 고정이면 s.fixed에만 두고 assign에는 넣지 않음 — buildStats 이중 집계 방지)
  vars.forEach(v=>{
    const key=v.type==='day'?'D'+v.key:'N'+v.bunchoId;
    if(v.type==='day') assign[v.key]=result[key]||null;
    else night[v.bunchoId]=result[key]||null;
  });
  // 운항병 사전배정 병합 (주간 고정슬롯은 일반 근무이므로 assign에, 야간은 night에)
  Object.entries(navDay).forEach(([sl,id])=>{ assign[sl]=id; });
  if(navNight) night[navNight.bunchoId]=nav.id;
  // 유조차 부분근무 병합 (분모·분자 모두에서 빠진다 — fuelAllowedKey로 통계에서 제외)
  Object.entries(fuelDay).forEach(([sl,id])=>{ assign[sl]=id; });
  if(fuelNight) night[fuelNight.bunchoId]=fuelW.id;

  // 미배정 경고
  DAY_SLOTS.forEach(s=>{ if(!assign[s] && !fixed[s]) warnings.push('주간 '+s+' 미배정'); });
  [1,2,3,4].forEach(b=>{ if(!night[b]) warnings.push('야간 '+b+'번초 미배정'); });

  /* 9) 순찰(17:30 추가) */
  const patrolExtra = assignPatrol(ds, ctx, assign, fixed);

  const sched = {
    date:ds, workHoliday:ctx.workHoliday,
    dutyId:ctx.dutyId, situationId:ctx.situationId,
    nextDutyId:ctx.nextDutyId, nextSituationId:ctx.nextSituationId, nextMealId:ctx.nextMealId,
    next2DutyId:ctx.next2DutyId, next2SituationId:ctx.next2SituationId,
    nextMealAuto:ctx.nextMealAuto,
    prevDutyId:ctx.prevDutyId, prevSituationId:ctx.prevSituationId,
    mealId:ctx.mealId, dayEx:userDayEx, nightEx:userNightEx, bothEx:userBothEx, slotEx:ctx.slotEx, fuelId:ctx.fuelId,
    messIds:ctx.messIds, nextMessIds:ctx.nextMessIds, nextMessAuto:ctx.nextMessAuto, dailyMess:true,
    outing:ctx.outing, nextOuting:ctx.nextOuting, religion:ctx.religion,
    xmessId:null, nextXmessId:null, nextXmessAuto:false,
    nextWorkHoliday:ctx.nextWorkHoliday,
    assign, night, fixed, patrolExtra, relaxed, warnings, tier:usedTier,
    activeIds: activeWorkers().map(w=>w.id),   // 생성 시점 활성자 스냅샷 → 비활성자는 이 날 분모에서 제외
    generatedAt:new Date().toISOString()
  };
  return sched;
}

/* ---------- 실시간 재검증 ---------- */
/* 저장된 s.warnings 대신 현재 배정 상태로 새로 계산.
   nb(선택) = {prev, prev2} — 편집 중 저장 시 함께 바뀔 전날·그저께 표(linkedRoleChanges)로 날짜 연계를 대신 본다 */
function validateSchedule(s, nb){
  if(s.v2) return [];   // 무효화된 과거 v2 표는 열람용으로만 보존(검증·경고 무시)
  const out=[];
  const push=m=>{ if(m && !out.includes(m)) out.push(m); };  // 중복 제거
  const assign=s.assign||{}, fixed=s.fixed||{}, night=s.night||{};

  // 점유 슬롯 맵 (주간 + 저녁고정 + 14:30 + 야간 2슬롯)
  const occ={}; // wid -> Set(slot)
  const mark=(id,slot)=>{ if(!id) return; (occ[id]=occ[id]||new Set()).add(slot); };
  DAY_SLOTS.forEach(sl=> mark(assign[sl]||fixed[sl], sl));
  EVENING.forEach(sl=> mark(fixed[sl], sl));
  NIGHT_BUNCHO.forEach(b=>{ const id=night[b.id]; if(id) b.slots.forEach(sl=>mark(id,sl)); });
  // 추가순찰(17:00)은 SLOT_ORDER 밖이라 인접맵에 넣지 않음 — 16:30/17:30 중복은 아래 7)에서 점검

  // 1) 같은 날 인접 슬롯 연속근무
  Object.keys(occ).forEach(id=>{
    const slots=[...occ[id]].sort((a,b)=>SLOT_ORDER.indexOf(a)-SLOT_ORDER.indexOf(b));
    for(let i=0;i<slots.length;i++) for(let j=i+1;j<slots.length;j++){
      if(Math.abs(SLOT_ORDER.indexOf(slots[i])-SLOT_ORDER.indexOf(slots[j]))===1)
        push(nameOf(id)+' 인접 슬롯 연속근무: '+slots[i]+'·'+slots[j]);
    }
  });

  // 2) 날짜 경계 연속: 전날 05:30(4번초) == 당일 06:30 (무효 v2 표는 무시)
  const prev = nb && nb.prev!==undefined ? nb.prev : prevV1Sched(s.date);
  const prevNight=new Set(prev && prev.night ? Object.values(prev.night).filter(Boolean) : []);
  if(prev){
    const prev0530 = prev.night && prev.night[4];
    if(prev0530 && assign['06:30']===prev0530)
      push(nameOf(prev0530)+' 날짜경계 연속근무: 전날 05:30 → 당일 06:30');
    // 3) 전날 야간자가 당일 야간 번초에 배정 (2연속). 그저께도 야간이면 3연속으로 경고 강화.
    const prev2 = nb && nb.prev2!==undefined ? nb.prev2 : prev2V1Sched(s.date);
    const prev2Night=new Set(prev2?Object.values(prev2.night||{}).filter(Boolean):[]);
    NIGHT_BUNCHO.forEach(b=>{ const id=night[b.id]; if(id && prevNight.has(id)){
      if(prev2Night.has(id)) push(nameOf(id)+' 야간 3일 연속(그저께·어제·오늘 '+b.id+'번초) — 인원 부족 불가피');
      else push(nameOf(id)+' 야간 연속(전날 야간 → 당일 '+b.id+'번초)');
    }});
    MORNING_AFTER_NIGHT.forEach(sl=>{ const id=assign[sl]; if(id && prevNight.has(id)) push(nameOf(id)+' 전날 야간자가 아침 '+sl+'에 배정됨(금지)'); });
  }

  // 4) 열외 대상이 해당 영역에 배정 (14:30 당일상황병 고정 예외)
  const messIds = schedMessIds(s), nextMessIds = schedNextMessIds(s);
  const allowMessNight = messAllowsNight(s.date), allowNextMessNight = messAllowsNight(addDays(s.date, 1));
  const dEx=new Set([...(s.dayEx||[]),...(s.bothEx||[]), ...messIds].filter(Boolean));
  const nEx=new Set([...(s.nightEx||[]),...(s.bothEx||[]), ...(allowMessNight?[]:messIds), ...(allowNextMessNight?[]:nextMessIds)].filter(Boolean));
  const sEx=s.slotEx||{};
  const outIds=idList(s.outing), nextOutIds=idList(s.nextOuting), relIds=idList(s.religion);
  // 유조차 운전병(정)의 부분근무는 열외 중에도 허용된 자리 — 그 한 칸만 예외(직접 옮겨도 같음, 두 칸째부터는 경고)
  const fuelKey = fuelAllowedKey(s);
  DAY_SLOTS.forEach(sl=>{
    const id=assign[sl]; if(!id) return;
    if(sl==='14:30' && fixed['14:30']===id) return; // 당일 상황병 고정 예외
    // 유조차 부분근무 예외는 '유조차라서 붙은 전체 열외'에만 — 사용자가 지정한 시간대 열외는 그대로 검사
    const fuelOk = fuelKey && id===fuelKey.wid && fuelKey.key==='D:'+sl;
    if(!fuelOk && dEx.has(id)) push(nameOf(id)+' 주간열외인데 '+sl+' 배정됨');
    else if(outIds.includes(id) && outingDaySlots(s.date).includes(sl)) push('외출 시간 겹침 — '+nameOf(id)+' ('+sl+')');
    else if(relIds.includes(id) && sl===RELIGION_SLOT) push(nameOf(id)+' 종교 '+sl+' 열외인데 배정됨');
    else if(sEx[id] && sEx[id].includes(sl)) push(nameOf(id)+' '+sl+' 시간대 열외인데 배정됨');
  });
  NIGHT_BUNCHO.forEach(b=>{ const id=night[b.id]; if(!id) return;
    const fuelOk = fuelKey && id===fuelKey.wid && fuelKey.key==='N:'+b.id;   // 유조차 부분근무 예외(전체 열외에만)
    if(!fuelOk && nEx.has(id)) push(nameOf(id)+' 야간/전체열외인데 '+b.id+'번초 배정됨');
    else if(sEx[id] && sEx[id].includes('N'+b.id)) push(nameOf(id)+' '+b.id+'번초 시간대 열외인데 배정됨'); });

  // 4-1) 시간대 열외가 밥교대·17:00 순찰 근무시간과 겹치는데 배정된 경우
  if(s.mealId && mealBlockedBySlotEx(s, s.mealId))
    push('밥교대('+nameOf(s.mealId)+') 밥교대 시간(07:00~08:30·13:00~15:00) 시간대 열외인데 배정됨');
  if(s.patrolExtra && sEx[s.patrolExtra] && sEx[s.patrolExtra].includes(PATROL_SLOT))
    push('순찰('+nameOf(s.patrolExtra)+') '+PATROL_SLOT+' 시간대 열외인데 배정됨');

  // 4-2) 같은 날 야간 번초 2개 이상 (이중 야간 금지 — 하드 규칙)
  const nightCnt={};
  NIGHT_BUNCHO.forEach(b=>{ const id=night[b.id]; if(id) nightCnt[id]=(nightCnt[id]||0)+1; });
  Object.keys(nightCnt).forEach(id=>{ if(nightCnt[id]>=2) push(nameOf(id)+' 같은 날 야간 번초 '+nightCnt[id]+'개 배정 (이중 야간 금지)'); });

  // 4-3) 역할 열외 — 엔진 후보에서 빠지는 역할자가 그 영역에 들어간 경우 (직접 편집·역할 교체 후 남은 칸)
  //   주간·17:00 순찰: 당일·전날 당직/상황병(근무취침), 당일 밥교대 / 야간: 당일·전날·다음날 당직/상황병, 다음날 밥교대
  //   (당일 밥교대의 야간은 후보 부족 시 폴백 투입이라 제외 — 아래 5)에서 따로 본다)
  const roleOf = pairs => id => pairs.filter(([x])=>x===id).map(([,l])=>l).join('·');
  const dayRole = roleOf([[s.dutyId,'당직'],[s.situationId,'상황병'],[s.prevDutyId,'전날 당직'],[s.prevSituationId,'전날 상황병'],[s.mealId,'밥교대']].filter(([x])=>x));
  const nightRole = roleOf([[s.dutyId,'당직'],[s.situationId,'상황병'],[s.prevDutyId,'전날 당직'],[s.prevSituationId,'전날 상황병'],
    [s.nextDutyId,'다음날 당직'],[s.nextSituationId,'다음날 상황병'],[s.nextMealId,'다음날 밥교대']].filter(([x])=>x));
  DAY_SLOTS.forEach(sl=>{
    const id=assign[sl]||fixed[sl]; if(!id || dEx.has(id)) return;
    if(fixed[sl] && !assign[sl] && (sl==='13:30'||sl==='14:30') && id===s.situationId) return;   // 당일 상황병 고정칸
    const r=dayRole(id); if(r) push(r+'('+nameOf(id)+') 역할 열외인데 '+sl+' 배정됨');
  });
  if(s.patrolExtra && !dEx.has(s.patrolExtra)){ const r=dayRole(s.patrolExtra); if(r) push(r+'('+nameOf(s.patrolExtra)+') 역할 열외인데 17:00 순찰 배정됨'); }
  NIGHT_BUNCHO.forEach(b=>{ const id=night[b.id]; if(!id || nEx.has(id)) return;
    const r=nightRole(id); if(r) push(r+'('+nameOf(id)+') 역할 열외인데 '+b.id+'번초 배정됨'); });

  // 4-4) 역할 고정칸이 지정된 역할자와 다른 경우 (칸만 따로 바꿨거나 역할만 바꾼 경우)
  [['18:30',s.nextSituationId,'다음날 상황병'],['19:30',s.nextDutyId,'다음날 당직'],['20:30',s.prevSituationId,'전날 상황병'],['21:30',s.prevDutyId,'전날 당직']]
    .forEach(([sl,id,lab])=>{ if(id && fixed[sl]!==id) push(sl+' '+(fixed[sl]?'근무자('+nameOf(fixed[sl])+')가':'칸이 비어')+' '+lab+'('+nameOf(id)+')와 다름'); });
  // 17:30은 다음날 밥교대가 오늘 외출이면 다른 사람이 서는 게 규칙
  if(s.nextMealId && fixed['17:30']!==s.nextMealId && !outIds.includes(s.nextMealId))
    push('17:30 '+(fixed['17:30']?'근무자('+nameOf(fixed['17:30'])+')가':'칸이 비어')+' 다음날 밥교대('+nameOf(s.nextMealId)+')와 다름');
  { const sitSl = fixed['13:30'] && !assign['13:30'] ? '13:30' : fixed['14:30'] && !assign['14:30'] ? '14:30' : null;
    if(sitSl && s.situationId && fixed[sitSl]!==s.situationId)
      push(sitSl+' 상황병 고정칸 근무자('+nameOf(fixed[sitSl])+')가 상황병('+nameOf(s.situationId)+')과 다름'); }

  // 4-5) 역할 지정 자체의 문제 — 한 사람이 겹치면 안 되는 역할을 둘 이상 맡음, 운항병 역할 지정
  //   (전날 역할 + 다음날 역할은 허용, 다음날 역할끼리·다음날 밥교대는 아래 6)에서, 전날 역할끼리는 20:30·21:30 인접으로 잡힘)
  { const R=[[s.dutyId,'당직','t'],[s.situationId,'상황병','t'],[s.prevDutyId,'전날 당직','p'],[s.prevSituationId,'전날 상황병','p'],
             [s.nextDutyId,'다음날 당직','n'],[s.nextSituationId,'다음날 상황병','n'],[s.mealId,'밥교대','m']].filter(r=>r[0]);
    const ok=(a,b)=>{ const g=[a,b].sort().join(''); return g==='np' || g==='nn' || g==='pp' || g==='mn'; };
    const dup=new Map();
    R.forEach((a,i)=> R.slice(i+1).forEach(b=>{ if(a[0]===b[0] && !ok(a[2],b[2])){
      const l=dup.get(a[0])||new Set(); l.add(a[1]); l.add(b[1]); dup.set(a[0], l); } }));
    dup.forEach((l,id)=> push('역할 중복('+nameOf(id)+'): '+[...l].join('·'))); }
  [[s.dutyId,'당직'],[s.situationId,'상황병'],[s.nextDutyId,'다음날 당직'],[s.nextSituationId,'다음날 상황병']].forEach(([id,lab])=>{
    if(id && W(id) && isNavigator(W(id))) push('운항병('+nameOf(id)+')이 '+lab+'으로 지정됨 — 운항병은 당직·상황병 제외'); });

  // 4-6) 전날 표와 역할 연계 불일치 — 전날의 '다음날 당직·상황병·밥교대'가 오늘 역할, 전날 당직·상황병이 오늘 20:30·21:30
  if(prev){
    const mm=(a,b,txt)=>{ if((a||null)!==(b||null)) push(txt(a?nameOf(a):'없음', b?nameOf(b):'없음')); };
    mm(prev.nextDutyId, s.dutyId, (a,b)=>'전날 표의 다음날 당직('+a+')과 당일 당직('+b+') 불일치');
    mm(prev.nextSituationId, s.situationId, (a,b)=>'전날 표의 다음날 상황병('+a+')과 당일 상황병('+b+') 불일치');
    mm(prev.dutyId, s.prevDutyId, (a,b)=>'전날 당직('+a+')과 이 표의 전날 당직(21:30 '+b+') 불일치');
    mm(prev.situationId, s.prevSituationId, (a,b)=>'전날 상황병('+a+')과 이 표의 전날 상황병(20:30 '+b+') 불일치');
    // 전날 다음날 밥교대가 없으면(후보 없음) 오늘 자동 선발이 규칙 — 전날에 지정된 사람이 있을 때만 본다
    if(prev.nextMealId) mm(prev.nextMealId, s.mealId, (a,b)=>'전날 표의 다음날 밥교대('+a+')와 당일 밥교대('+b+') 불일치');
  }

  // 4-7) 비활성 기간(전출·장기 이탈 등) 인원이 배정된 경우 — 표를 만든 뒤에 기간을 등록한 경우
  { const ids=new Set([...DAY_SLOTS.map(sl=>assign[sl]||fixed[sl]), ...EVENING.map(sl=>fixed[sl]), ...Object.values(night), s.patrolExtra,
      s.dutyId, s.situationId, s.mealId, ...messIds].filter(Boolean));
    ids.forEach(id=>{ const w=W(id); if(w && inInactive(w, s.date)) push(nameOf(id)+' 비활성 기간인데 배정됨'); }); }

  // 5) 당일 밥교대는 기본적으로 야간 제외 — 야간 후보 부족 폴백으로만 투입되므로 별도 경고 없음.
  //    단, 야간열외(다음날 당직/상황병 등) 대상인데 야간에 들어가 있으면 경고.
  if(s.mealId){
    const mealNightEx = new Set([s.prevDutyId,s.dutyId,s.nextDutyId,s.prevSituationId,s.situationId,s.nextSituationId,...(s.nightEx||[]),...(s.bothEx||[])].filter(Boolean)).has(s.mealId);
    const inNight = Object.values(night).includes(s.mealId);
    if(mealNightEx && inNight) push('밥교대('+nameOf(s.mealId)+') 야간 열외인데 야간 번초 배정됨');
  }

  // 5-1) 배식조(당일 2명 · 다음날 2명, 구 추가배식조 포함) — 그날 CCTV 전부 열외인데 고정칸·밥교대·순찰·역할에 걸린 경우
  const isWk = dayGroup(s.date, s.workHoliday)!=='weekend';
  const prevMess = prev ? schedMessIds(prev) : [];
  messIds.forEach(x=>{
    const nm=nameOf(x), hit=[];
    Object.entries(fixed).forEach(([sl,id])=>{ if(id===x) hit.push(sl); });
    if(s.patrolExtra===x) hit.push('17:00 순찰');
    if(s.mealId===x) hit.push('밥교대');
    if(s.dutyId===x || s.situationId===x) hit.push(s.dutyId===x?'당직':'상황병');
    if(hit.length) push('배식조('+nm+')인데 '+hit.join('·')+' 배정됨');
    if(!allowMessNight && prevNight.has(x)) push('배식조('+nm+') 전날 야간 근무자');
    if(prevMess.includes(x)) push('배식조('+nm+') 이틀 연속 배정');
    if(sabbathOff(W(x), s.date)) push('배식조('+nm+') 안식교 토요일 제외 대상');
    if(isWk && W(x) && isNavigator(W(x))) push('배식조('+nm+') 운항병 평일 제외 대상');
  });
  if(s.dailyMess && messIds.length<2 && activeWorkers().some(w=>w.canXmess))
    push('배식조 미배정('+messIds.length+'/2)');
  // 전날 표의 '다음날 배식조'와 당일 배식조 불일치 (한쪽만 편집했거나, 결격으로 자동 교체된 경우)
  if(s.dailyMess && prev) schedNextMessIds(prev).forEach(x=>{
    if(!messIds.includes(x)) push('전날 표의 다음날 배식조('+nameOf(x)+')가 당일 배식조에 없음');
  });
  nextMessIds.forEach(x=>{
    if(x===s.nextMealId) push('다음날 배식조('+nameOf(x)+')가 다음날 밥교대(17:30)로 지정됨');
    if(x===s.nextDutyId || x===s.nextSituationId) push('다음날 배식조('+nameOf(x)+')가 다음날 '+(x===s.nextDutyId?'당직':'상황병')+'으로 지정됨');
  });

  // 5-2) 평일외출 — 외출 당일 겹침(저녁 고정칸·순찰·밥교대·배식조·역할)과 다음날 외출자의 다음날 역할
  outIds.forEach(x=>{
    const nm=nameOf(x), hit=[];
    OUTING_EVE.forEach(sl=>{ if(fixed[sl]===x) hit.push(sl); });
    if(s.patrolExtra===x) hit.push('17:00 순찰');
    if(s.mealId===x) hit.push('밥교대');
    if(messIds.includes(x)) hit.push('배식조');
    hit.forEach(h=> push('외출 시간 겹침 — '+nm+' ('+h+')'));
    if(s.dutyId===x) push('당일 당직 '+nm+' — 오늘 외출자');
    if(s.situationId===x) push('당일 상황병 '+nm+' — 오늘 외출자');
  });
  nextOutIds.forEach(x=>{
    const nm=nameOf(x);
    if(x===s.nextDutyId) push('다음날 당직 '+nm+' — 다음날 외출자');
    if(x===s.nextSituationId) push('다음날 상황병 '+nm+' — 다음날 외출자');
    if(x===s.next2DutyId) push('이틀 뒤 당직 '+nm+' — 다음날 외출자 (내일 19:30 겹침)');
    if(x===s.next2SituationId) push('이틀 뒤 상황병 '+nm+' — 다음날 외출자 (내일 18:30 겹침)');
    if(x===s.nextMealId) push('다음날 밥교대 '+nm+' — 다음날 외출자');
    if(nextMessIds.includes(x)) push('다음날 배식조 '+nm+' — 다음날 외출자');
  });

  // 6) 다음날 밥교대 == 다음날 당직/상황병 → 17:30/18:30/19:30 충돌
  if(s.nextMealId && s.nextMealId===s.nextDutyId) push('다음날 밥교대=다음날 당직: 17:30·19:30 충돌('+nameOf(s.nextMealId)+')');
  if(s.nextMealId && s.nextMealId===s.nextSituationId) push('다음날 밥교대=다음날 상황병: 17:30·18:30 충돌('+nameOf(s.nextMealId)+')');
  if(s.nextDutyId && s.nextDutyId===s.nextSituationId) push('다음날 당직=다음날 상황병: 18:30·19:30 충돌('+nameOf(s.nextDutyId)+')');
  if(s.nextMealId && s.nextMealId===s.mealId) push('다음날 밥교대=오늘 밥교대('+nameOf(s.mealId)+'): 야간 후보 부족 시 이틀 연속 야간 우려');

  // 7) 추가순찰 미배정 / 16:30·17:30 근무자와 중복
  if(!s.patrolExtra) push('17:00 추가순찰 미배정');
  else{
    if(s.patrolExtra===assign['16:30']) push('추가순찰('+nameOf(s.patrolExtra)+')이 16:30 근무자와 중복');
    if(s.patrolExtra===fixed['17:30']) push('추가순찰('+nameOf(s.patrolExtra)+')이 17:30 밥교대와 중복');
  }

  // 8) 완화칸 검토 안내 / 미배정
  if(s.relaxed && Object.keys(s.relaxed).length){
    Object.entries(s.relaxed).forEach(([sl,lab])=> push('완화 배정 검토 필요: '+sl+' ('+lab+')'));
  }
  DAY_SLOTS.forEach(sl=>{ if(!assign[sl] && !fixed[sl]) push('주간 '+sl+' 미배정'); });
  NIGHT_BUNCHO.forEach(b=>{ if(!night[b.id]) push('야간 '+b.id+'번초 미배정'); });

  // 9) 사전등록 일정과 충돌 — 표를 만든 뒤에 등록·수정된 일정도 소급 점검
  prebookOn(s.date).forEach(p=> prebookConflictsFor(p, s).forEach(push));

  return out;
}

/* 사전등록 항목 p와 생성된 표 s의 충돌 목록.
   소급 적용이 안 되는 사전등록(나중에 등록한 휴가 등)을 달력 ⚠로 드러내기 위한 점검. */
/* ============================================================
   이미 만든 근무표의 역할(밥교대·당직·상황병)만 바꿀 때 — 전체 재생성 대신 최소 수정
   kind: 'nextMeal'(다음날 밥교대 = 오늘 17:30) | 'meal'(당일 밥교대)
         'duty'(당일 당직) | 'sit'(당일 상황병 = 평일 14:30, 금 13:30 고정)
         'nextDuty'(다음날 당직 = 오늘 19:30) | 'nextSit'(다음날 상황병 = 오늘 18:30)
         'prevDuty'(전날 당직 = 오늘 21:30) | 'prevSit'(전날 상황병 = 오늘 20:30)
   1) 역할 고정칸을 새 사람으로 바꾸고, 새 역할자가 규칙상 설 수 없게 된 칸만 비운다
      - 다음날 밥교대: 오늘 야간 번초(야간 후보 제외), 16:30(17:30과 인접), 17:00 순찰
      - 당일 밥교대: 주간 칸(주간 후보 제외), 야간 번초(원래 부족할 때만 폴백), 17:00 순찰
      - 당일·전날 당직/상황병: 주간 칸(상황병 고정칸 제외), 야간 번초, 17:00 순찰
      - 다음날 당직/상황병: 오늘 야간 번초
   2) 빈 칸은 엔진 후보 조건 + 검증에서 새 문제가 생기지 않는 사람으로 채운다
      (오늘 근무 적은 사람 → 평균 근무시간 낮은 사람). 없으면 한 번 맞교환한다.
   3) 그래도 못 채우면 비워 두고 unresolved로 알린다. 다른 칸은 건드리지 않는다.
   nb(선택) = {prev, prev2, after:[다음날 표, 이틀 뒤 표]} — 검증에 쓸 앞뒤 표(앞뒤 표를 함께 고칠 때 아직 저장 전인 표).
     채운 사람이 다음날·이틀 뒤 표에 새 문제(야간 연속, 전날 야간자 아침 등)를 만들지 않는지도 본다
   반환 {sched, changes, unresolved, fixedChanges:[{key, from, to}]} — fixedChanges는 역할 고정칸 교체
   ============================================================ */
/* 당일 상황병 고정칸 — 평일(월·화·목·금, 금은 13:30) 또는 휴무일+설정 ON일 때만. 없으면 null */
function sitFixSlotOf(ds, workHoliday){
  const wd = dow(ds), weekdaySit = (wd===1||wd===2||wd===4||wd===5);
  const allow = workHoliday ? DB.settings.enable1430OnHoliday : weekdaySit;
  if(!allow) return null;
  return (wd===5 && !workHoliday) ? '13:30' : '14:30';
}
const ROLE_FIX_SLOT = {nextMeal:'17:30', nextSit:'18:30', nextDuty:'19:30', prevSit:'20:30', prevDuty:'21:30'};
const ROLE_FIELD = {nextMeal:'nextMealId', meal:'mealId', duty:'dutyId', sit:'situationId',
                    nextDuty:'nextDutyId', nextSit:'nextSituationId', prevDuty:'prevDutyId', prevSit:'prevSituationId'};
function repairRoleChange(sched, kind, newId, nb){
  const t = JSON.parse(JSON.stringify(sched));
  t.assign=t.assign||{}; t.fixed=t.fixed||{}; t.night=t.night||{};
  const ds = t.date;
  newId = newId || null;
  const fixedChanges=[], vacate=[];
  t[ROLE_FIELD[kind]] = newId;
  if(kind==='nextMeal') t.nextMealAuto=false;
  if(ROLE_FIX_SLOT[kind]){
    const sl=ROLE_FIX_SLOT[kind], was=t.fixed[sl]||null;
    if(newId) t.fixed[sl]=newId; else delete t.fixed[sl];
    if(was!==newId) fixedChanges.push({key:'E:'+sl, from:was, to:newId});
  }
  if(kind==='sit'){
    // 이미 고정칸이 있으면 그 칸, 없으면(만들 때 상황병 미지정) 규칙상 고정칸을 새로 잡는다
    const sl = ['13:30','14:30'].find(x=> t.fixed[x] && !t.assign[x]) || sitFixSlotOf(ds, t.workHoliday);
    if(sl){
      const was = t.fixed[sl] || t.assign[sl] || null;
      delete t.assign[sl];
      if(newId){ t.fixed[sl]=newId; if(was!==newId) fixedChanges.push({key:'D:'+sl, from:was, to:newId}); }
      else { delete t.fixed[sl]; if(was) vacate.push('D:'+sl); }   // 상황병 해제 → 일반 칸으로 다시 채운다
    }
  }
  // 칸 키: 'D:hh:mm' 주간, 'N:b' 번초, 'P' 17:00 순찰
  const get = k => k==='P' ? (t.patrolExtra||null) : k[0]==='D' ? (t.assign[k.slice(2)]||null) : (t.night[k.slice(2)]||null);
  const set = (k,v) => { if(k==='P') t.patrolExtra=v||null;
    else if(k[0]==='D'){ if(v) t.assign[k.slice(2)]=v; else delete t.assign[k.slice(2)]; }
    else { if(v) t.night[k.slice(2)]=v; else delete t.night[k.slice(2)]; } };
  if(newId){
    const nextOnly = kind==='nextDuty' || kind==='nextSit';   // 오늘 야간만 빠진다(주간·순찰은 그대로)
    NIGHT_BUNCHO.forEach(b=>{ if(t.night[b.id]===newId) vacate.push('N:'+b.id); });
    if(!nextOnly && t.patrolExtra===newId) vacate.push('P');
    if(kind==='nextMeal'){ if(t.assign['16:30']===newId) vacate.push('D:16:30'); }
    else if(!nextOnly) DAY_SLOTS.forEach(sl=>{ if(t.assign[sl]===newId) vacate.push('D:'+sl); });
  }
  const before = {}; vacate.forEach(k=>{ before[k]=get(k); set(k,null); });
  if(kind==='sit' && !newId && vacate[0] && vacate[0][0]==='D') before[vacate[0]]=sched.situationId||null;   // 해제된 상황병 고정칸

  const ctx = { date:ds, workHoliday:!!t.workHoliday, dutyId:t.dutyId||null, situationId:t.situationId||null,
    nextDutyId:t.nextDutyId||null, nextSituationId:t.nextSituationId||null, nextMealId:t.nextMealId||null,
    mealId:t.mealId||null, prevDutyId:t.prevDutyId||null, prevSituationId:t.prevSituationId||null,
    ...xmessEx(t), slotEx:normSlotEx(t.slotEx) };
  const dayIds = new Set(dayCandidates(ds, ctx).map(w=>w.id));
  const nightIds = new Set(nightCandidates(ds, ctx).map(w=>w.id));
  const eligible = (k, wid) => {
    if(!wid) return false;
    if(k==='P') return patrolCandidates(ds, ctx, t.assign, t.fixed).some(w=>w.id===wid);
    if(k[0]==='D') return dayIds.has(wid) && !slotExcluded(ctx, wid, k.slice(2));
    return nightIds.has(wid) && !slotExcluded(ctx, wid, 'N'+k.slice(2));
  };
  // 허용 기준: 비워 둔 상태(t0)에 없던 문제를 새로 만들지 않을 것 (관리자가 고른 사람 자체의 문제는 그대로 둔다)
  //   이 표 + 다음날·이틀 뒤 표(전날·그저께 야간을 보므로)까지 함께 본다
  const v1 = x => x && !x.v2 ? x : null;
  const pv = nb && nb.prev!==undefined ? nb.prev : prevV1Sched(ds);
  const pv2 = nb && nb.prev2!==undefined ? nb.prev2 : prev2V1Sched(ds);
  const after = nb && nb.after ? nb.after : [v1(DB.schedules[addDays(ds,1)]), v1(DB.schedules[addDays(ds,2)])];
  const issues = () => {
    const r = validateSchedule(t, {prev:pv, prev2:pv2});
    if(after[0]) validateSchedule(after[0], {prev:t, prev2:pv}).forEach(m=> r.push('+1 '+m));
    if(after[1]) validateSchedule(after[1], {prev:after[0], prev2:t}).forEach(m=> r.push('+2 '+m));
    return r;
  };
  const allowed = new Set(issues());
  const clean = () => issues().every(m=> allowed.has(m));
  // 채우기 순서: 오늘 근무 적은 사람 → 평균 근무시간 낮은 사람 → 목록 순서
  const stats = buildStats(ds, null, false, dayType(ds, t.workHoliday));
  const todayCnt = wid => { let n=0; DAY_SLOTS.forEach(sl=>{ if(t.assign[sl]===wid||t.fixed[sl]===wid) n++; });
    EVENING.forEach(sl=>{ if(t.fixed[sl]===wid) n++; }); NIGHT_BUNCHO.forEach(b=>{ if(t.night[b.id]===wid) n++; });
    if(t.patrolExtra===wid) n++; return n; };
  const order = ids => ids.slice().sort((a,b)=> (todayCnt(a)-todayCnt(b)) ||
    ((stats[a]?avgHours(stats[a]):0)-(stats[b]?avgHours(stats[b]):0)));
  const pool = () => activeWorkers().map(w=>w.id);
  const movable = () => { const ks=[]; DAY_SLOTS.forEach(sl=>{ if(t.assign[sl] && !t.fixed[sl]) ks.push('D:'+sl); });
    NIGHT_BUNCHO.forEach(b=>{ if(t.night[b.id]) ks.push('N:'+b.id); }); if(t.patrolExtra) ks.push('P'); return ks; };
  const changes=[], unresolved=[];
  vacate.forEach(k=>{
    // ① 바로 채우기
    for(const wid of order(pool().filter(id=> id!==newId && eligible(k,id)))){
      set(k,wid); if(clean()){ changes.push({key:k, from:before[k], to:wid}); return; } set(k,null);
    }
    // ② 한 번 맞교환: 다른 칸 Y의 c를 k로 옮기고, Y를 d로 채운다
    for(const Y of movable()){
      if(vacate.includes(Y) && get(Y)==null) continue;
      const c=get(Y); if(!c || c===newId || !eligible(k,c)) continue;
      set(Y,null); set(k,c);
      for(const d of order(pool().filter(id=> id!==newId && id!==c && eligible(Y,id)))){
        set(Y,d); if(clean()){ changes.push({key:k, from:before[k], to:c}, {key:Y, from:c, to:d}); return; }
      }
      set(k,null); set(Y,c);
    }
    // ③ 못 채움 — 당일 밥교대의 야간은 원래 인원 부족 시 폴백 투입이므로 원래대로 둔다
    if(kind==='meal' && k[0]==='N'){ set(k, before[k]); unresolved.push({key:k, kept:before[k]}); }
    else unresolved.push({key:k, kept:null});
  });
  return {sched:t, changes, unresolved, fixedChanges};
}
/* 칸 키를 사람이 읽는 이름으로 */
function repairKeyLabel(k){ return k==='P' ? '17:00 순찰' : (k[0]==='D'||k[0]==='E') ? k.slice(2) : k.slice(2)+'번초'; }

/* ============================================================
   역할 변경을 앞뒤 표에 잇기 — 편집 전(orig)·후(s) 표를 비교해 바뀐 당직·상황병·밥교대 지정을
   이미 만들어진 앞뒤 표에 반영한다. 같은 사람이 여러 표에 나뉘어 적혀 있기 때문이다:
     D일 당직  = D-1 표의 '다음날 당직'(19:30) = D+1 표의 '전날 당직'(21:30)
     D일 상황병 = D-1 표의 '다음날 상황병'(18:30) = D+1 표의 '전날 상황병'(20:30)
     D일 밥교대 = D-1 표의 '다음날 밥교대'(17:30)
   앞뒤 표가 원래 지정(편집 전 값)을 그대로 따르고 있을 때만 바꾼다 — 따로 고친 표는 점검 목록에 불일치로 남긴다.
   각 표는 repairRoleChange로 고쳐 새 역할자가 설 수 없게 된 칸만 다른 사람으로 채운다.
   minDate(선택) = 이 날짜 이전 표는 바꾸지 않는다(이미 지난 근무 기록) — 건너뛴 날짜는 반환 배열의 skipped에 담는다
   반환 [{date, sched, ops:[{kind, from, to}], changes, unresolved, fixedChanges}] (날짜순, 바뀐 표만) + .skipped
   ============================================================ */
const ROLE_LINKS = {
  dutyId:          [[-1,'nextDuty'], [1,'prevDuty']],
  situationId:     [[-1,'nextSit'],  [1,'prevSit']],
  nextDutyId:      [[1,'duty'], [2,'prevDuty']],
  nextSituationId: [[1,'sit'],  [2,'prevSit']],
  prevDutyId:      [[-1,'duty'], [-2,'nextDuty']],
  prevSituationId: [[-1,'sit'],  [-2,'nextSit']],
  mealId:          [[-1,'nextMeal']],
  nextMealId:      [[1,'meal']],
};
// 이틀 뒤 당직/상황병(고정칸 없음 — 다음날 밥교대·배식조 후보 제외와 외출 점검에만 쓰는 기록)
const ROLE_LINKS_NEXT2 = { dutyId:[-2,'next2DutyId'], situationId:[-2,'next2SituationId'], nextDutyId:[-1,'next2DutyId'], nextSituationId:[-1,'next2SituationId'] };
function linkedRoleChanges(orig, s, minDate){
  const D = s.date, ops = {}, skipped = new Set();   // date -> [{kind, from, to}]
  Object.keys(ROLE_LINKS).forEach(f=>{
    const from = orig[f]||null, to = s[f]||null;
    if(from===to) return;
    ROLE_LINKS[f].forEach(([off, kind])=>{ const d=addDays(D, off); (ops[d]=ops[d]||[]).push({kind, from, to}); });
  });
  const work = {}, out = [];
  Object.keys(ops).sort().forEach(d=>{
    const n = DB.schedules[d]; if(!n || n.v2) return;
    if(minDate && d<minDate){ if(ops[d].some(op=>(n[ROLE_FIELD[op.kind]]||null)===op.from)) skipped.add(d); return; }
    // 앞뒤 표: 편집 중인 표 또는 이번에 함께 바뀌는(먼저 고친) 표를 기준으로 검증한다
    const at = off => { const x=addDays(d,off); if(x===D) return s; if(work[x]) return work[x]; const y=DB.schedules[x]; return y && !y.v2 ? y : null; };
    const nb = {prev:at(-1), prev2:at(-2), after:[at(1), at(2)]};
    let cur = n; const done=[], changes=[], unresolved=[], fixedChanges=[];
    ops[d].forEach(op=>{
      if((cur[ROLE_FIELD[op.kind]]||null) !== op.from) return;   // 원래 지정을 따르지 않는 표는 건드리지 않는다
      const r = repairRoleChange(cur, op.kind, op.to, nb);
      cur = r.sched; done.push(op);
      changes.push(...r.changes); unresolved.push(...r.unresolved); fixedChanges.push(...r.fixedChanges);
    });
    if(cur===n) return;
    work[d] = cur;
    out.push({date:d, sched:cur, ops:done, changes, unresolved, fixedChanges});
  });
  // 이틀 뒤 당직/상황병 기록 — 칸은 바뀌지 않고 기록만 맞춘다
  Object.keys(ROLE_LINKS_NEXT2).forEach(f=>{
    const [off, field] = ROLE_LINKS_NEXT2[f], from = orig[f]||null, to = s[f]||null, d = addDays(D, off);
    if(from===to || (minDate && d<minDate)) return;
    let cur = work[d];
    if(!cur){
      const n = DB.schedules[d]; if(!n || n.v2 || (n[field]||null)!==from) return;
      cur = work[d] = JSON.parse(JSON.stringify(n));
      out.push({date:d, sched:cur, ops:[], changes:[], unresolved:[], fixedChanges:[]});
    }
    if((cur[field]||null)===from) cur[field] = to;
  });
  out.sort((a,b)=> a.date<b.date?-1:1);
  out.skipped = [...skipped].sort();
  return out;
}

/* 근무표 편집용 칸 키 — 'D:hh:mm' 주간, 'P' 17:00 순찰, 'E:hh:mm' 저녁 고정, 'N:b' 번초,
   'duty'·'sit'·'mess0'·'mess1'·'nextMess0'·'nextMess1' 역할 지정. (밥교대는 repairRoleChange로 변경) */
const SCHED_KEYS = [...DAY_SLOTS.map(sl=>'D:'+sl), 'P', ...EVENING.map(sl=>'E:'+sl),
                    ...NIGHT_BUNCHO.map(b=>'N:'+b.id), 'duty', 'sit', 'nextDuty', 'nextSit', 'meal', 'nextMeal', 'xmess', 'nextXmess'];
/* 배식조(mess0·1 / nextMess0·1) 및 열람용 과거(v2) 표의 위병조장 역할 키 — gateA·B·H (gateC는 예전 표 호환) */
const V2_ROLE_KEYS = ['gateA','gateB','gateC','gateH','mess0','mess1','nextGateA','nextGateB','nextGateC','nextGateH','nextMess0','nextMess1'];
V2_ROLE_KEYS.forEach(k=>SCHED_KEYS.push(k));
SCHED_KEYS.push('daySit');   // 열람용 과거(v2) 표의 주간 상황병
function v2RoleKey(k){
  const m=/^(next)?(gate|mess)(.)$/i.exec(k); if(!m) return null;
  const gate=m[2].toLowerCase()==='gate';
  return {next:!!m[1], gate, field: gate ? (m[1]?'nextGate':'gate') : (m[1]?'nextMessIds':'messIds'), idx: gate ? m[3] : Number(m[3])};
}
function schedKeyGet(s, k){
  { const r=v2RoleKey(k); if(r) return ((s[r.field]||(r.gate?{}:[]))[r.idx]) || null; }
  if(k==='P') return s.patrolExtra||null;
  if(k==='duty') return s.dutyId||null;
  if(k==='sit') return s.situationId||null;
  if(k==='nextDuty') return s.nextDutyId||null;
  if(k==='nextSit') return s.nextSituationId||null;
  if(k==='daySit') return s.daySitId||null;
  if(k==='meal') return s.mealId||null;
  if(k==='nextMeal') return s.nextMealId||null;
  if(k==='xmess') return s.xmessId||null;
  if(k==='nextXmess') return s.nextXmessId||null;
  const x=k.slice(2);
  if(k[0]==='D') return (s.assign&&s.assign[x]) || (s.fixed&&s.fixed[x]) || null;
  if(k[0]==='E') return (s.fixed&&s.fixed[x]) || null;
  return (s.night&&s.night[x]) || null;
}
/* 칸 하나만 바꾼다(s를 직접 수정). 주간 고정칸(당일 상황 14:30, 금 13:30)은 orig(편집 전 표)
   기준으로 고정칸이면 fixed에만 두고 assign은 지워 한 사람만 집계되게 한다. */
function schedKeySet(s, k, id, orig){
  id = id || null;
  s.assign=s.assign||{}; s.fixed=s.fixed||{}; s.night=s.night||{};
  const put=(o,x)=>{ if(id) o[x]=id; else delete o[x]; };
  { const r=v2RoleKey(k);
    if(r){
      if(r.gate){ s[r.field]=Object.assign({}, s[r.field]); s[r.field][r.idx]=id; }
      else{
        const a=(s[r.field]||[]).slice(); a[r.idx]=id; s[r.field]=a.filter(Boolean);
        if(r.next) s.nextMessAuto=false;
        else if(s.messIds.length) s.dailyMess=true;
      }
      return s;
    } }
  if(k==='P'){ s.patrolExtra=id; return s; }
  if(k==='duty'){ s.dutyId=id; return s; }
  if(k==='sit'){ s.situationId=id; return s; }
  // 다음날 당직·상황병은 지정과 고정칸(19:30·18:30)을 같이 바꾼다 (편집 화면은 repairRoleChange로 연동 칸까지 고친다)
  if(k==='nextDuty'||k==='nextSit'){ s[ROLE_FIELD[k]]=id; put(s.fixed, ROLE_FIX_SLOT[k]); return s; }
  if(k==='daySit'){ s.daySitId=id; return s; }
  // 과거 추가배식조: 사람만 바꾼다(열외는 xmessId/nextXmessId에서 계산되므로 따로 고칠 것 없음)
  if(k==='xmess'){ s.xmessId=id; return s; }
  if(k==='nextXmess'){ s.nextXmessId=id; s.nextXmessAuto=false; return s; }
  const x=k.slice(2);
  if(k[0]==='D'){
    const fixedHere = !!(s.fixed[x] || (orig && orig.fixed && orig.fixed[x]));
    if(fixedHere){ put(s.fixed,x); delete s.assign[x]; }
    else put(s.assign,x);
  }else if(k[0]==='E') put(s.fixed,x);
  else if(k[0]==='N') put(s.night,x);
  return s;
}

/* ============================================================
   개인 일정 (내 근무) — 표 날짜와 실제 날짜를 구분한다.
   한 근무표는 06:30~다음날 05:30이라 00:30~05:30 칸은 '표 날짜의 다음날 새벽'이다.
   야간 번초 하나(N:b)는 두 시간(예 22:30·02:30)에 걸친 한 배정 — 키는 하나, 시간은 둘.
   ============================================================ */
/* 표의 한 시간이 실제로 속한 날짜 */
function realDateOf(ds, t){ return t < '06:30' ? addDays(ds,1) : ds; }
/* 그 표에서 wid의 배정 키 — D:hh:mm 주간, P 17:00 순찰, E:hh:mm 저녁 고정, N:b 번초, R:duty/R:sit/R:meal/R:mess 역할 */
function personalKeys(s, wid){
  const k=[];
  if(!s || !wid) return k;
  DAY_SLOTS.forEach(sl=>{ if(((s.assign&&s.assign[sl])||(s.fixed&&s.fixed[sl]))===wid) k.push('D:'+sl); });
  if(s.patrolExtra===wid) k.push('P');
  EVENING.forEach(sl=>{ if(s.fixed&&s.fixed[sl]===wid) k.push('E:'+sl); });
  NIGHT_BUNCHO.forEach(b=>{ if(s.night&&s.night[b.id]===wid) k.push('N:'+b.id); });
  if(s.dutyId===wid) k.push('R:duty');
  if(s.situationId===wid) k.push('R:sit');
  if(s.v2 && s.daySitId===wid && s.daySitId!==s.situationId) k.push('R:daySit');
  if(s.mealId===wid) k.push('R:meal');
  if((s.messIds||[]).includes(wid)) k.push('R:mess');
  else if(s.xmessId===wid) k.push('R:xmess');
  if(s.v2){ Object.entries(s.gate||{}).forEach(([g,id])=>{ if(id===wid) k.push('R:gate'+g); }); }
  return k.sort();
}
/* 키 → 실제 근무 시각들 (역할 키는 시각 없음) */
function keyTimes(key){
  if(key==='P') return ['17:00'];
  if(key[0]==='D' || key[0]==='E') return [key.slice(2)];
  if(key[0]==='N'){ const b=NIGHT_BUNCHO.find(x=>String(x.id)===key.slice(2)); return b ? b.slots.slice() : []; }
  return [];
}
/* 그 표에서 wid의 근무 항목(시각별) — 번초는 두 시각 각각 한 줄, 같은 key */
function personalItems(ds, s, wid){
  const out=[];
  personalKeys(s, wid).forEach(key=>{
    keyTimes(key).forEach(t=> out.push({key, ds, t, date:realDateOf(ds,t),
      kind: key==='P'?'patrol' : key[0]==='N'?'night' : key[0]==='E'?'eve' : 'day'}));
  });
  return out.sort((a,b)=> SLOT_ORDER.indexOf(a.t)-SLOT_ORDER.indexOf(b.t) || (a.t<b.t?-1:1));
}
/* 한 표 안에서 시각 t를 맡은 칸(키)과 사람 — CCTV 교대 순서(06:30→05:30, 17:00 순찰 제외)용 */
function holderAt(s, t){
  if(DAY_SLOTS.includes(t)) return {key:'D:'+t, id:(s.assign&&s.assign[t])||(s.fixed&&s.fixed[t])||null};
  if(EVENING.includes(t)) return {key:'E:'+t, id:(s.fixed&&s.fixed[t])||null};
  const b=NIGHT_BUNCHO.find(x=>x.slots.includes(t));
  return b ? {key:'N:'+b.id, id:(s.night&&s.night[b.id])||null} : {key:null, id:null};
}
/* ds 표의 시각 t 바로 앞·뒤 CCTV 근무자. 06:30의 앞은 전날 표 05:30, 05:30의 뒤는 다음날 표 06:30.
   반환 {ds, t, state:'ok'|'empty'|'nosched', id} — 표가 없으면 nosched, 칸이 비었으면 empty */
function cctvNeighbor(ds, t, dir){
  let i=SLOT_ORDER.indexOf(t)+dir, d=ds;
  if(i<0){ d=addDays(ds,-1); i=SLOT_ORDER.length-1; }
  else if(i>=SLOT_ORDER.length){ d=addDays(ds,1); i=0; }
  const nt=SLOT_ORDER[i], s=DB.schedules[d];
  if(!s) return {ds:d, t:nt, state:'nosched', id:null};
  const h=holderAt(s, nt);
  return {ds:d, t:nt, state:h.id?'ok':'empty', id:h.id};
}

/* ---------- 지난 확인 이후 개인 변경 ----------
   스냅샷: {v, wid, from, to, has:[표가 있던 날짜], days:{날짜:[키...]}} — 개인 키만 담아 작게 유지.
   비교는 두 스냅샷 범위가 겹치는 날짜만: 날짜 경과·조회 범위 이동은 변경이 아니다. */
function personalSnap(wid, from, to){
  const has=[], days={};
  for(let d=from; d<=to; d=addDays(d,1)){
    const s=DB.schedules[d]; if(!s) continue;
    has.push(d);
    const k=personalKeys(s, wid); if(k.length) days[d]=k;
  }
  return {v:1, wid, from, to, has, days};
}
/* base(마지막 확인) → cur(지금) 개인 변경 목록.
   type: add(새 배정) · remove(배정 해제) · new(확인 뒤 새로 생긴 표의 내 근무) · gone(확인 뒤 표가 사라짐 — fresh일 때만).
   fresh=false(서버 최신 확인 안 됨)면 표가 안 보이는 날은 '없어짐'으로 판정하지 않는다(수신 실패를 해제로 오인 방지). */
function diffPersonal(base, cur, fresh){
  const out=[];
  if(!base || !cur || base.wid!==cur.wid) return out;
  const lo = base.from>cur.from ? base.from : cur.from, hi = base.to<cur.to ? base.to : cur.to;
  const bh=new Set(base.has||[]), ch=new Set(cur.has||[]);
  for(let d=lo; d<=hi; d=addDays(d,1)){
    const b=(base.days||{})[d]||[], c=(cur.days||{})[d]||[];
    if(bh.has(d) && ch.has(d)){
      c.filter(k=>!b.includes(k)).forEach(key=>out.push({ds:d, type:'add', key}));
      b.filter(k=>!c.includes(k)).forEach(key=>out.push({ds:d, type:'remove', key}));
    }else if(!bh.has(d) && ch.has(d)){
      c.forEach(key=>out.push({ds:d, type:'new', key}));
    }else if(bh.has(d) && !ch.has(d) && fresh){
      b.forEach(key=>out.push({ds:d, type:'gone', key}));
    }
  }
  return out;
}
/* '확인했어요' — 사용자가 실제로 본 스냅샷(shown)을 새 기준으로. 확인 중 들어온 변경은 shown에 없으므로 다음 비교에 남는다.
   서버 최신이 아니었으면(fresh=false) shown에서 안 보이던 표는 이전 기준을 유지한다. */
function ackPersonal(base, shown, fresh){
  const out={v:1, wid:shown.wid, from:shown.from, to:shown.to, has:shown.has.slice(), days:Object.assign({}, shown.days)};
  if(base && base.wid===shown.wid && !fresh){
    (base.has||[]).forEach(d=>{
      if(d>=shown.from && d<=shown.to && !out.has.includes(d)){ out.has.push(d); if(base.days&&base.days[d]) out.days[d]=base.days[d]; }
    });
    out.has.sort();
  }
  return out;
}
/* 기준 범위 밖이었다가 새로 보이게 된 날짜(base.to 이후)를 기준에 조용히 넣고, 지난 날짜는 뺀다.
   이미 기준에 있던 날짜는 건드리지 않으므로 미확인 변경은 그대로 남는다. 바뀐 게 없으면 base를 그대로 돌려준다. */
function rollPersonal(base, cur){
  if(!base || !cur || base.wid!==cur.wid) return base;
  const ext = cur.to>base.to, cut = cur.from>base.from;
  if(!ext && !cut) return base;
  const out={v:1, wid:base.wid, from: cut?cur.from:base.from, to: ext?cur.to:base.to, has:[], days:{}};
  (base.has||[]).forEach(d=>{ if(d>=out.from){ out.has.push(d); if(base.days[d]) out.days[d]=base.days[d]; } });
  if(ext) (cur.has||[]).forEach(d=>{ if(d>base.to){ out.has.push(d); if(cur.days[d]) out.days[d]=cur.days[d]; } });
  out.has.sort();
  return out;
}

/* ---------- 배정 이유 설명 ----------
   완성된 표를 기준으로 엔진의 후보 조건(하드 제약)과 우선순위 정렬(solve·assignMeal·assignPatrol과
   같은 비교 순서)을 다시 계산해 '왜 이 사람인지'를 사람이 읽는 말로 돌려준다.
   생성 당시의 탐색 순서(백트래킹·국소 개선)까지 재현하지는 않으므로, 순위가 앞선 사람이
   빠진 경우엔 그 사실을 그대로 알린다. 통계는 그 날짜 이전 표를 지금 기록으로 다시 계산한 값.
   반환: {title, who, kind:'rule'|'rank', lines:[문장], ranked:[{id, reason, ahead}], blocked:[{id, reason}]} */
/* opt.rank: 편집 화면용 — 수동 지정·운항병/유조차 사전배정이어도 규칙 설명 대신 후보 순위를 계산한다 */
function explainAssignment(s, key, opt){
  const rankOnly = !!(opt && opt.rank);
  if(s.v2) return {title:'열람용 과거 근무표', who:schedKeyGet(s,key), kind:'rule', lines:['무효화된 이전 체계(v2)로 작성된 열람 전용 근무표입니다. 현재 배정·통계에는 반영되지 않습니다.'], ranked:[], blocked:[]};
  const ds=s.date, who=schedKeyGet(s,key);
  const md=d=> d ? Number(d.slice(5,7))+'/'+Number(d.slice(8)) : '없음';
  const pct=x=> (Math.round(x*1000)/10)+'%';
  const nm=id=> nameOf(id);
  const prev=prevV1Sched(ds), prev2=prev2V1Sched(ds);
  const ctx={date:ds, workHoliday:!!s.workHoliday, nextWorkHoliday:!!s.nextWorkHoliday,
    dutyId:s.dutyId||null, situationId:s.situationId||null, nextDutyId:s.nextDutyId||null, nextSituationId:s.nextSituationId||null,
    next2DutyId:s.next2DutyId||null, next2SituationId:s.next2SituationId||null,
    prevDutyId:s.prevDutyId||null, prevSituationId:s.prevSituationId||null, mealId:s.mealId||null, nextMealId:s.nextMealId||null,
    ...xmessEx(s), slotEx:normSlotEx(s.slotEx), outing:idList(s.outing), nextOuting:idList(s.nextOuting)};
  const outIds=ctx.outing, relIds=idList(s.religion);
  // 시간대 열외의 실제 사유(외출·종교)
  const unitWhy=(id, unit)=> outIds.includes(id) && outingDaySlots(ds).includes(unit) ? '외출 ('+outingTime(ds)+')'
    : relIds.includes(id) && unit===RELIGION_SLOT ? '종교 (09:30 열외)' : '해당 시간대 열외';
  const allStats = buildStats(ds);
  const dayStats = buildStats(ds, null, false, dayType(ds, ctx.workHoliday));
  ctx.stats = dayStats;
  ctx._dayGrp=dayGroup(ds,ctx.workHoliday); ctx._nightGrp=nightGroup(ds,ctx.nextWorkHoliday);
  const prevNight=new Set(prev&&prev.night ? Object.values(prev.night).filter(Boolean) : []);
  const p2n=new Set(prev2&&prev2.night ? Object.values(prev2.night).filter(Boolean) : []);
  const twoConsec=new Set([...prevNight].filter(id=>p2n.has(id)));
  ctx._prevNight=prevNight; ctx._twoConsec=twoConsec;
  ctx.prev2DutyId=prev2?prev2.dutyId||null:null; ctx.prev2SituationId=prev2?prev2.situationId||null:null;
  const messIds = schedMessIds(s), nextMessIds = schedNextMessIds(s);
  const rule=(title, ...lines)=>({title, who, kind:'rule', lines, ranked:[], blocked:[]});
  let todayOf=null;   // 주간·야간 설명에서: 사람별 오늘 다른 칸 (앞선 후보가 왜 빠졌는지 보여 줄 때)
  const exWhy=(id, dflt)=>{
    const p=prebookOn(ds).find(x=>x.wid===id && x.kind!=='duty' && x.kind!=='situation');
    if(!p) return dflt;
    if(p.kind==='vacation') return ds===p.end ? '휴가 복귀일(주간 열외)' : '휴가';
    return PREBOOK_KR[p.kind];
  };

  // ----- 규칙으로 정해지는 자리 -----
  if(key==='duty') return rule('당직','당직은 자동 편성되지 않습니다. [근무표 생성]에서 지정한 당직 예약 또는 전날 표의 ‘다음날 당직’입니다.');
  if(key==='sit') return rule('상황병','상황병은 자동 편성되지 않습니다. [근무표 생성]에서 지정한 상황병 예약 또는 전날 표의 ‘다음날 상황’입니다.');
  if(key==='nextDuty') return rule('다음날 당직','다음날 당직은 자동 편성되지 않습니다. [근무표 생성]에서 지정한 다음날 당직(당직 예약)이며, 오늘 19:30에 고정 근무하고 오늘 야간에서 빠집니다.');
  if(key==='nextSit') return rule('다음날 상황병','다음날 상황병은 자동 편성되지 않습니다. [근무표 생성]에서 지정한 다음날 상황병(상황병 예약)이며, 오늘 18:30에 고정 근무하고 오늘 야간에서 빠집니다.');
  const EV={'18:30':'다음날 상황병 고정 근무(18:30)입니다.','19:30':'다음날 당직 고정 근무(19:30)입니다.',
            '20:30':'전날 상황병 고정 근무(20:30)입니다.','21:30':'전날 당직 고정 근무(21:30)입니다.'};
  if(key[0]==='E' && EV[key.slice(2)]) return rule(key.slice(2), EV[key.slice(2)], '역할 지정에 따른 고정 배정으로 순위 경쟁이 없습니다.');
  if((key==='D:13:30'||key==='D:14:30') && s.fixed && s.fixed[key.slice(2)] && who===s.situationId)
    return rule(key.slice(2), '당일 상황병 고정 근무입니다 (평일 14:30, 금요일 13:30).');
  const nav=activeNavigator();
  if(!rankOnly && who && nav && who===nav.id){
    if(key[0]==='D' && navFixedDaySlots(ds, ctx.workHoliday).includes(key.slice(2))) return rule(key.slice(2), '운항병 주중 고정 근무입니다 ([기본 설정] 운항병 고정 슬롯).');
    if(key[0]==='N') return rule(key.slice(2)+'번초', '운항병은 금·토 중 주 1회 야간을 맡으며, 누적 횟수가 가장 적은 번초에 우선 배정됩니다.');
  }
  const fkx=fuelAllowedKey(s);
  if(!rankOnly && who && fkx && fkx.wid===who && fkx.key===key){
    if(key[0]==='N') return rule(key.slice(2)+'번초', '유조차 운전병 금요일 야간 1회 근무입니다(카운트 제외). 누적 횟수가 가장 적은 번초에 우선 배정됩니다.');
    if(key[0]==='D') return rule(key.slice(2), '유조차 운전병 토·일·휴일 오후 1개 슬롯 근무입니다(카운트 제외). 12:30~16:30 중 누적 횟수가 가장 적은 시간대에 우선 배정됩니다.');
  }

  // ----- 배식조 (매일 2명: mess0/1, nextMess0/1 + 과거 추가배식조 xmess/nextXmess) -----
  const rkM = v2RoleKey(key);
  if(rkM && !rkM.gate){
    const nd = rkM.next ? addDays(ds,1) : ds;
    const twh = rkM.next ? !!s.nextWorkHoliday : !!s.workHoliday;
    const xg = messGroup(nd, twh), xgKR = xg==='sat'?'토요일':xg==='sun'?'일·휴일':'평일';
    const out = {title:(rkM.next?'다음날 ':'')+'배식조', who, kind:'rank', lines:[], ranked:[], blocked:[]};
    out.lines.push('[배식조 가능] 인원 중 해당 요일 구분('+xgKR+') 배정률 낮은 순 → 전체 배정률 → 마지막 배식일 오래된 순으로 매일 2명 편성합니다. 근무시간('+(messAllowsNight(nd)?'2h':'토 2h, 그 외 3h')+')이 평균 근무시간에 포함됩니다.');
    const roles = rkM.next
      ? new Set([s.nextDutyId, s.nextSituationId, s.dutyId, s.situationId, s.next2DutyId, s.next2SituationId, s.nextMealId].filter(Boolean))
      : new Set([s.dutyId, s.situationId, s.prevDutyId, s.prevSituationId, s.nextDutyId, s.nextSituationId, s.mealId].filter(Boolean));
    const offList = rkM.next ? [...nextPrebookOff(nd, roles), ...idList(s.nextOuting)] : [...(s.bothEx||[]), ...(s.dayEx||[]), ...idList(s.outing)];
    const taken = new Set((rkM.next ? nextMessIds : messIds).slice(0, rkM.idx));
    const t = {ds:nd, wh:twh, out:new Set([...roles, ...offList]), prevNight: (rkM.next || messAllowsNight(nd)) ? null : prevNight,
               prevMess: new Set(rkM.next ? messIds : (prev ? schedMessIds(prev) : [])),
               today: rkM.next ? {date:ds, workHoliday:!!s.workHoliday, messIds} : null};
    const E = messRank(t, taken, allStats);
    const diff = (a,b)=> Math.abs(a.rate-b.rate)>1e-9 ? '배식('+xgKR+') '+b.num+'/'+b.den+'일('+pct(b.rate)+') ('+nm(a.id)+' '+a.num+'/'+a.den+'일)'
      : Math.abs(a.rate2-b.rate2)>1e-9 ? '배식 전체 '+pct(b.rate2)+' ('+nm(a.id)+' '+pct(a.rate2)+')'
      : '최근 배식 '+md(b.last)+' ('+nm(a.id)+' '+md(a.last)+')';
    return finishRank(out, E, diff, who, e=>'배식('+xgKR+') '+e.num+'/'+e.den+'일('+pct(e.rate)+') · 전체 '+pct(e.rate2)+' · 최근 '+md(e.last),
      e=>[['배식 배정률('+xgKR+')', pct(e.rate)+' ('+e.num+'/'+e.den+'일)'], ['배식 배정률(전체)', pct(e.rate2)], ['최근 배식일', md(e.last)]]);
  }
  if(key==='xmess'){
    return rule('추가배식조 (과거 기록)', prev && prev.nextXmessId===who ? md(prev.date)+' 근무표에서 ‘다음날 추가배식조’로 지정된 인원입니다.' : '과거 근무표의 추가배식조 기록입니다.', '현재 배식조(평일) 통계와 근무시간(3h)에 합산됩니다.');
  }
  if(key==='nextXmess'){
    return rule('다음날 추가배식조 (과거 기록)', '과거 근무표의 다음날 추가배식조 기록입니다.');
  }

  // ----- 밥교대(당일·다음날) : assignMeal 배정률 순서 -----
  const mealRank=(title, mctx, mds, cur)=>{
    const mg=mealGroup(mds, mctx.workHoliday), mgKR=mg==='weekend'?'주말·휴일':'평일';
    const out={title, who:cur, kind:'rank', lines:[], ranked:[], blocked:[]};
    const ex=new Map([[mctx.prevDutyId,'전날 당직'],[mctx.dutyId,'당직'],[mctx.prevSituationId,'전날 상황병'],[mctx.situationId,'상황병']].filter(([k])=>k));
    const base=[];
    const xmSet = new Set(mctx._xm||[]);
    activeWorkers().forEach(w=>{
      let why=null;
      if(inInactive(w,mds)) why='근무 대상 기간 아님';
      else if(!w.canMeal) why='밥교대 불가 설정';
      else if(w.roleReady===false) why='신병 (역할 전환 전)';
      else if(isNavigator(w)) why='운항병 (밥교대 제외)';
      else if(ex.has(w.id)) why=ex.get(w.id);
      else if(xmSet.has(w.id)) why= messAllowsNight(mds) ? '배식조 (주간 열외)' : '배식조 (당일 전체 열외)';
      else if((mctx.outing||[]).includes(w.id)) why= mds===ds ? '외출 ('+outingTime(mds)+')' : '다음날 외출';
      else if((mctx.bothEx||[]).includes(w.id)) why=exWhy(w.id,'종일 열외');
      else if((mctx.dayEx||[]).includes(w.id)) why= w.id===mctx._todayMeal ? '오늘 밥교대 (이틀 연속 제한)' : exWhy(w.id,'주간 열외');
      else if(mealBlockedBySlotEx(mctx, w.id)) why='밥교대 시간대 열외';
      if(why) out.blocked.push({id:w.id, reason:why}); else base.push(w);
    });
    const pN=mctx._prevNight||new Set(), nR=new Set([mctx.nextDutyId,mctx.nextSituationId].filter(Boolean)), p2R=new Set([mctx.prev2DutyId,mctx.prev2SituationId].filter(Boolean));
    let pool=base;
    const rM=recentMeals(mds);
    [[w=>!rM.has(w.id),w=>md(rM.get(w.id))+' 밥교대 (최소 7일 간격 유지)'],[w=>!pN.has(w.id),'전날 야간 (연속 배정 제외)'],[w=>!nR.has(w.id),'다음날 당직/상황병 (전야 제외)'],[w=>!p2R.has(w.id),'이틀 전 당직/상황병 (휴식 간격 유지)']].forEach(([f,why])=>{
      const nx=pool.filter(f); if(nx.length){ pool.filter(w=>!f(w)).forEach(w=>out.blocked.push({id:w.id, reason:typeof why==='function'?why(w):why})); pool=nx; }
    });
    const E=pool.map(w=>{ const r=mctx.stats[w.id]||{mealGNum:{},mealGDen:{},mealNum:0,mealDen:0};
      const gr=rate(r.mealGNum[mg], r.mealGDen[mg]), tr=rate(r.mealNum, r.mealDen);
      const parts=[{k:'mealRate', label:'밥교대 배정률('+mgKR+')', v:DB.settings.weights.mealRate*gr}, {k:'avg', label:'평균 근무시간', v:DB.settings.weights.avgHours*avgHours(r)*0.5}];
      if(isRecruit(w)) parts.push({k:'recruit', label:'신병 보정', v:DB.settings.weights.recruitBias});
      const sc=parts.reduce((x,p)=>x+p.v,0);
      return {id:w.id, gr, tr, g:r.mealGNum[mg]||0, gd:r.mealGDen[mg]||0, t:r.mealNum||0, td:r.mealDen||0, last:r.lastMeal||'', sc, parts, avg:avgHours(r)};
    }).sort((a,b)=>(a.gr-b.gr)||(a.tr-b.tr)||(a.last<b.last?-1:a.last>b.last?1:0)||(a.sc-b.sc));
    const diff=(a,b)=> Math.abs(a.gr-b.gr)>1e-9 ? '밥교대('+mgKR+') '+b.g+'/'+b.gd+'일('+pct(b.gr)+') ('+nm(a.id)+' '+a.g+'/'+a.gd+'일)'
      : Math.abs(a.tr-b.tr)>1e-9 ? '밥교대 전체 '+b.t+'/'+b.td+'일('+pct(b.tr)+') ('+nm(a.id)+' '+a.t+'/'+a.td+'일)'
      : a.last!==b.last ? '최종 밥교대 '+md(b.last)+' ('+nm(a.id)+' '+md(a.last)+')'
      : '평균 근무시간 '+b.avg.toFixed(2)+'h/일 ('+nm(a.id)+' '+a.avg.toFixed(2)+'h/일)';
    return finishRank(out, E, diff, cur, e=>'밥교대('+mgKR+') '+e.g+'/'+e.gd+'일('+pct(e.gr)+') · 전체 '+pct(e.tr)+' · 최종 '+md(e.last),
      e=>[['밥교대 배정률('+mgKR+')', pct(e.gr)+' ('+e.g+'/'+e.gd+'일)'], ['밥교대 배정률(전체)', pct(e.tr)+' ('+e.t+'/'+e.td+'일)'], ['최종 밥교대', md(e.last)], ['종합 점수', e.sc.toFixed(3)]]);
  };
  if(key==='nextMeal' || key==='E:17:30'){
    const cur=key==='E:17:30' ? (s.fixed&&s.fixed['17:30'])||null : s.nextMealId;
    if(key==='E:17:30' && cur!==s.nextMealId && s.nextMealId && outIds.includes(s.nextMealId))
      return rule('17:30', '다음날 밥교대 '+nm(s.nextMealId)+'이(가) 오늘 외출('+outingTime(ds)+')이라 17:30·순찰은 '+nm(cur)+'이(가) 대신 섭니다.', '주간 후보 중 외출자·고정칸 근무자를 빼고 순찰 배정률과 평균 근무시간이 낮은 인원을 고릅니다.');
    if(key==='E:17:30' && cur!==s.nextMealId) return rule('17:30','다음날 밥교대('+nm(s.nextMealId)+')와 다른 인원이 편성되어 있습니다. 자동 편성 시 17:30은 다음날 밥교대 고정이므로 수동 변경 여부를 확인하십시오.');
    if(!rankOnly && !s.nextMealAuto) return rule('다음날 밥교대','[근무표 생성]에서 다음날 밥교대를 직접 지정했습니다. 다음날 밥교대는 17:30(밥교대+순찰) 근무를 수행합니다.');
    const nd=addDays(ds,1);
    const nextRoles = new Set([ctx.nextDutyId, ctx.nextSituationId, ctx.dutyId, ctx.situationId, ctx.next2DutyId, ctx.next2SituationId].filter(Boolean));
    const nctx={date:nd, workHoliday:ctx.nextWorkHoliday, dutyId:ctx.nextDutyId, situationId:ctx.nextSituationId,
      prevDutyId:ctx.dutyId, prevSituationId:ctx.situationId, nextDutyId:ctx.next2DutyId, nextSituationId:ctx.next2SituationId,
      prev2DutyId:prev?prev.dutyId||null:null, prev2SituationId:prev?prev.situationId||null:null,
      dayEx:[ctx.mealId, ...nextPrebookOff(nd, nextRoles).filter(id=> !ctx.nextOuting.includes(id))].filter(Boolean), bothEx:[], slotEx:sabbathSatSlotEx(nd), _todayMeal:ctx.mealId, _xm:[...nextMessIds, ...messIds],
      outing:ctx.nextOuting,
      stats:allStats};
    const o=mealRank(key==='E:17:30'?'17:30 (다음날 밥교대)':'다음날 밥교대', nctx, nd, cur);
    o.lines.push('다음날 밥교대는 당일 17:30(밥교대+순찰)을 서고 익일 밥교대(월~목 5h · 금 4.5h · 토·일·휴일 2h)를 전담합니다.');
    return o;
  }
  if(key==='meal'){
    if(!rankOnly && prev && prev.nextMealId && prev.nextMealId===s.mealId) return rule('밥교대', md(prev.date)+' 근무표에서 ‘다음날 밥교대’로 지정된 인원입니다. 해당 일자 17:30 칸에서 선정 이유를 확인할 수 있습니다.', '근무시간: 월~목 5h · 금 4.5h · 토·일·휴일 2h가 평균 근무시간에 포함됩니다.');
    return mealRank('밥교대', {...ctx, stats:allStats, _xm:messIds}, ds, s.mealId);
  }

  // ----- 17:00 추가 순찰 : assignPatrol 순서 -----
  const dtLabel = dayType(ds, ctx.workHoliday)==='we' ? '주말·휴일' : '평일';
  if(key==='P'){
    const out={title:'17:00 추가 순찰', who, kind:'rank', lines:[dtLabel+' 기록만 비교합니다(평일·주말 분리 집계).'], ranked:[], blocked:[]};
    const pg=mealGroup(ds, ctx.workHoliday), pgKR=pg==='weekend'?'주말·휴일':'평일';
    const a1630=(s.assign&&s.assign['16:30'])||(s.fixed&&s.fixed['16:30']), f1730=s.fixed&&s.fixed['17:30'];
    const dc=new Set(dayCandidates(ds, ctx).map(w=>w.id));
    const pool=[];
    activeWorkers().forEach(w=>{
      let why=null;
      if(w.id===a1630) why='16:30 근무자 (순찰 시간대 포함)';
      else if(w.id===f1730) why='17:30 근무자 (중복 근무 불가)';
      else if(outIds.includes(w.id)) why='외출 ('+outingTime(ds)+')';
      else if(!dc.has(w.id)) why=dayBlock(w);
      else if(slotExcluded(ctx, w.id, PATROL_SLOT)) why=unitWhy(w.id, PATROL_SLOT);
      if(why) out.blocked.push({id:w.id, reason:why}); else pool.push(w);
    });
    const E=pool.map(w=>{ const r=ctx.stats[w.id];
      const parts=[{k:'patrolRate', label:'순찰 배정률('+pgKR+')', v:DB.settings.weights.patrolRate*rate(r.patrolGNum[pg],r.patrolGDen[pg])}, {k:'avg', label:'평균 근무시간', v:DB.settings.weights.avgHours*avgHours(r)*0.4}];
      if(isRecruit(w)) parts.push({k:'recruit', label:'신병 보정', v:DB.settings.weights.recruitBias});
      const sc=parts.reduce((x,p)=>x+p.v,0);
      return {id:w.id, sc, parts, last:r.tiePatrol||'', pr:rate(r.patrolGNum[pg],r.patrolGDen[pg]), avg:avgHours(r)};
    }).sort((a,b)=>(a.sc-b.sc)||lastCmp(a,b));
    const diff=(a,b)=> Math.abs(a.sc-b.sc)>1e-9
      ? '순찰 배정률('+pgKR+') '+pct(b.pr)+' · 평균 '+b.avg.toFixed(2)+'h/일 ('+nm(a.id)+' '+pct(a.pr)+' · '+a.avg.toFixed(2)+'h/일)'
      : '최종 순찰 '+md(b.last)+' ('+nm(a.id)+' '+md(a.last)+')';
    return finishRank(out, E, diff, who, e=>'순찰 배정률('+pgKR+') '+pct(e.pr)+' · 평균 근무시간 '+e.avg.toFixed(2)+'h/일',
      e=>[['종합 점수', e.sc.toFixed(3)], ['최종 순찰', md(e.last)]]);
  }
  // 주간 후보 탈락 사유 (dayCandidates와 같은 조건)
  function dayBlock(w){
    if(inInactive(w,ds)) return '근무 대상 기간 아님 (전입 전·전역 등)';
    if(messIds.includes(w.id)) return messAllowsNight(ds) ? '당일 배식조 (주간 CCTV 열외)' : '당일 배식조 (CCTV 전체 열외)';
    if(ctx.bothEx.includes(w.id)) return exWhy(w.id,'종일 열외');
    if(ctx.dayEx.includes(w.id)) return exWhy(w.id,'주간 열외');
    const r=[[ctx.dutyId,'오늘 당직'],[ctx.situationId,'오늘 상황병'],[ctx.prevDutyId,'전날 당직'],[ctx.prevSituationId,'전날 상황병'],[ctx.mealId,'오늘 밥교대']].find(([id])=>id===w.id);
    if(r) return r[1];
    if(isNavigator(w) && dayGroup(ds,ctx.workHoliday)!=='weekend') return '운항병 (주중 고정 슬롯만 편성)';
    return '주간 후보 제외';
  }

  // ----- 주간 칸·야간 번초 : solve의 후보 조건과 정렬 -----
  if(key[0]!=='D' && key[0]!=='N') return rule(key, '배정 설명 규칙이 없는 슬롯입니다.');
  const isNight=key[0]==='N';
  const v=isNight ? {type:'night', bunchoId:Number(key.slice(2))} : {type:'day', key:key.slice(2)};
  const sl=slotsOf(v), unit=exUnitOf(v);
  const title=isNight ? v.bunchoId+'번초 ('+sl.join('·')+')' : v.key;
  const out={title, who, kind:'rank', lines:[dtLabel+' 기록만 비교합니다(평일·주말 분리 집계 · 야간 2h).'], ranked:[], blocked:[]};
  const occ={}, cnt={}, hrs={};
  todayOf=occ;
  const add=(id,slots,h)=>{ if(!id) return; occ[id]=(occ[id]||[]).concat(slots); cnt[id]=(cnt[id]||0)+1; hrs[id]=(hrs[id]||0)+h; };
  DAY_SLOTS.forEach(x=>{ if('D:'+x!==key) add((s.assign&&s.assign[x])||(s.fixed&&s.fixed[x]), [x], slotHours(x)); });
  EVENING.forEach(x=> add(s.fixed&&s.fixed[x], [x], x==='17:30'?1+DB.settings.patrolBonus:1));
  NIGHT_BUNCHO.forEach(b=>{ if('N:'+b.id!==key) add(s.night&&s.night[b.id], b.slots, NIGHT_HOURS); });
  const nightRole=[[ctx.dutyId,'오늘 당직'],[ctx.situationId,'오늘 상황병'],[ctx.prevDutyId,'전날 당직'],[ctx.prevSituationId,'전날 상황병'],
    [ctx.nextDutyId,'다음날 당직'],[ctx.nextSituationId,'다음날 상황병'],[ctx.nextMealId,'다음날 밥교대 (야간 연속 방지)']];
  const dg=ctx._dayGrp, ng=ctx._nightGrp, ngKR=ng==='holiday'?'휴일전야':'평일전야';
  const allowTodayMessNight = messAllowsNight(ds), allowNextMessNight = messAllowsNight(addDays(ds,1));
  const pool=[];
  activeWorkers().forEach(w=>{
    let why=null;
    if(!isNight){ if(!dayCandidates(ds,ctx).some(x=>x.id===w.id)) why=dayBlock(w); }
    else{
      if(inInactive(w,ds)) why='근무 대상 기간 아님 (전입 전·전역 등)';
      else if(!allowTodayMessNight && messIds.includes(w.id)) why='당일 배식조 (CCTV 전체 열외)';
      else if(!allowNextMessNight && nextMessIds.includes(w.id)) why='다음날 배식조 (당일 야간 열외)';
      else if(ctx.bothEx.includes(w.id)) why=exWhy(w.id,'종일 열외');
      else if(ctx.nightEx.includes(w.id)) why='야간 열외';
      else { const r=nightRole.find(([id])=>id===w.id); if(r) why=r[1]; }
      if(!why && isNavigator(w)) why='운항병 (야간은 금·토 사전배정만)';
      if(!why && w.id===ctx.mealId) why='당일 밥교대 (야간 인원 부족 시에만 투입)';
    }
    if(!why && slotExcluded(ctx, w.id, unit)) why=unitWhy(w.id, unit);
    if(!why && !isNight && MORNING_AFTER_NIGHT.includes(v.key) && prevNight.has(w.id)) why='전날 야간 (익일 아침 연속 금지)';
    if(!why && isNight && twoConsec.has(w.id)) why='2일 연속 야간 (3일 연속 야간 금지)';
    if(!why && isNight){ const b=NIGHT_BUNCHO.find(b=>'N:'+b.id!==key && s.night && s.night[b.id]===w.id); if(b) why='이미 당일 '+b.id+'번초 배정 (야간 1인 1번초)'; }
    if(!why && occ[w.id]){ const a=occ[w.id].find(x=>adjacent([x], sl)); if(a) why='인접 슬롯('+a+') 근무 중 (연속 근무 금지)'; }
    if(why) out.blocked.push({id:w.id, reason:why}); else pool.push(w);
  });
  const E=pool.map(w=>{
    const c=effTodayCount(w.id, cnt[w.id]);
    const o={stats:ctx.stats, todayHours:hrs, isNight, dayGrp:dg, nightGrp:ng, bunchoId:isNight?v.bunchoId:null};
    const r=ctx.stats[w.id];
    return {id:w.id, cnt:c, raw:cnt[w.id]||0, recentNight:(isNight&&prevNight.has(w.id))?1:0, fair:slotFairKey(w.id, v, ctx),
      rec:recruitOrder(w, c, isNight), parts:scoreParts(w, isNight?null:v.key, o), isRec:isRecruit(w), last:lastKey(w.id, v, ctx), ...rotKeys(w.id, ctx),
      avg:avgHours(r), gCnt:isNight?0:((r.slotGNum[dg]||{})[v.key]||0), gDen:r.groupDen[dg]||0,
      nRate:rate(r.nightGNum[ng], r.nightGDen[ng]), bCnt:isNight?(r.bunchoNum[v.bunchoId]||0):0};
  });
  const cmp = isRotationVar(v) ? (a,b)=> rotCompare(a,b)||(a.cnt-b.cnt)||(a.fair-b.fair)||(a.rec-b.rec)||(a.sc-b.sc)||lastCmp(a,b)
            : isNight ? (a,b)=> (a.recentNight-b.recentNight)||(a.cnt-b.cnt)||(a.fair-b.fair)||(a.rec-b.rec)||(a.sc-b.sc)||lastCmp(a,b)
            : (a,b)=> (a.cnt-b.cnt)||(a.fair-b.fair)||(a.rec-b.rec)||(a.sc-b.sc)||lastCmp(a,b);
  E.forEach(e=>{ e.sc=e.parts.reduce((x,p)=>x+p.v,0); });
  E.sort(cmp);
  const slotTxt=e=> v.key+' '+e.gCnt+'회/'+DAYGROUP_KR[dg]+' '+e.gDen+'일';
  const diff=(a,b)=>{
    const A=nm(a.id);
    if(isRotationVar(v) && a.rotRate!==b.rotRate) return '06:30 배정률 '+pct(b.rotRate)+' ('+A+' '+pct(a.rotRate)+') — 06:30은 배정률 낮은 순번제';
    if(isRotationVar(v) && a.rotLast!==b.rotLast) return '마지막 06:30 '+md(b.rotLast)+' ('+A+' '+md(a.rotLast)+') — 06:30은 오래된 순번';
    if(a.recentNight!==b.recentNight) return '전날 야간 (연속 야간 제한)';
    if(a.cnt!==b.cnt) return a.raw!==b.raw ? '당일 근무 '+b.raw+'회 배정됨 ('+A+' '+a.raw+'회) — 당일 근무 균등 배분'
      : '당일 근무 횟수는 같으나 신병 일 2회 기준 적용 — '+(b.isRec?nm(b.id)+'(신병)':A+'(신병)')+' 후순위';
    if(a.fair!==b.fair) return '해당 시간대 누적 배정 많음: '+slotTxt(b)+' ('+A+' '+slotTxt(a)+')';
    if(a.rec!==b.rec) return b.isRec ? '신병 일 2회 기준에 따라 3회차 배정은 후순위' : '신병 일 2회 기준에 따라 1회차 배정 우선';
    if(Math.abs(a.sc-b.sc)>1e-9) return isNight
      ? '야간 배정률('+ngKR+') '+pct(b.nRate)+' · '+v.bunchoId+'번초 '+b.bCnt+'회 · 평균 '+b.avg.toFixed(2)+'h/일 ('+A+' '+pct(a.nRate)+' · '+a.bCnt+'회 · '+a.avg.toFixed(2)+'h/일)'
      : '평균 근무시간 '+b.avg.toFixed(2)+'h/일 · '+slotTxt(b)+' ('+A+' '+a.avg.toFixed(2)+'h/일 · '+slotTxt(a)+')';
    return '해당 슬롯 최근 배정 이력: '+md(b.last)+' ('+A+' '+md(a.last)+')';
  };
  return finishRank(out, E, diff, who, e=> isNight
    ? '야간 배정률('+ngKR+') '+pct(e.nRate)+' · '+v.bunchoId+'번초 '+e.bCnt+'회 · 평균 근무시간 '+e.avg.toFixed(2)+'h/일 · 당일 타 슬롯 '+e.raw+'개'
    : (isRotationVar(v)?'06:30 배정률 '+pct(e.rotRate)+' · 마지막 '+md(e.rotLast)+' · ':'')+slotTxt(e)+' · 평균 근무시간 '+e.avg.toFixed(2)+'h/일 · 당일 타 슬롯 '+e.raw+'개',
    e=>[].concat(
      isRotationVar(v) ? [['06:30 배정률', pct(e.rotRate)], ['마지막 06:30', md(e.rotLast)]] : [],
      isNight ? [['전날 야간', e.recentNight ? '예' : '아니오']] : [],
      [['당일 근무 수'+(e.isRec?'(신병 보정)':''), String(e.cnt)], ['시간대 공정성', e.fair.toFixed(2)], ['신병 순서', String(e.rec)],
       ['종합 점수', e.sc.toFixed(3)], ['최근 수행일', md(e.last)]]));

  /* 순위 목록을 설명으로 정리 */
  function finishRank(o, E, diff, cur, metric, keys){
    // 편집 화면용 전체 순위 — keys: 정렬에 쓰는 비교 항목(위부터 차례로, 낮은 쪽이 우선), parts: 종합 점수 구성
    o.order = E.map((e,k)=>({id:e.id, rank:k+1, metric:metric(e), keys:keys?keys(e):[], parts:e.parts||[], total:e.sc}));
    const i=E.findIndex(e=>e.id===cur);
    const me=E[i];
    if(!cur){ o.lines.push('미배정: 가용 인원이 없거나 수동으로 비워둔 슬롯입니다.'); }
    else if(i<0){
      const b=o.blocked.find(x=>x.id===cur);
      o.lines.push('배정 제외 대상 인원입니다'+(b?' ('+b.reason+')':'')+' — 수동 수정 또는 인원 부족에 따른 완화 편성입니다.');
    }else{
      o.lines.push(metric(me));
      if(i===0 && E[1]) o.lines.push('차순위 후보('+nm(E[1].id)+') 대비 우선 이유: '+diff(me, E[1]));
      else if(i===0) o.lines.push('해당 슬롯 가용 인원이 단독 1명입니다.');
      else o.lines.push('우선순위 '+(i+1)+'위입니다. 상위 순번('+E.slice(0,i).map(e=>nm(e.id)).join(', ')+')은 타 슬롯 조합(연속 근무 방지 등)에서 제외되었거나 수동 변경되었습니다.');
    }
    E.forEach((e,k)=>{ if(e.id===cur) return;
      const busy = todayOf && todayOf[e.id] ? ' — 당일 '+todayOf[e.id].filter((x,j,arr)=>arr.indexOf(x)===j).join('·')+' 배정' : '';
      o.ranked.push({id:e.id, ahead:me?k<i:false, reason: me ? (k<i ? '우선순위는 앞서나 타 슬롯 조합으로 제외됨'+busy : diff(me,e)) : metric(e)});
    });
    return o;
  }
}

function prebookConflictsFor(p, s){
  const out=[];
  if(!s || s.v2) return out;   // 무효화된 과거 v2 표는 충돌 점검 제외
  const who=nameOf(p.wid);
  if(p.kind==='duty'){
    if(s.dutyId!==p.wid) out.push('사전등록 충돌: 당직 예약('+who+')과 표의 당직('+nameOf(s.dutyId)+') 불일치');
    return out;
  }
  if(p.kind==='situation'){
    if(s.situationId!==p.wid) out.push('사전등록 충돌: 상황병 예약('+who+')과 표의 상황병('+nameOf(s.situationId)+') 불일치');
    return out;
  }
  if(p.kind==='outing'){
    if(outingDayOk(s.date, s.workHoliday) && !idList(s.outing).includes(p.wid)) out.push('사전등록 충돌: 평일외출('+who+')이 표의 당일 외출에 없음');
    return out;
  }
  // 유조차 운전병(정)·대체자(부): 그날 당직/상황병 역할이면 정상 근무이므로 충돌 아님
  if(p.kind==='fueltruck' || p.kind==='fuelsub'){
    const roleIds=new Set([s.dutyId,s.situationId,s.prevDutyId,s.prevSituationId,s.nextDutyId,s.nextSituationId].filter(Boolean));
    if(roleIds.has(p.wid)) return out;
    const fk=p.kind==='fueltruck' ? fuelAllowedKey(s) : null;
    if(fk && fk.wid===p.wid && fk.key){
      const assign2={...(s.assign||{})}, night2={...(s.night||{})};
      if(fk.key[0]==='D') delete assign2[fk.key.slice(2)]; else delete night2[fk.key.slice(2)];
      s={...s, assign:assign2, night:night2};
    }
  }
  // 휴가·열외: 복귀일/주간열외는 주간만, 휴가 중·모두열외는 전 슬롯 점검
  const returning = p.kind==='vacation' && s.date===p.end;
  const fuelEnd = p.kind==='fueltruck' && fuelEndWid(s.date)===p.wid;   // 끝나는 일요일은 야간 정상 근무
  const dayOnly = p.kind==='exday' || returning || fuelEnd;
  const label = returning ? '휴가 복귀일(주간 열외)' : fuelEnd ? '유조차 운전병(일요일 주간)' : PREBOOK_KR[p.kind];
  const daySl = DAY_SLOTS.filter(sl=> (s.assign&&s.assign[sl]===p.wid)||(s.fixed&&s.fixed[sl]===p.wid));
  if(s.patrolExtra===p.wid) daySl.push('17:00순찰');
  if(daySl.length) out.push('사전등록 충돌: '+label+'('+who+')인데 주간 '+daySl.join('·')+' 배정됨');
  if(!dayOnly){
    const ev=EVENING.filter(sl=> s.fixed&&s.fixed[sl]===p.wid);
    if(ev.length) out.push('사전등록 충돌: '+label+'('+who+')인데 저녁 '+ev.join('·')+' 배정됨');
    const nb=NIGHT_BUNCHO.filter(b=> s.night&&s.night[b.id]===p.wid).map(b=>b.id+'번초');
    if(nb.length) out.push('사전등록 충돌: '+label+'('+who+')인데 야간 '+nb.join('·')+' 배정됨');
    const roles=[];
    if(s.dutyId===p.wid) roles.push('당직');
    if(s.situationId===p.wid) roles.push('상황병');
    if(s.mealId===p.wid) roles.push('밥교대');
    if(schedMessIds(s).includes(p.wid)) roles.push('배식조');
    if(roles.length) out.push('사전등록 충돌: '+label+'('+who+')인데 '+roles.join('·')+' 역할로 지정됨');
  }else if(schedMessIds(s).includes(p.wid)){
    out.push('사전등록 충돌: '+label+'('+who+')인데 배식조로 지정됨');
  }
  return out;
}

/* validateSchedule 캐시판 — 달력 렌더 등 반복 호출용. save() 시 무효화됨. */
function validateScheduleCached(s){
  const hit=_validCache.get(s.date);
  if(hit) return hit;
  const v=validateSchedule(s);
  _validCache.set(s.date, v);
  return v;
}

/* ---------- 근무표 점수 (100점) ----------
   규칙 40 · 공정성 30 · 휴식 20 · 순번 10에서 감점한다. 항목마다 최대 감점이 있어 한 가지 문제로 점수가 바닥나지 않는다.
   표시용 — 배정에는 쓰지 않는다. 감점 항목 {cat, pt, text, sub, go}: go는 화면 바로가기({id} 그 사람 칸 · {key} 그 칸). */
const SCORE_CATS = [{k:'rule',l:'규칙',max:40},{k:'fair',l:'공정성',max:30},{k:'rest',l:'휴식',max:20},{k:'rot',l:'순번',max:10}];
function scoreGrade(v){ return v>=90?{l:'매우 좋음',c:'ok'} : v>=80?{l:'좋음',c:'duty'} : v>=65?{l:'보통',c:'warn'} : {l:'점검 필요',c:'err'}; }
function scoreSchedule(s, nb){
  if(!s || s.v2) return null;
  const ds=s.date, D=[], assign=s.assign||{}, fixed=s.fixed||{}, night=s.night||{};
  const r1=x=>Math.round(x*10)/10;
  const add=(cat,pt,text,sub,go)=>{ pt=Math.round(pt); if(pt>0) D.push({cat, pt, text, sub:sub||'', go:go||null}); };
  const names=activeWorkers().slice().sort((a,b)=>b.name.length-a.name.length);
  const whoIn=m=>{ const w=names.find(x=>m.includes(x.name)); return w ? {id:w.id} : null; };
  // 규칙 — 미배정 칸 · 검증 위반
  const empty=[...DAY_SLOTS.filter(sl=>!(assign[sl]||fixed[sl])).map(sl=>({t:sl, key:'D:'+sl})),
               ...NIGHT_BUNCHO.filter(b=>!night[b.id]).map(b=>({t:b.id+'번초', key:'N:'+b.id}))];
  if(empty.length) add('rule', 8*empty.length, '미배정 '+empty.length+'칸', empty.map(e=>e.t).join(' · '), {key:empty[0].key});
  validateSchedule(s, nb).forEach(m=>{
    if(/야간 3일 연속/.test(m)) add('rule',10,m,'야간 3연속',whoIn(m));
    else if(/야간 연속\(/.test(m)) add('rule',5,m,'야간 2연속',whoIn(m));
    else if(/이틀 연속 배정/.test(m)) add('rot',3,m,'배식조 이틀 연속',whoIn(m));
    else if(/미배정/.test(m)) add('rule',8,m,'미배정');
    else if(/우려/.test(m)) add('rule',3,m,'주의',whoIn(m));
    else add('rule',10,m,'규칙 위반',whoIn(m));
  });
  // 공정성 — 평소 많이 선 사람의 추가 배정 · 오늘 근무시간 편차 · 시간대 배정률이 높은 인원 배정
  const ty=dayType(ds, s.workHoliday), st=buildStats(ds, null, false, ty), h=schedHoursByWorker(s);
  const nPrev=Object.keys(DB.schedules).filter(d=> d<ds && d>=countFromDate() && !DB.schedules[d].v2 && dayType(d, DB.schedules[d].workHoliday)===ty).length;
  const minD=Math.max(1, Math.min(7, Math.ceil(nPrev*0.25)));
  const roleIds=new Set([s.dutyId, s.situationId, s.prevDutyId, s.prevSituationId, s.mealId, ...schedMessIds(s)].filter(Boolean));
  const pool=activeWorkers().filter(w=> !roleIds.has(w.id) && presentOn(w, ds, s) && !isRecruit(w) && !isNavigator(w) && st[w.id] && st[w.id].denom>=minD);
  if(pool.length>=3){
    const avg=w=>avgHours(st[w.id]), hv=w=>h[w.id]||0;
    const mean=pool.reduce((a,w)=>a+avg(w),0)/pool.length, hbar=pool.reduce((a,w)=>a+hv(w),0)/pool.length;
    const over=pool.map(w=>({w, d:avg(w)-mean, x:hv(w)-hbar})).filter(o=>o.d>0.2 && o.x>0.5).sort((a,b)=>b.d*b.x-a.d*a.x);
    if(over.length){
      const top=over[0], under=pool.filter(w=>avg(w)-mean<-0.2 && hv(w)<hbar).sort((a,b)=>hv(a)-hv(b)||avg(a)-avg(b)).slice(0,2);
      const uh=[...new Set(under.map(w=>r1(hv(w))))];
      add('fair', Math.min(12, over.reduce((a,o)=>a+o.d*o.x,0)*3),
        '평소 많이 선 '+top.w.name+'(+'+top.d.toFixed(2)+'h) — 오늘 '+r1(hv(top.w))+'h 배정',
        under.length ? '평균보다 덜 선 '+under.map(w=>w.name).join('·')+' — '+uh.join('~')+'h 배정' : '', {id:top.w.id});
    }
    const hs=pool.map(hv), mx=Math.max(...hs), mn=Math.min(...hs);
    if(mx-mn>2) add('fair', Math.min(10,(mx-mn-2)*3), '오늘 근무시간 편차 '+r1(mx-mn)+'h ('+r1(mn)+'h~'+r1(mx)+'h)',
      '배정 가능 인원 '+pool.length+'명 기준 · 2h 이하면 감점 없음', {id:pool[hs.indexOf(mx)].id});
  }
  const late=[];
  DAY_SLOTS.forEach(sl=>{ const cur=assign[sl]; if(!cur || sl==='06:30') return;
    try{ const o=explainAssignment(s,'D:'+sl,{rank:true}).order||[], i=o.findIndex(e=>e.id===cur); if(i>=3) late.push({sl, cur, i}); }catch(e){} });
  if(late.length) add('fair', Math.min(6, late.length), '시간대 배정률 높은 인원 배정 '+late.length+'칸',
    late.map(x=>x.sl+' '+nameOf(x.cur)+'('+(x.i+1)+'순위)').join(' · '), {key:'D:'+late[0].sl});
  // 휴식 — 하루 3회 이상 투입 · 야간 다음날 이른 주간 · 밥교대 야간 투입
  const cnt={}, inc=id=>{ if(id) cnt[id]=(cnt[id]||0)+1; };
  DAY_SLOTS.forEach(sl=>inc(assign[sl]||fixed[sl])); EVENING.forEach(sl=>inc(fixed[sl])); NIGHT_BUNCHO.forEach(b=>inc(night[b.id]));
  const many=Object.keys(cnt).filter(id=>cnt[id]>=3);
  if(many.length) add('rest', 2*many.length, '하루 3회 이상 투입 '+many.length+'명', many.map(id=>nameOf(id)+' '+cnt[id]+'회').join(', '), {id:many[0]});
  const prev=prevV1Sched(ds), pn=new Set(prev && prev.night ? Object.values(prev.night).filter(Boolean) : []);
  ['09:30','10:30'].forEach(sl=>{ const id=assign[sl]; if(id && pn.has(id)) add('rest',2,'야간 다음날 이른 주간 — '+nameOf(id)+' ('+sl+')','전날 야간 근무 후 '+sl+' 배정',{key:'D:'+sl}); });
  if(s.mealId && NIGHT_BUNCHO.some(b=>night[b.id]===s.mealId)) add('rest',4,'밥교대 야간 투입 — '+nameOf(s.mealId),'야간 후보 부족으로 밥교대 인원이 야간에 배정됨',{id:s.mealId});
  // 순번 — 06:30 순번 · 밥교대 7일 간격 (배식조 이틀 연속은 위 검증에서)
  const c0630=assign['06:30'];
  if(c0630) try{
    const o=explainAssignment(s,'D:06:30',{rank:true}).order||[];
    if(o.length && o[0].id!==c0630){
      const p=(o[0].keys.find(k=>k[0]==='06:30 배정률')||[])[1]||'—';
      add('rot',3,'06:30 순번 1순위 건너뜀','1순위 '+nameOf(o[0].id)+'(06:30 배정률 '+p+') 대신 '+nameOf(c0630)+' 배정',{key:'D:06:30'});
    }
  }catch(e){}
  if(s.mealId){ const near=recentMeals(ds).get(s.mealId);
    if(near) add('rot',5,'밥교대 7일 간격 미달 — '+nameOf(s.mealId), Number(near.slice(5,7))+'/'+Number(near.slice(8))+'에도 밥교대',{id:s.mealId}); }
  const cats=SCORE_CATS.map(c=>{ const lost=Math.min(c.max, D.filter(d=>d.cat===c.k).reduce((a,d)=>a+d.pt,0)); return {...c, lost, val:c.max-lost}; });
  const total=cats.reduce((a,c)=>a+c.val,0);
  return {total, grade:scoreGrade(total), cats, items:D.sort((a,b)=>b.pt-a.pt), tier:s.tier};
}
const _scoreCache = new Map();
function scoreScheduleCached(s){
  if(!s || s.v2) return null;
  const hit=_scoreCache.get(s.date); if(hit && hit.s===s) return hit.r;
  const r=scoreSchedule(s); _scoreCache.set(s.date, {s, r}); return r;
}

/* ---------- 일괄 생성용 입력 빌더 ----------
   [근무표 생성] 탭이 화면에서 채우는 값(사전등록·휴무일·전날 이전)을 헤드리스로 동일하게 구성 */
function autoInputFor(ds){
  const prev=prevV1Sched(ds);
  const pb=prebookOn(ds), pbNext=prebookOn(addDays(ds,1)), pbNext2=prebookOn(addDays(ds,2));
  const pbPick=(arr,kind)=>{ const e=arr.find(p=>p.kind===kind); return e?e.wid:null; };
  const out = {
    date:ds,
    workHoliday: dayGroup(ds,false)==='weekend' || isHolidayDate(ds),
    nextWorkHoliday: dayGroup(addDays(ds,1),false)==='weekend' || isHolidayDate(addDays(ds,1)),
    dutyId: pbPick(pb,'duty') || (prev?prev.nextDutyId:null) || null,
    situationId: pbPick(pb,'situation') || (prev?prev.nextSituationId:null) || null,
    nextDutyId: pbPick(pbNext,'duty')||null,
    nextSituationId: pbPick(pbNext,'situation')||null,
    next2DutyId: pbPick(pbNext2,'duty')||null,
    next2SituationId: pbPick(pbNext2,'situation')||null,
    nextMealId: '',                                   // 자동 배정
    mealId: (prev?prev.nextMealId:null) || null,
    prevDutyId: prev?prev.dutyId:null, prevSituationId: prev?prev.situationId:null,
    // 휴가 마지막날(복귀일)은 주간만 열외 — [근무표 생성] 탭과 동일 규칙
    dayEx: pb.filter(p=> p.kind==='exday' || (p.kind==='vacation' && ds===p.end)).map(p=>p.wid),
    nightEx: [],
    bothEx: pb.filter(p=> p.kind==='exboth' || (p.kind==='vacation' && ds<p.end)).map(p=>p.wid),
  };
  return applyFuelTruckEx(ds, out, pb);
}
/* 유조차 운전병(정)·대체자(부)를 그날 전체 열외에 추가한다.
   정 운전병은 '전 주 일요일 야간 ~ 그 주 일요일 주간': 시작 전날(일요일)은 야간 열외(nightEx),
   끝나는 일요일은 주간 열외(dayEx — 야간은 일반 근무 후보, 분모 제외·야간만 분자). 2주 연속이면 가운데 일요일은 전체 열외.
   단 그날 당직/상황병 역할이 걸려 있으면(전날·다음날 역할 포함) 부 운전병이 유조차를 맡으므로
   본인은 그 역할 근무를 그대로 서야 한다 → 열외에서 뺀다. */
function applyFuelTruckEx(ds, out, pb){
  const fuelIds = (pb||prebookOn(ds)).filter(p=> p.kind==='fueltruck' || p.kind==='fuelsub').map(p=>p.wid);
  const next = fuelTruckNext(ds);
  if(!fuelIds.length && !next) return out;
  const roleIds = new Set([out.dutyId, out.situationId, out.prevDutyId, out.prevSituationId,
                           out.nextDutyId, out.nextSituationId].filter(Boolean));
  const endW = fuelEndWid(ds);
  const add = fuelIds.filter(id=> !roleIds.has(id));
  out.bothEx = [...new Set((out.bothEx||[]).concat(add.filter(id=> id!==endW)))];
  if(endW && add.includes(endW)) out.dayEx = [...new Set((out.dayEx||[]).concat(endW))];
  if(next && !roleIds.has(next.wid) && !out.bothEx.includes(next.wid))
    out.nightEx = [...new Set((out.nightEx||[]).concat(next.wid))];
  return out;
}

/* 근무자가 등장하는 생성된 표 날짜 수 — 삭제 전 '보관 권장' 안내용 */
function scheduleRefCount(wid){
  return Object.values(DB.schedules).filter(s=>
    [s.dutyId,s.situationId,s.mealId,s.patrolExtra,s.nextDutyId,s.nextSituationId,s.nextMealId,s.prevDutyId,s.prevSituationId,s.xmessId,s.nextXmessId,
     ...Object.values(s.gate||{}), ...(s.messIds||[]), ...(s.nextMessIds||[])].includes(wid)
    || Object.values(s.assign||{}).includes(wid)
    || Object.values(s.night||{}).includes(wid)
    || Object.values(s.fixed||{}).includes(wid)
  ).length;
}

/* ---------- 전역 탭: 남은 근무 예상 · 근무 잔디 (표시용, 배정과 무관) ---------- */
/* 그날 그 사람이 일정(휴가·열외·유조차·배식조 등)으로 빠지는가 — 당직/상황병 예약은 근무라 제외 */
function offByPrebook(wid, ds){ return prebookOn(ds).some(p=> p.wid===wid && p.kind!=='duty' && p.kind!=='situation' && p.kind!=='sitday'); }
/* 표 한 장에서 그 사람의 근무 요약 */
function dayWork(s, wid){
  return { h: schedHoursByWorker(s)[wid]||0,
    nights: NIGHT_BUNCHO.filter(b=> s.night && s.night[b.id]===wid).length,
    rot: s.assign && s.assign['06:30']===wid ? 1 : 0,
    meal: (s.mealId===wid || Object.values(s.gate||{}).includes(wid)) ? 1 : 0 };
}
/* 근무 잔디 — from~to 각 날짜의 상태와 그 사람 근무(표 날짜 기준).
   state: work(근무 있음) · zero(근무 없음) · off(휴가·열외 등) · none(지난 날인데 표 없음) · future(앞으로, 표 없음) */
function workHeatmap(wid, from, to, today){
  const w=W(wid), days={}, slotCnt={};
  const sum={recDays:0, h:0, nights:0, rot:0, meals:0};
  for(let d=from; d<=to; d=addDays(d,1)){
    const s=DB.schedules[d];
    let e;
    if(!s) e={state: d>=today ? 'future' : (offByPrebook(wid,d)?'off':'none'), h:0, nights:0};
    else if(!presentOn(w,d,s)) e={state:'off', h:0, nights:0};
    else{
      const x=dayWork(s,wid);
      e={state: x.h>0 ? 'work' : 'zero', h:x.h, nights:x.nights, gen: d>=today};
      if(d<today){ sum.recDays++; sum.h+=x.h; sum.nights+=x.nights; sum.rot+=x.rot; sum.meals+=x.meal;
        DAY_SLOTS.forEach(sl=>{ if((s.assign&&s.assign[sl]===wid)||(s.fixed&&s.fixed[sl]===wid)) slotCnt[sl]=(slotCnt[sl]||0)+1; }); }
    }
    days[d]=e;
  }
  const top=Object.entries(slotCnt).sort((a,b)=>b[1]-a[1])[0];
  sum.topSlot = top ? {slot:top[0], n:top[1]} : null;
  return {days, sum};
}

/* ============================================================
   열람용 과거(v2) 근무표 — v9.5.0에서 새 체계(v2)를 폐지했다. 그때 만든 표(s.v2)는 지우지 않고
   달력·근무표에서 보기만 하므로, 화면 표시(근무시간·면제·칸 표시)에 필요한 것만 남긴다.
   ============================================================ */
/* 위병조장 근무시간 — 월~목 A 5.5h·B 6h, 금 A 4.5h·B 5.5h, 주말·휴일 H 2h (예전 표의 C는 B와 같음) */
const GATE_HOURS = {A:5.5, B:6, C:6, H:2};
const GATE_HOURS_FRI = {A:4.5, B:5.5, C:5.5, H:2};
function v2GateHours(k, ds){ return (dow(ds)===5 ? GATE_HOURS_FRI : GATE_HOURS)[k]; }
/* v2 주간 상황병 고정 CCTV — 월~목 14:30, 금 13:30 */
function v2DaySitSlot(ds){ return dow(ds)===5 ? '13:30' : '14:30'; }
/* 개인정비시간(폰 사용 시간)과 겹치는 CCTV 시간 — 평일만. P = 17:00 추가 순찰 */
function pHoursMap(ds, workHoliday){
  if(dayGroup(ds, workHoliday)==='weekend') return {};
  return dow(ds)===5 ? {'15:30':0.5,'16:30':1,'17:30':1.5,'18:30':1,'19:30':1,'20:30':0.5,P:0.5}
                     : {'17:30':1,'18:30':1,'19:30':1,'20:30':0.5};
}
/* 그 표에서 CCTV 전부 면제되는 사람 — 당일 상황병, 전날 상황병(전환 당일은 전날 당직하사도) */
function v2Exempt(s){ return [s.situationId, s.prevSituationId, s.prevDutyId].filter(Boolean); }
function dayDiff(a, b){ return Math.round((new Date(b+'T00:00:00') - new Date(a+'T00:00:00'))/86400000); }
/* 배식조 3구분: 토 / 일·휴일 / 평일 */
function messGroup(ds, workHoliday){ const d=dow(ds); return d===6 ? 'sat' : (d===0 || workHoliday) ? 'sun' : 'weekday'; }

/* ---------- 야간 후보 (근무표 화면 · 사람별 근무 시간 아래) ----------
   그 표의 야간 번초에 들어갈 수 있는 사람을 엔진이 투입하는 순서(티어)대로 나눈다.
   반환 {tiers:[{key, label, desc, list:[{id, on, note, nights, last}]}], blocked:[{id, reason}], need}
   on: 오늘 이미 선 번초 번호(없으면 0). 같은 티어 안에서는 야간 배정률이 낮은 순 → 마지막 야간이 오래된 순 */
function nightPool(s){
  const ds=s.date, prev=prevV1Sched(ds), prev2=prev2V1Sched(ds);
  const pn=new Set(prev&&prev.night ? Object.values(prev.night).filter(Boolean) : []);
  const p2=new Set(prev2&&prev2.night ? Object.values(prev2.night).filter(Boolean) : []);
  const night=s.night||{}, onB=id=>{ const b=NIGHT_BUNCHO.find(x=>night[x.id]===id); return b ? b.id : 0; };
  const fuel=fuelAllowedKey(s), fuelNight=fuel && fuel.key && fuel.key[0]==='N' ? fuel.wid : null;
  const stats = buildStats(ds, null, false, dayType(ds, s.workHoliday));
  const blocked=[], put={};
  const tierDefs = [['ok','정상','야간 우선 후보'],['c2','이틀 연속','전날 야간자 — 후보가 모자랄 때'],['c3','3일 연속','그저께·어제 야간자 — 최후'],['meal','밥교대','당일 밥교대 — 야간이 비었을 때만']];
  tierDefs.forEach(([k])=>{ put[k]=[]; });
  const x=xmessEx(s), roles=[s.prevDutyId,s.dutyId,s.nextDutyId,s.prevSituationId,s.situationId,s.nextSituationId];
  const messIds=schedMessIds(s), nextMessIds=schedNextMessIds(s);
  const allowMessNight=messAllowsNight(ds), allowNextMessNight=messAllowsNight(addDays(ds,1));
  const why = id=>{
    const w=W(id);
    if(roles.includes(id)) return id===s.nextDutyId||id===s.nextSituationId ? '다음날 당직·상황병' : id===s.dutyId||id===s.situationId ? '당일 당직·상황병' : '전날 당직·상황병';
    if(id===s.nextMealId) return '다음날 밥교대';
    if(!allowMessNight && messIds.includes(id)) return '당일 배식조';
    if(!allowNextMessNight && nextMessIds.includes(id)) return '다음날 배식조';
    if(w && isNavigator(w) && !onB(id)) return '운항병(지정 야간만)';
    if(x.bothEx.includes(id) && id!==fuelNight) return '전체 열외';
    if(x.nightEx.includes(id)) return '야간 열외';
    return null;
  };
  const ws=activeWorkers().filter(w=> !inInactive(w, ds) && (!Array.isArray(s.activeIds) || s.activeIds.includes(w.id)));
  ws.forEach(w=>{
    const id=w.id, r=why(id), b=onB(id);
    if(r && !b){ blocked.push({id, reason:r}); return; }
    const exN=NIGHT_BUNCHO.filter(x=>slotExcluded(s, id, 'N'+x.id)).map(x=>x.id);
    if(exN.length===4 && !b){ blocked.push({id, reason:'번초 전부 시간대 열외'}); return; }
    const st=stats[id]||{nightNum:0,nightDen:0,tieNight:{}};
    const last=Object.values(st.tieNight||{}).filter(Boolean).sort().pop()||'';
    const e={id, on:b, nights:st.nightNum||0, rate: st.nightDen ? st.nightNum/st.nightDen : 0, last,
             note: [r ? r+' (직접 지정)' : '', exN.length ? exN.join('·')+'번초 열외' : ''].filter(Boolean).join(' · ')};
    const k = pn.has(id) ? (p2.has(id) ? 'c3' : 'c2') : id===s.mealId ? 'meal' : 'ok';
    put[k].push(e);
  });
  const cmp=(a,b)=> (a.rate-b.rate) || (a.last<b.last?-1:a.last>b.last?1:0);
  return {need:NIGHT_BUNCHO.length, blocked,
    tiers: tierDefs.map(([key,label,desc])=>({key, label, desc, list:put[key].sort(cmp)}))};
}

/* ---------- 밥교대 예상 순번 ----------
   from부터 n일. 이미 만든 유효 근무표는 그 표의 값(확정), 마지막 표의 '다음날' 몫도 확정,
   그 뒤는 지금 등록된 휴가·일정으로 근무표를 미리 만들어 본 결과(예상) — 실제 DB는 건드리지 않는다.
   반환 [{date, list:[{k:'meal', id}], state:'fixed'|'next'|'guess'|'none'}] */
function mealForecast(from, n){
  const pick = s => [{k:'meal', id:s.mealId||null}];
  const L=latestSchedDate(), out=[], end=addDays(from, n-1);
  if(!L) return out;
  const real=DB; let sim=false;
  try{
    const gen=[]; for(let d=addDays(L,1); d<=end && gen.length<21; d=addDays(d,1)) gen.push(d);
    if(gen.length && dayDiff(L, end) <= 21){
      DB=JSON.parse(JSON.stringify(real)); invalidateStats(); sim=true;
      gen.forEach(d=>{ DB.schedules[d] = generateDay(autoInputFor(d)); invalidateStats(); });
    }
    for(let i=0;i<n;i++){
      const ds=addDays(from,i), s=DB.schedules[ds];
      if(!s || s.v2){ out.push({date:ds, list:[], state:'none'}); continue; }
      const orig = real.schedules[ds];
      // 마지막 표가 열람용 v2 표면 그 표의 '다음날' 몫은 이어받지 않으므로 확정이 아니라 예상
      const state = (orig && !orig.v2) ? 'fixed' : (ds===addDays(L,1) && !real.schedules[L].v2) ? 'next' : 'guess';
      out.push({date:ds, list:pick(s), state});
    }
  } finally {
    if(sim){ DB=real; invalidateStats(); }
  }
  return out;
}


/* ---------- Node(테스트) 내보내기 ---------- */
if(typeof module!=='undefined' && module.exports){
  module.exports = {
    // 상태 주입
    setDB(db){ DB = db; invalidateStats(); },
    getDB(){ return DB; },
    // 상수
    DAY_SLOTS, EVENING, NIGHT_BUNCHO, SLOT_ORDER, MORNING_AFTER_NIGHT, FUEL_DAY_SLOTS, STORE_KEY,
    EX_BANDS, EX_UNITS, MEAL_WORK_SLOTS, PATROL_SLOT, normSlotEx, slotExcluded,
    DEFAULT_WEIGHTS, DEFAULT_SETTINGS, PREBOOK_KINDS, PREBOOK_KR, KR_HOLIDAYS,
    NIGHT_HOURS, MESS_2H_SINCE, messAllowsNight, mealHours, messHours, dayType, schedMessIds, schedNextMessIds, prevV1Sched, prev2V1Sched,
    // 정규화/마이그레이션
    migrate, normWorker, normPrebook, normSched,
    // 날짜/그룹
    pad, todayStr, addDays, dow, dayGroup, nightGroup, mealGroup, latestSchedDate,
    holidayName, isHolidayDate, prebookOn, sabbathSatSlotEx, OUTING_EVE, outingDayOk, outingDaySlots, outingTime, outingSlotsText, prebookOutingIds, RELIGION_SLOT, religionDayOk, idList, pick1730Sub, sabbathOff, SABBATH_SAT_SLOTS, weekMonday, fuelTruckOn, fuelTruckNext, fuelEndWid, fuelEndOf, fuelAllowedOn, fuelAllowedKey,
    // 근무자
    W, nameOf, isRecruit, isNavigator, isVeteran, activeNavigator, navFixedDaySlots, navNightBalance,
    activeWorkers, inInactive, presentOn, scheduleRefCount,
    // 통계
    buildStats, invalidateStats, slotHours, schedHoursByWorker, schedHoursSplit, countFromDate, SCORE_CATS, scoreGrade, scoreSchedule, scoreScheduleCached, dischargeDate, serviceProgress, rate, avgHours, stdev, cv, gini, shrunkRate, scaledCnt,
    // 배정
    generateDay, nightPool, mealForecast, messGroup, V2_ROLE_KEYS, v2DaySitSlot, v2GateHours, pHoursMap, GATE_HOURS, GATE_HOURS_FRI,
    autoInputFor, assignMeal, mealCandidates, dayCandidates, nightCandidates, patrolCandidates, score, scoreParts, messRank, nextPrebookOff,
    // 검증
    validateSchedule, validateScheduleCached, prebookConflictsFor, repairRoleChange, repairKeyLabel, linkedRoleChanges, sitFixSlotOf,
    SCHED_KEYS, schedKeyGet, schedKeySet, explainAssignment, workHeatmap, dayWork, offByPrebook, isXmessDay, xmessRank, xmessCandidates, xmessEx,
    OFFICER_ROLES, normOfficers,
    realDateOf, personalKeys, keyTimes, personalItems, holderAt, cctvNeighbor, personalSnap, diffPersonal, ackPersonal, rollPersonal
  };
}
