// 빈 티타임 조회 서버 (Supabase Edge Function)
// 앱에서 골프장을 고르는 순간 GET ?course=<이름>&home=<홈페이지> 로 호출됩니다.
// 골프장마다 예약 시스템이 달라서, 골프장별 읽기 함수(ADAPTERS)를 하나씩 추가합니다.
// 읽기 함수가 없는 골프장은 status "unsupported"를 돌려주고, 앱은 시간을 표시하지 않습니다.

type Slot = { date: string; time: string; course?: string; part?: string; fee?: number; players?: number };
type Adapter = (opts: { from: string; to: string; home: string }) => Promise<Slot[]>;

const ADAPTERS: Record<string, Adapter> = {
  // "경주CC": async ({ from, to }) => { ... 홈페이지 구조 확인 후 작성 ... },
};

const CORS = {
  "Access-Control-Allow-Origin": "https://danielhennykwon.github.io",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

const ymd = (d: Date) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 시간 기준 날짜

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  const course = url.searchParams.get("course") ?? "";
  const home = url.searchParams.get("home") ?? "";
  const adapter = ADAPTERS[course];
  if (!adapter) return json({ status: "unsupported", course, message: "이 골프장은 아직 자동 조회를 지원하지 않습니다." });
  const now = new Date();
  const from = ymd(now), to = ymd(new Date(now.getTime() + 13 * 86400e3));
  try {
    const slots = await adapter({ from, to, home });
    return json({ status: "ok", course, updated: now.toISOString(), slots });
  } catch (e) {
    return json({ status: "error", course, message: String(e).slice(0, 200) });
  }
});
