create table if not exists public.teetime_cache (
  key text primary key,
  value jsonb not null,
  saved_at timestamptz not null default now()
);
alter table public.teetime_cache enable row level security;
comment on table public.teetime_cache is '골프장 예약 방식 판별 결과와 빈 시간 임시 보관 (조회 서버 전용, 공개 접근 없음)';
