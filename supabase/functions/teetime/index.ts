// 빈 티타임 조회 서버 (Supabase Edge Function, 한국 리전에서 실행)
// 앱에서 골프장을 고르는 순간 GET ?course=<이름>&home=<홈페이지> 로 호출됩니다.
//
// 골프장 홈페이지가 쓰는 예약 프로그램(솔루션)을 자동으로 알아내서 그에 맞는 읽기 함수로 빈 시간을 가져옵니다.
//  - aspnet : /Reservation/Reservation.aspx 달력형 (파인리조트 등) — 로그인 없이 보이는 빈 시간만
//  - asmx   : /Booking/GolfCalendar.aspx 달력형 (푸른솔GC 장성 등)
// 알아낸 방식과 가져온 시간은 teetime_cache 표에 잠시 보관해서 골프장 사이트에 요청을 자주 보내지 않습니다.
// 예약은 절대 하지 않습니다. 읽기만 합니다.

import { createClient } from "jsr:@supabase/supabase-js@2";

type Slot = { date: string; time: string; course?: string; part?: string; fee?: number; players?: number };
type Kind = "aspnet" | "asmx" | "none" | "login";
type Found = { kind: Kind; origin: string; page?: string; golfgbn?: string };

const SLOT_TTL = 10 * 60e3;          // 빈 시간 보관 10분
const DETECT_TTL = 24 * 3600e3;      // 방식 판별 결과 보관 하루
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const CORS = {
  "Access-Control-Allow-Origin": "https://danielhennykwon.github.io",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

const ymd = (d: Date) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 시간 기준 날짜
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (h: string) => h.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const unesc = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
async function cacheGet(key: string, ttl: number) {
  const { data } = await db.from("teetime_cache").select("value, saved_at").eq("key", key).maybeSingle();
  return data && Date.now() - new Date(data.saved_at).getTime() < ttl ? data.value : null;
}
async function cachePut(key: string, value: unknown) {
  await db.from("teetime_cache").upsert({ key, value, saved_at: new Date().toISOString() });
}

/* 쿠키를 기억하는 간단한 브라우저 */
class Browser {
  jar = new Map<string, string>();
  async go(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("User-Agent", UA); headers.set("Accept-Language", "ko-KR,ko;q=0.9");
    if (this.jar.size) headers.set("Cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const r = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(15000) });
    for (const c of r.headers.getSetCookie?.() ?? []) { const [kv] = c.split(";"); const i = kv.indexOf("="); if (i > 0) this.jar.set(kv.slice(0, i).trim(), kv.slice(i + 1)); }
    const buf = new Uint8Array(await r.arrayBuffer());
    const cs = (r.headers.get("content-type") ?? "").match(/charset=([\w-]+)/i)?.[1]?.toLowerCase() ?? "utf-8";
    let body: string; try { body = new TextDecoder(cs === "ks_c_5601-1987" ? "euc-kr" : cs).decode(buf); } catch { body = new TextDecoder().decode(buf); }
    return { url: r.url, status: r.status, body };
  }
}

/* 표의 한 줄(<tr>)에서 시간·코스·부·인원·요금 뽑기 (예약 프로그램마다 칸 순서가 조금씩 달라 내용으로 판단) */
function rowsToSlots(html: string, date: string): Slot[] {
  const out: Slot[] = [];
  for (const tr of html.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => text(m[1]));
    // 한 칸에 여러 시간이 묶인 표(예: 다이아몬드CC "16:30 정상가 90,000 18홀 16:45 …")는 시간마다 나눔
    const multi = cells.find((c) => (c.match(/\b\d{1,2}:\d{2}\b/g) ?? []).length > 1 || /^\d{1,2}:\d{2} .*(정상가|\d+홀)/.test(c));
    if (multi) {
      for (const seg of multi.split(/(?=\b\d{1,2}:\d{2}\b)/)) {
        const m = seg.match(/^(\d{1,2}):(\d{2})/); if (!m) continue;
        const s: Slot = { date, time: m[1].padStart(2, "0") + ":" + m[2] };
        const fee = seg.match(/([\d,]{5,})\s*원?/); if (fee) s.fee = Math.round(+fee[1].replace(/[^\d]/g, "") / 1000) / 10;
        if (/셀프|노캐디/.test(seg)) s.course = "노캐디";
        out.push(s);
      }
      continue;
    }
    const ti = cells.findIndex((c) => /^\d{1,2}:\d{2}/.test(c));
    if (ti < 0) continue;
    const t = cells[ti].match(/(\d{1,2}):(\d{2})/)!;
    const s: Slot = { date, time: t[1].padStart(2, "0") + ":" + t[2] };
    const part = cells.join(" ").match(/\((\d)부\)|(\d)부/); if (part) s.part = (part[1] || part[2]) + "부";
    const course = cells.find((c, i) => i !== ti && /[가-힣A-Za-z]/.test(c) && !/홀$|^\d+홀|원$|로그인|예약|^ⓒ|부\)?$/.test(c));
    if (course) s.course = course.replace(/\s*\(\d+홀\)/, "");
    const fee = cells.find((c) => /^[\d,]{5,}\s*원?$/.test(c));
    if (fee) s.fee = Math.round(+fee.replace(/[^\d]/g, "") / 1000) / 10; // 만원 단위
    const ppl = cells.find((c, i) => i !== ti && /^[1-4]$/.test(c)); if (ppl) s.players = +ppl;
    out.push(s);
  }
  return out;
}

/* 방식 1: /Reservation/Reservation.aspx (ASP.NET UpdatePanel 달력) */
async function readAspnet(f: Found, dates: Set<string>): Promise<Slot[]> {
  const b = new Browser(), page = f.page ?? f.origin + "/Reservation/Reservation.aspx";
  let first = await b.go(page);
  if (/login/i.test(new URL(first.url).pathname)) throw new Error("LOGIN");
  const hidden: Record<string, string> = {};
  for (const m of first.body.matchAll(/<input type="hidden" name="(__[A-Z]+)" id="[^"]*" value="([^"]*)"/g)) hidden[m[1]] = unesc(m[2]);
  const sm = first.body.match(/PageRequestManager\._initialize\('([^']+)', *'[^']+', *\['t([^']+)'[^\]]*\], *\['([^']+)'/);
  const argName = first.body.match(/name="([^"]*htbArgs)"/)?.[1];
  if (!sm || !argName) throw new Error("이 골프장 예약 화면 구조가 달라 읽지 못했습니다");
  const [, scriptMgr, panel, button] = sm;
  const post = async (arg: string) => {
    const form = new URLSearchParams({ ...hidden, [scriptMgr]: `${panel}|${button}`, __EVENTTARGET: button, __EVENTARGUMENT: "", [argName]: arg, __ASYNCPOST: "true" });
    const r = await b.go(page, { method: "POST", body: form, headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8", "X-MicrosoftAjax": "Delta=true", "X-Requested-With": "XMLHttpRequest", Referer: page } });
    // 응답의 새 __VIEWSTATE 등을 다음 요청에 사용
    for (const m of r.body.matchAll(/\|hiddenField\|(__[A-Z]+)\|([^|]*)\|/g)) hidden[m[1]] = m[2];
    return r.body;
  };
  // 달력에서 예약 가능한 날짜와 그 날짜를 여는 인자 모으기
  const lists = new Map<string, string>();
  const collect = (h: string) => { for (const m of h.matchAll(/Update\('(LIST\|[^|']*\|(\d{4}-\d{2}-\d{2})\|[^|']*\|[^|']*\|\|[^']*)'\)/g)) if (!lists.has(m[2])) lists.set(m[2], m[1]); };
  collect(first.body);
  const lastDate = [...dates].sort().at(-1)!;
  const nextMonth = first.body.match(/Update\('(CALENDAR\|(\d{4}-\d{2})-01\|[^']*)'\)/g)?.map((x) => x.slice(8, -2)).find((a) => a.split("|")[1].slice(0, 7) === lastDate.slice(0, 7));
  if (nextMonth && ![...lists.keys()].some((d) => d.slice(0, 7) === lastDate.slice(0, 7))) { await sleep(400); collect(await post(nextMonth)); }
  const slots: Slot[] = [];
  for (const d of [...dates].sort()) {
    const arg = lists.get(d); if (!arg) continue;
    await sleep(400);
    const body = await post(arg);
    slots.push(...rowsToSlots(body.slice(body.indexOf("<tbody")), d));
  }
  return slots;
}

/* 방식 2: /Booking/GolfCalendar.aspx + /_AJAX/reservation/services.asmx */
async function readAsmx(f: Found, dates: Set<string>): Promise<Slot[]> {
  const b = new Browser(), ref = f.origin + "/Booking/GolfCalendar.aspx";
  const call = async (fn: string, data: unknown) => {
    const r = await b.go(`${f.origin}/_AJAX/reservation/services.asmx/${fn}`, { method: "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json; charset=utf-8", "X-Requested-With": "XMLHttpRequest", Referer: ref } });
    return JSON.parse(JSON.parse(r.body).d);
  };
  const open = new Set<string>();
  let cal = await call("GetGolfCalendar_New", { p_golfgbn: f.golfgbn, p_date: [...dates].sort()[0], p_chgdate: "", p_type: "1" });
  for (const m of String(cal.html1 + cal.html2).matchAll(/title='[^']*총 (\d+)팀' data-dt='(\d{4}-\d{2}-\d{2})'/g)) if (+m[1] > 0) open.add(m[2]);
  const slots: Slot[] = [];
  for (const d of [...dates].sort()) {
    if (!open.has(d)) continue;
    await sleep(400);
    const r = await call("GetGolfTimeList", { p_golfgbn: f.golfgbn, p_date: d, p_cos: "", p_rtype: "" });
    if (r.code == 0) slots.push(...rowsToSlots(r.html, d));
  }
  return slots;
}

/* 홈페이지 주소로 예약 방식 알아내기 */
const trace: string[] = [];  // 판별 과정 기록 (?debug=1 일 때만 응답에 포함)
async function detect(home: string): Promise<Found> {
  const origin = new URL(home).origin;
  const b = new Browser();
  // 1) 홈페이지에 있는 예약 링크를 먼저 따라가고, 2) 흔한 예약 주소를 차례로 시도
  const tries = new Set<string>();
  for (const start of new Set([home, origin + "/"])) try {
    const r = await b.go(start);
    trace.push(`home ${r.status} ${r.url}`);
    for (const m of r.body.matchAll(/href=["']([^"'#]*(?:reserv|booking|rsv|teetime)[^"'#]*)["']/gi)) {
      try { const u = new URL(unesc(m[1]), r.url); if (u.origin === new URL(r.url).origin && !/\.(css|js|png|jpg|gif)$/i.test(u.pathname)) tries.add(u.href); } catch { /* 무시 */ }
    }
  } catch (e) { trace.push("home error " + String(e).slice(0, 120)); }
  tries.add(origin + "/Reservation/Reservation.aspx"); tries.add(origin + "/Booking/GolfCalendar.aspx");
  let login = false;
  for (const u of [...tries].slice(0, 8)) {
    try {
      await sleep(300);
      const r = await b.go(u);
      trace.push(`${r.status} ${u} -> ${r.url}`);
      if (/htbArgs/.test(r.body) && /Update\('LIST/.test(r.body)) return { kind: "aspnet", origin, page: r.url.split("?")[0] };
      const g = r.body.match(/GetGolfCalendar[\s\S]{0,300}?'p_golfgbn': *'(\w+)'/)?.[1];
      if (g) return { kind: "asmx", origin: new URL(r.url).origin, golfgbn: g };
      // 로그인 화면으로 보내는 경우 (카카오골프예약 로그인 포함)
      if (/login/i.test(new URL(r.url).pathname) || /location\.(?:href *= *|replace\( *)["'][^"']*login/i.test(r.body)) login = true;
    } catch (e) { trace.push(`error ${u} ${String(e).slice(0, 80)}`); }
  }
  return { kind: login ? "login" : "none", origin };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  // 앱에서 저장한 골프장 홈페이지 주소: GET ?urls=1 은 전체 목록, POST {course,url} 은 저장 (빈 url이면 삭제)
  if (url.searchParams.get("urls")) {
    const { data } = await db.from("course_urls").select("name, url");
    return json({ status: "ok", urls: Object.fromEntries((data ?? []).map((r) => [r.name, r.url])) });
  }
  if (req.method === "POST") {
    let b: { course?: string; url?: string } = {};
    try { b = await req.json(); } catch { /* 잘못된 요청 */ }
    const name = String(b.course ?? "").trim(), u = String(b.url ?? "").trim();
    if (!name || name.length > 60) return json({ status: "error", message: "골프장 이름이 없습니다." }, 400);
    if (!u) { await db.from("course_urls").delete().eq("name", name); return json({ status: "ok" }); }
    let parsed: URL; try { parsed = new URL(u); } catch { return json({ status: "error", message: "주소 형식이 맞지 않습니다." }, 400); }
    if (!/^https?:$/.test(parsed.protocol) || u.length > 300) return json({ status: "error", message: "주소 형식이 맞지 않습니다." }, 400);
    await db.from("course_urls").upsert({ name, url: parsed.href, updated_at: new Date().toISOString() });
    return json({ status: "ok", course: name, url: parsed.href });
  }
  const course = url.searchParams.get("course") ?? "";
  const home = url.searchParams.get("home") ?? "";
  if (!/^https?:\/\/[^/]+/.test(home)) return json({ status: "unsupported", course, message: "홈페이지 주소가 없어 빈 시간을 가져올 수 없습니다." });

  const now = new Date();
  const dates = new Set(Array.from({ length: 14 }, (_, i) => ymd(new Date(now.getTime() + i * 86400e3))));
  const origin = new URL(home).origin;
  try {
    const hit = url.searchParams.get("debug") ? null : await cacheGet("slots:" + origin, SLOT_TTL);
    if (hit) return json({ ...hit, course, cached: true });

    trace.length = 0;
    let found: Found | null = url.searchParams.get("debug") ? null : await cacheGet("kind:" + origin, DETECT_TTL);
    if (!found) { found = await detect(home); await cachePut("kind:" + origin, found); }
    if (found.kind === "none") return json({ status: "unsupported", course, ...(url.searchParams.get("debug") ? { trace } : {}), message: "이 골프장 예약 화면은 아직 자동 조회를 지원하지 않습니다." });
    if (found.kind === "login") return json({ status: "login", course, ...(url.searchParams.get("debug") ? { trace } : {}), message: "이 골프장은 회원 로그인을 해야 빈 시간이 보여 자동 조회를 못 합니다." });

    const slots = (found.kind === "aspnet" ? await readAspnet(found, dates) : await readAsmx(found, dates))
      .filter((s) => dates.has(s.date) && !(s.date === ymd(now) && s.time <= new Date(now.getTime() + 9 * 3600e3).toISOString().slice(11, 16)));
    const result = { status: "ok", source: found.kind, updated: now.toISOString(), slots };
    await cachePut("slots:" + origin, result);
    return json({ ...result, course });
  } catch (e) {
    if (String(e).includes("LOGIN")) { await cachePut("kind:" + origin, { kind: "login", origin }); return json({ status: "login", course, message: "이 골프장은 로그인해야 빈 시간이 보입니다." }); }
    return json({ status: "error", course, message: String(e).slice(0, 200) });
  }
});
