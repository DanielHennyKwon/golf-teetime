create table if not exists public.course_urls (
  name text primary key,
  url text not null,
  updated_at timestamptz not null default now()
);
alter table public.course_urls enable row level security;
comment on table public.course_urls is '앱에서 저장한 골프장 홈페이지 주소 (조회 서버만 읽고 씀)';
