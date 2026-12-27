-- [시험용] 앱 0.1 때의 supabase/schema.sql 을 그대로 둔 것이다 (폴더 목록 표가 없다).
-- "예전 SQL 만 실행해 둔 서버"에서 새 앱이 잘 돌고, 그 위에 지금의 SQL 을 다시 실행해도
-- 자료가 그대로인지 확인하는 데 쓴다. 고치지 않는다.
--
-- 개골저장소: 보관함 항목을 담는 표
--
-- 쓰는 법: Supabase 대시보드 > SQL Editor 에 이 파일 전체를 붙여 넣고 Run 을 누릅니다.
-- - 새 표(storage_items)만 만듭니다. 개골튜브의 표와 데이터는 건드리지 않습니다.
-- - 여러 번 실행해도 결과가 같습니다. 이미 있는 것은 그대로 둡니다.
-- - 끝나면 결과 칸에 '준비 완료'가 나옵니다.

-- 기기들이 "어디까지 받았는지"를 세는 번호표
create sequence if not exists public.storage_items_rev_seq as bigint;

create table if not exists public.storage_items (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  url text not null,
  title text not null default '',
  note text not null default '',
  folder text not null default '',
  tags text[] not null default '{}',
  is_reading boolean not null default false,
  reading_at timestamptz,
  source text not null default 'web',
  created_at timestamptz not null default now(),
  edited_at timestamptz not null default now(),
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  rev bigint not null default 0,
  constraint storage_items_url_size check (char_length(url) between 1 and 2048),
  constraint storage_items_url_web check (url ~* '^https?://'),
  constraint storage_items_title_size check (char_length(title) <= 300),
  constraint storage_items_note_size check (char_length(note) <= 5000),
  constraint storage_items_folder_size check (char_length(folder) <= 200),
  constraint storage_items_source_size check (char_length(source) <= 30),
  constraint storage_items_tags_size check (
    cardinality(tags) <= 20
    and array_position(tags, null) is null
    and char_length(array_to_string(tags, '')) <= 1000
  )
);

-- 웹 주소(http, https)만 받는다. 표가 이미 있던 경우에도 이 규칙이 들어가도록 따로 한 번 더 확인한다.
do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.storage_items'::regclass and conname = 'storage_items_url_web'
  ) then
    alter table public.storage_items
      add constraint storage_items_url_web check (url ~* '^https?://') not valid;
  end if;
end;
$$;

-- 기기가 "이 번호 뒤로 바뀐 것만" 빠르게 받아 가도록 하는 찾아보기
create index if not exists storage_items_user_rev_idx
  on public.storage_items (user_id, rev);

-- 저장할 때마다 서버가 하는 일
--  1. 줄의 주인과 식별자는 바꿀 수 없게 한다
--  2. 같은 사람의 저장을 한 줄로 세운다 (번호 순서와 실제 저장 순서를 맞추기 위해)
--  3. 기기 시계가 5분 넘게 앞서 있으면 서버 시각으로 바로잡는다
--  4. 더 오래된 수정이 뒤늦게 도착하면 버린다 (기기끼리 '나중에 고친 쪽 우선')
--  5. 새 번호표를 붙인다
create or replace function public.storage_items_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    new.id := old.id;
    new.user_id := old.user_id;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(7461, pg_catalog.hashtext(new.user_id::text));

  if new.edited_at > pg_catalog.clock_timestamp() + interval '5 minutes' then
    new.edited_at := pg_catalog.clock_timestamp();
  end if;

  if tg_op = 'UPDATE' and new.edited_at < old.edited_at then
    return null;
  end if;

  new.updated_at := pg_catalog.clock_timestamp();
  new.rev := pg_catalog.nextval('public.storage_items_rev_seq'::regclass);
  return new;
end;
$$;

create or replace trigger storage_items_before_write
  before insert or update on public.storage_items
  for each row execute function public.storage_items_before_write();

-- 보호 설정: 로그인한 본인의 줄만 읽고 쓸 수 있다
alter table public.storage_items enable row level security;
alter table public.storage_items force row level security;

-- Supabase 는 새 표와 번호표의 모든 권한을 로그인한 사용자에게도 미리 준다 (표 통째로 비우기, 번호 되돌리기 포함).
-- 그래서 먼저 전부 거둔 다음, 앱에 필요한 권한만 다시 준다.
revoke all on table public.storage_items from public, anon, authenticated;
grant select, insert, update, delete on table public.storage_items to authenticated;

revoke all on sequence public.storage_items_rev_seq from public, anon, authenticated;
grant usage on sequence public.storage_items_rev_seq to authenticated;

revoke all on function public.storage_items_before_write() from public, anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'storage_items'
      and policyname = 'storage_items_select_own'
  ) then
    create policy storage_items_select_own on public.storage_items
      for select to authenticated
      using ((select auth.uid()) = user_id);
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'storage_items'
      and policyname = 'storage_items_insert_own'
  ) then
    create policy storage_items_insert_own on public.storage_items
      for insert to authenticated
      with check ((select auth.uid()) = user_id);
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'storage_items'
      and policyname = 'storage_items_update_own'
  ) then
    create policy storage_items_update_own on public.storage_items
      for update to authenticated
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'storage_items'
      and policyname = 'storage_items_delete_own'
  ) then
    create policy storage_items_delete_own on public.storage_items
      for delete to authenticated
      using ((select auth.uid()) = user_id);
  end if;
end;
$$;

-- 앱이 새 표를 바로 알아보도록 알림
notify pgrst, 'reload schema';

-- 결과 확인: '준비 완료'가 나오면 끝입니다
select
  case
    when not coalesce(
          (select relrowsecurity and relforcerowsecurity from pg_catalog.pg_class
           where oid = 'public.storage_items'::regclass)
      and (select count(*) from pg_catalog.pg_policies
           where schemaname = 'public' and tablename = 'storage_items') = 4
      and exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.storage_items'::regclass
                    and tgname = 'storage_items_before_write'),
          false)
    then '확인 필요: 이 화면을 Claude에게 보여 주세요'
    -- 앱은 쓸 수 있지만, 필요 이상의 권한이 남아 있는 경우
    when pg_catalog.has_table_privilege('authenticated', 'public.storage_items', 'TRUNCATE')
      or pg_catalog.has_sequence_privilege('authenticated', 'public.storage_items_rev_seq', 'UPDATE')
      or pg_catalog.has_table_privilege('anon', 'public.storage_items', 'SELECT')
    then '준비 완료 (권한 정리는 확인 필요: 이 화면을 Claude에게 보여 주세요)'
    else '준비 완료'
  end as "개골저장소 데이터베이스";
