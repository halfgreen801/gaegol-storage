-- 시험 전용: Supabase가 미리 만들어 두는 것들을 흉내 낸다.
-- (역할 anon / authenticated, auth.users 표, auth.uid() 함수)
-- 실제 서비스에는 쓰지 않는다.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end;
$$;

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key,
  email text unique
);

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(
    coalesce(
      current_setting('request.jwt.claim.sub', true),
      current_setting('request.jwt.claims', true)::jsonb ->> 'sub'
    ),
    ''
  )::uuid
$$;

-- Supabase 는 public 에 새로 만드는 표·번호표·함수의 모든 권한을 이 두 역할에 미리 준다.
-- 이것을 흉내 내지 않으면, schema.sql 이 권한을 덜 거두어도 시험이 알아채지 못한다.
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on sequences to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;

grant usage on schema public to anon, authenticated;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
