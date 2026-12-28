-- 개골저장소: 보관함 항목, 폴더 목록, 폴더 잠금을 담는 표, 지식창고 연결
--
-- 쓰는 법: Supabase 대시보드 > SQL Editor 에 이 파일 전체를 붙여 넣고 Run 을 누릅니다.
-- - 표 네 개(storage_items, storage_folders, storage_locks, storage_wiki_keys)와 그 표를 다루는 함수만 만듭니다.
--   개골튜브의 표와 데이터는 건드리지 않습니다.
-- - 여러 번 실행해도 결과가 같습니다. 이미 있는 것은 그대로 두고, 저장된 항목도 그대로입니다.
--   (예전에 실행했더라도, 폴더 잠금이 새로 생기도록 한 번 더 실행해야 합니다.)
-- - 끝나면 결과 칸에 '준비 완료'가 나옵니다.

-- 기기들이 "어디까지 받았는지"를 세는 번호표 (세 표가 함께 쓴다)
create sequence if not exists public.storage_items_rev_seq as bigint;

-- ------------------------------------------------------------ 보관함 항목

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

-- ------------------------------------------------------------ 폴더 목록
--
-- 항목이 어느 폴더에 있는지는 항목의 folder 칸이 정한다. 이 표는 "이 경로의 폴더가 있다"는 것과
-- "몇 번째로 보일지"만 적는다. 그래서 빈 폴더도 남고, 직접 정한 순서가 기기끼리 맞춰진다.
-- 지운 폴더도 '지웠다'는 표시(deleted_at)가 붙은 줄로 남는다.
--
-- 줄의 식별자(id)는 앱이 사용자와 경로에서 계산한다 (같은 경로는 어느 기기에서나 같은 줄).
-- 추측할 수 있는 값이므로, 다른 계정이 같은 식별자를 먼저 차지해 방해하는 일이 없도록
-- 줄을 (사용자, 식별자)로 구분한다.

create table if not exists public.storage_folders (
  id uuid not null,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  path text not null,
  sort_order integer,
  created_at timestamptz not null default now(),
  edited_at timestamptz not null default now(),
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  rev bigint not null default 0,
  constraint storage_folders_pkey primary key (user_id, id),
  constraint storage_folders_path_size check (char_length(path) between 1 and 200),
  -- 빗금으로 시작하거나 끝나지 않고, 빈 단계(//)가 없다
  constraint storage_folders_path_shape check (path !~ '(^/|/$|//)'),
  constraint storage_folders_sort_order_range check (sort_order between 0 and 100000)
);

create index if not exists storage_folders_user_rev_idx
  on public.storage_folders (user_id, rev);

-- ------------------------------------------------------------ 폴더 잠금
--
-- 앱에서 잠근 폴더들과, 잠금 번호가 맞는지 견줘 보는 확인값을 적는다.
-- 화면 잠금이다: 잠금 번호를 넣기 전에는 앱이 잠근 폴더(와 그 아래 폴더)의 내용을 보여 주지 않을 뿐이고,
-- 항목은 storage_items 에 그대로 있다. 서버가 이 표를 보고 하는 일은 하나다:
-- 잠근 폴더의 항목을 지식창고에 내주지 않는다 (아래 storage_reading_queue).
--
-- 항목이나 폴더 줄에 칸을 더하지 않고 표를 따로 둔 까닭: 줄은 나중에 고친 쪽이 통째로 남으므로,
-- 잠근 것을 아직 모르는 기기가 그 줄을 고쳐 올리면 잠금 표시가 조용히 지워진다.
--
-- 줄은 두 가지다.
--   kind 'folder'  잠근 폴더 하나. path 는 그 폴더의 경로, secret 은 빈 글자.
--   kind 'pin'     잠금 번호의 확인값. path 는 빈 글자, secret 은 'pbkdf2-sha256:횟수:소금:결과' 모양.
--                  잠금 번호 자체는 서버에 오지 않는다.
-- 푼 잠금도 '풀었다'는 표시(deleted_at)가 붙은 줄로 남는다.
-- 식별자를 정하는 방식과 주고받는 방식은 폴더 목록 표와 같다 (그래서 열쇠도 (사용자, 식별자)다).

create table if not exists public.storage_locks (
  id uuid not null,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind text not null,
  path text not null default '',
  secret text not null default '',
  created_at timestamptz not null default now(),
  edited_at timestamptz not null default now(),
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  rev bigint not null default 0,
  constraint storage_locks_pkey primary key (user_id, id),
  constraint storage_locks_kind check (kind in ('folder', 'pin')),
  -- 잠근 폴더: 경로는 폴더 목록 표와 같은 모양이고, 확인값은 비어 있다
  constraint storage_locks_folder_path_size check (kind <> 'folder' or char_length(path) between 1 and 200),
  constraint storage_locks_folder_path_shape check (kind <> 'folder' or path !~ '(^/|/$|//)'),
  constraint storage_locks_folder_secret check (kind <> 'folder' or secret = ''),
  -- 잠금 번호: 경로는 비어 있고, 확인값은 정해진 모양이다 (횟수 4~7자리, 소금 16바이트, 결과 32바이트)
  constraint storage_locks_pin_path check (kind <> 'pin' or path = ''),
  constraint storage_locks_pin_secret check (
    kind <> 'pin' or secret ~ '^pbkdf2-sha256:[0-9]{4,7}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$'
  )
);

create index if not exists storage_locks_user_rev_idx
  on public.storage_locks (user_id, rev);

-- ------------------------------------------------------------ 저장할 때마다 서버가 하는 일 (세 표 공통)
--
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

create or replace trigger storage_folders_before_write
  before insert or update on public.storage_folders
  for each row execute function public.storage_items_before_write();

create or replace trigger storage_locks_before_write
  before insert or update on public.storage_locks
  for each row execute function public.storage_items_before_write();

-- ------------------------------------------------------------ 보호 설정: 로그인한 본인의 줄만 읽고 쓸 수 있다

alter table public.storage_items enable row level security;
alter table public.storage_items force row level security;
alter table public.storage_folders enable row level security;
alter table public.storage_folders force row level security;
alter table public.storage_locks enable row level security;
alter table public.storage_locks force row level security;

-- Supabase 는 새 표와 번호표의 모든 권한을 로그인한 사용자에게도 미리 준다 (표 통째로 비우기, 번호 되돌리기 포함).
-- 그래서 먼저 전부 거둔 다음, 앱에 필요한 권한만 다시 준다.
-- 줄을 실제로 지우는 권한은 주지 않는다. 앱은 지운 것을 '지웠다'는 표시가 붙은 줄로 남기는데,
-- 그 줄이 실제로 사라지면 같은 것을 아직 가진 다른 기기가 되살려 올리기 때문이다.
revoke all on table public.storage_items from public, anon, authenticated;
grant select, insert, update on table public.storage_items to authenticated;

revoke all on table public.storage_folders from public, anon, authenticated;
grant select, insert, update on table public.storage_folders to authenticated;

revoke all on table public.storage_locks from public, anon, authenticated;
grant select, insert, update on table public.storage_locks to authenticated;

revoke all on sequence public.storage_items_rev_seq from public, anon, authenticated;
grant usage on sequence public.storage_items_rev_seq to authenticated;

revoke all on function public.storage_items_before_write() from public, anon, authenticated;

do $$
declare
  t text;
begin
  foreach t in array array['storage_items', 'storage_folders', 'storage_locks'] loop
    if not exists (
      select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = t and policyname = t || '_select_own'
    ) then
      execute pg_catalog.format(
        'create policy %I on public.%I for select to authenticated using ((select auth.uid()) = user_id)',
        t || '_select_own', t);
    end if;

    if not exists (
      select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = t and policyname = t || '_insert_own'
    ) then
      execute pg_catalog.format(
        'create policy %I on public.%I for insert to authenticated with check ((select auth.uid()) = user_id)',
        t || '_insert_own', t);
    end if;

    if not exists (
      select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = t and policyname = t || '_update_own'
    ) then
      execute pg_catalog.format(
        'create policy %I on public.%I for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id)',
        t || '_update_own', t);
    end if;
    -- 지우는 규칙은 만들지 않는다 (지우는 권한이 없다). 예전 SQL 이 만든 storage_items_delete_own 은
    -- 남아 있어도 쓰이지 않으므로 그대로 둔다.
  end loop;
end;
$$;

-- ------------------------------------------------------------ 지식창고 연결
--
-- 지식창고(읽을거리를 매일 가져가 정리하는 작업)는 로그인하지 않는다.
-- 대신 앱에서 만든 '열쇠'를 내고, 그 열쇠 주인의 읽을거리 목록만 읽어 간다.
--  - 서버에는 열쇠가 아니라 열쇠의 지문(SHA-256)만 둔다. 지문으로는 열쇠를 되살릴 수 없다.
--  - 열쇠로 할 수 있는 일은 아래 storage_reading_queue 하나뿐이다. 읽기만 하고, 고치거나 지우지 못한다.
--  - 이 표는 앱도 직접 읽거나 쓰지 못한다 (권한을 주지 않는다). 아래 함수들만 드나든다.

create table if not exists public.storage_wiki_keys (
  user_id uuid primary key references auth.users (id) on delete cascade,
  key_hash text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  constraint storage_wiki_keys_hash_shape check (key_hash ~ '^[0-9a-f]{64}$'),
  constraint storage_wiki_keys_hash_unique unique (key_hash)
);

-- 줄 단위 보호를 켜고 규칙은 하나도 두지 않는다 = 표를 만든 쪽(아래 함수들) 말고는 아무도 못 드나든다.
-- 다른 세 표와 달리 '강제(force)'는 하지 않는다. 강제하면 아래 함수들도 막히기 때문이다.
alter table public.storage_wiki_keys enable row level security;
revoke all on table public.storage_wiki_keys from public, anon, authenticated;

-- 앱: 내 열쇠가 있는지, 언제 만들었고 마지막으로 언제 쓰였는지
create or replace function public.storage_wiki_key_info()
returns table (created_at timestamptz, last_used_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select k.created_at, k.last_used_at
  from public.storage_wiki_keys k
  where k.user_id = (select auth.uid())
$$;

-- 앱: 새 열쇠의 지문을 적는다. 이미 있으면 바꾼다 (예전 열쇠는 그 순간부터 쓸 수 없다).
create or replace function public.storage_wiki_key_set(new_hash text)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  made timestamptz := pg_catalog.clock_timestamp();
begin
  if me is null then
    raise exception '로그인이 필요합니다' using errcode = '28000';
  end if;
  if new_hash is null or new_hash !~ '^[0-9a-f]{64}$' then
    raise exception '열쇠 지문의 모양이 맞지 않습니다' using errcode = '22023';
  end if;
  insert into public.storage_wiki_keys as k (user_id, key_hash, created_at, last_used_at)
  values (me, new_hash, made, null)
  on conflict (user_id) do update
    set key_hash = excluded.key_hash, created_at = excluded.created_at, last_used_at = null;
  return made;
end;
$$;

-- 앱: 내 열쇠를 지운다 (지식창고가 더는 읽어 가지 못한다). 지운 것이 있으면 참.
create or replace function public.storage_wiki_key_clear()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  gone integer;
begin
  if me is null then
    raise exception '로그인이 필요합니다' using errcode = '28000';
  end if;
  delete from public.storage_wiki_keys k where k.user_id = me;
  get diagnostics gone = row_count;
  return gone > 0;
end;
$$;

-- 지식창고: 열쇠 주인의 읽을거리를 번호(rev) 순서로 돌려준다. 지운 항목과 읽을거리가 아닌 항목은 빼고,
-- after_rev 보다 번호가 큰 것만, 한 번에 max_rows 개(많아야 500개)까지.
-- 열쇠가 맞지 않으면 아무것도 알려 주지 않고 거절한다.
--
-- 잠근 폴더와 그 아래 폴더에 든 항목은 내주지 않는다 (열쇠가 새더라도 잠근 폴더의 내용은 나가지 않는다).
-- "아래"는 빗금(/)을 경계로 본다: '개인'을 잠가도 '개인사진'은 그 아래가 아니다. 앱(js/core/locks.js 의
-- lockArea)과 같은 규칙이다. LIKE 로 견주지 않는다: 폴더 이름에 든 % 와 _ 가 '아무 글자'로 읽혀
-- 다른 폴더까지 가리고, 이름에 역빗금(\)이 들어 있으면 반대로 잠근 폴더의 항목이 나간다.
-- 서버가 아는 잠금만 가린다: 기기에서 잠그고 아직 올리지 않은 폴더는 올라온 뒤부터 빠진다.
create or replace function public.storage_reading_queue(
  wiki_key text,
  after_rev bigint default 0,
  max_rows integer default 200
)
returns table (
  id uuid,
  url text,
  title text,
  note text,
  folder text,
  tags text[],
  reading_at timestamptz,
  created_at timestamptz,
  rev bigint
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  owner_id uuid;
begin
  if wiki_key is null or pg_catalog.char_length(wiki_key) not between 20 and 200 then
    raise exception '열쇠가 맞지 않습니다' using errcode = '28000';
  end if;

  -- 마지막으로 쓰인 때를 적는다 (앱의 설정 화면에서 "지식창고가 읽어 가고 있는지" 볼 수 있게)
  update public.storage_wiki_keys k
    set last_used_at = pg_catalog.clock_timestamp()
    where k.key_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(wiki_key, 'UTF8')), 'hex')
    returning k.user_id into owner_id;
  if owner_id is null then
    raise exception '열쇠가 맞지 않습니다' using errcode = '28000';
  end if;

  return query
    select i.id, i.url, i.title, i.note, i.folder, i.tags, i.reading_at, i.created_at, i.rev
    from public.storage_items i
    where i.user_id = owner_id
      and i.is_reading
      and i.deleted_at is null
      and i.rev > coalesce(after_rev, 0)
      and not exists (
        select 1
        from public.storage_locks l
        where l.user_id = owner_id
          and l.kind = 'folder'
          and l.deleted_at is null
          and (i.folder = l.path
               or pg_catalog.left(i.folder, pg_catalog.char_length(l.path) + 1) = l.path || '/')
      )
    order by i.rev
    limit least(greatest(coalesce(max_rows, 200), 1), 500);
end;
$$;

-- 함수도 필요한 쪽에만 연다. 열쇠를 만들고 지우는 일은 로그인한 본인만,
-- 읽을거리 목록은 로그인하지 않은 쪽(열쇠를 가진 지식창고)도 부를 수 있다.
revoke all on function public.storage_wiki_key_info() from public, anon, authenticated;
revoke all on function public.storage_wiki_key_set(text) from public, anon, authenticated;
revoke all on function public.storage_wiki_key_clear() from public, anon, authenticated;
revoke all on function public.storage_reading_queue(text, bigint, integer) from public, anon, authenticated;
grant execute on function public.storage_wiki_key_info() to authenticated;
grant execute on function public.storage_wiki_key_set(text) to authenticated;
grant execute on function public.storage_wiki_key_clear() to authenticated;
grant execute on function public.storage_reading_queue(text, bigint, integer) to anon, authenticated;

-- storage_items 와 storage_locks 는 줄 단위 보호를 '강제'해 두어, 표를 만든 쪽도 규칙이 있어야 읽는다.
-- storage_reading_queue 는 표를 만든 쪽의 자격으로 실행되므로, 그 자격에 두 표의 읽기 규칙을 하나씩 준다.
-- (Supabase 에서는 이 자격이 보호를 건너뛰어 이 규칙이 없어도 되지만, 그 설정에 기대지 않는다.)
-- 잠금 표의 규칙이 빠지면 오류 없이 더 나쁜 일이 생긴다: 함수가 잠금을 하나도 보지 못해, 잠근 폴더의 항목을 내준다.
-- 로그인한 사용자와 방문자는 이 자격에 속하지 않으므로, 앱 쪽에서 읽을 수 있는 범위는 그대로다.
do $$
declare
  t text;
begin
  foreach t in array array['storage_items', 'storage_locks'] loop
    if not exists (
      select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = t and policyname = t || '_wiki_read'
    ) then
      execute pg_catalog.format(
        'create policy %I on public.%I for select to %I using (true)',
        t || '_wiki_read', t, current_user);
    end if;
  end loop;
end;
$$;

-- 스스로 확인: 임시 열쇠를 하나 만들어, 로그인하지 않은 방문자 자격으로 읽을거리 목록을 실제로 읽어 본다.
-- 그 수가 앱(로그인한 본인)이 보는 읽을거리 가운데 잠근 폴더 밖에 있는 것의 수와 같아야 한다.
-- 잠근 폴더의 읽을거리가 정말로 빠지는지도 본다: 임시로 폴더 하나를 잠그고 그 안에 읽을거리를 하나 넣은 뒤,
-- 그것이 목록에 나오지 않는지 확인한다 (잠금이 하나도 없는 처음 실행에서도 확인이 되도록).
-- 확인이 끝나면 일부러 오류를 내어 이 묶음에서 한 일을 모두 되돌린다
-- (임시 열쇠도, 임시 잠금과 읽을거리도, 바꾼 자격도 남지 않는다. 번호표만 몇 칸 건너뛴다).
do $$
declare
  probe_user uuid;
  probe_key text := 'gwk_selftest_' || pg_catalog.md5(pg_catalog.random()::text || pg_catalog.clock_timestamp()::text);
  probe_folder text := 'selftest-' || pg_catalog.md5(pg_catalog.random()::text || pg_catalog.clock_timestamp()::text);
  probe_item uuid := pg_catalog.md5(pg_catalog.random()::text || pg_catalog.clock_timestamp()::text)::uuid;
  probe_rev bigint;
  expected bigint;
  got bigint;
  leaked bigint;
  verdict text;
begin
  begin
    -- 읽을거리가 가장 많은 사용자로 확인한다
    select u.id into probe_user
    from auth.users u
    order by (select count(*) from public.storage_items i
              where i.user_id = u.id and i.is_reading and i.deleted_at is null) desc
    limit 1;
    if probe_user is null then
      raise exception using errcode = 'GS001', message = 'skipped: 사용자가 없음';
    end if;

    insert into public.storage_wiki_keys as k (user_id, key_hash)
    values (probe_user, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(probe_key, 'UTF8')), 'hex'))
    on conflict (user_id) do update set key_hash = excluded.key_hash;

    -- 앱이 보는 수: 로그인한 본인 자격으로
    begin
      perform pg_catalog.set_config('request.jwt.claims',
        pg_catalog.json_build_object('sub', probe_user, 'role', 'authenticated')::text, true);
      set local role authenticated;
    exception when insufficient_privilege then
      raise exception using errcode = 'GS001', message = 'skipped: 자격을 바꿀 수 없음';
    end;
    -- (잠근 폴더와 그 아래 폴더의 것은 세지 않는다. storage_reading_queue 와 같은 조건이다)
    select count(*) into expected
    from public.storage_items i
    where i.is_reading
      and i.deleted_at is null
      and not exists (
        select 1
        from public.storage_locks l
        where l.user_id = i.user_id
          and l.kind = 'folder'
          and l.deleted_at is null
          and (i.folder = l.path
               or pg_catalog.left(i.folder, pg_catalog.char_length(l.path) + 1) = l.path || '/')
      );

    -- 임시로 잠근 폴더와 그 안의 읽을거리 하나 (앱이 하는 것과 같이, 로그인한 본인 자격으로 넣는다)
    insert into public.storage_locks (id, kind, path)
    values (pg_catalog.md5(probe_folder)::uuid, 'folder', probe_folder);
    insert into public.storage_items as i (id, url, folder, is_reading)
    values (probe_item, 'https://selftest.invalid/', probe_folder, true)
    returning i.rev into probe_rev;

    -- 지식창고가 보는 수: 로그인하지 않은 방문자 자격으로, 열쇠를 내고
    begin
      perform pg_catalog.set_config('request.jwt.claims', '{"role":"anon"}', true);
      set local role anon;
    exception when insufficient_privilege then
      raise exception using errcode = 'GS001', message = 'skipped: 자격을 바꿀 수 없음';
    end;
    select count(*) into leaked
    from public.storage_reading_queue(probe_key, probe_rev - 1, 500) q
    where q.id = probe_item;
    select count(*) into got from public.storage_reading_queue(probe_key, 0, 500);

    raise exception using errcode = 'GS001', message = case
      when leaked > 0 then 'fail: 잠근 폴더의 읽을거리가 읽힘'
      when got = least(expected, 500) then 'ok'
      when got > least(expected, 500)
        then pg_catalog.format('fail: 읽을거리가 %s개여야 하는데 %s개가 읽힘', least(expected, 500), got)
      else pg_catalog.format('fail: 읽을거리 %s개 가운데 %s개만 읽힘', expected, got)
    end;
  exception
    when sqlstate 'GS001' then verdict := sqlerrm;
    when others then verdict := 'fail: ' || sqlstate || ' ' || sqlerrm;
  end;
  perform pg_catalog.set_config('gaegol_storage.wiki_selftest', verdict, false);
end;
$$;

-- 앱이 새 표를 바로 알아보도록 알림
notify pgrst, 'reload schema';

-- 결과 확인: '준비 완료'가 나오면 끝입니다
select
  case
    when not coalesce(
          (select bool_and(relrowsecurity and relforcerowsecurity) and count(*) = 3 from pg_catalog.pg_class
           where oid in ('public.storage_items'::regclass, 'public.storage_folders'::regclass,
                         'public.storage_locks'::regclass))
      and (select count(*) from pg_catalog.pg_policies
           where schemaname = 'public' and tablename = 'storage_items'
             and policyname in ('storage_items_select_own', 'storage_items_insert_own', 'storage_items_update_own')) = 3
      and (select count(*) from pg_catalog.pg_policies
           where schemaname = 'public' and tablename = 'storage_folders'
             and policyname in ('storage_folders_select_own', 'storage_folders_insert_own', 'storage_folders_update_own')) = 3
      and (select count(*) from pg_catalog.pg_policies
           where schemaname = 'public' and tablename = 'storage_locks'
             and policyname in ('storage_locks_select_own', 'storage_locks_insert_own', 'storage_locks_update_own')) = 3
      and exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.storage_items'::regclass
                    and tgname = 'storage_items_before_write')
      and exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.storage_folders'::regclass
                    and tgname = 'storage_folders_before_write')
      and exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.storage_locks'::regclass
                    and tgname = 'storage_locks_before_write')
      and (select relrowsecurity from pg_catalog.pg_class where oid = 'public.storage_wiki_keys'::regclass)
      and (select count(*) from pg_catalog.pg_proc
           where pronamespace = 'public'::regnamespace
             and proname in ('storage_wiki_key_info', 'storage_wiki_key_set', 'storage_wiki_key_clear', 'storage_reading_queue')
             and prosecdef) = 4
      and pg_catalog.has_function_privilege('anon', 'public.storage_reading_queue(text, bigint, integer)', 'EXECUTE')
      and pg_catalog.has_function_privilege('authenticated', 'public.storage_wiki_key_set(text)', 'EXECUTE'),
          false)
    then '확인 필요: 이 화면을 Claude에게 보여 주세요'
    -- 지식창고가 읽을거리를 실제로 읽어 가지 못하는 경우, 또는 잠근 폴더의 것까지 읽어 가는 경우
    when coalesce(pg_catalog.current_setting('gaegol_storage.wiki_selftest', true), '') like 'fail%'
    then '확인 필요: 이 화면을 Claude에게 보여 주세요 (지식창고 읽기 확인 — '
         || pg_catalog.current_setting('gaegol_storage.wiki_selftest', true) || ')'
    -- 앱은 쓸 수 있지만, 필요 이상의 권한이 남아 있는 경우
    when pg_catalog.has_table_privilege('authenticated', 'public.storage_items', 'TRUNCATE')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_folders', 'TRUNCATE')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_locks', 'TRUNCATE')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_items', 'DELETE')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_folders', 'DELETE')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_locks', 'DELETE')
      or pg_catalog.has_sequence_privilege('authenticated', 'public.storage_items_rev_seq', 'UPDATE')
      or pg_catalog.has_table_privilege('anon', 'public.storage_items', 'SELECT')
      or pg_catalog.has_table_privilege('anon', 'public.storage_folders', 'SELECT')
      or pg_catalog.has_table_privilege('anon', 'public.storage_locks', 'SELECT')
      or pg_catalog.has_table_privilege('anon', 'public.storage_wiki_keys', 'SELECT')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_wiki_keys', 'SELECT')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_wiki_keys', 'INSERT')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_wiki_keys', 'UPDATE')
      or pg_catalog.has_table_privilege('authenticated', 'public.storage_wiki_keys', 'DELETE')
      or pg_catalog.has_function_privilege('anon', 'public.storage_wiki_key_set(text)', 'EXECUTE')
      or pg_catalog.has_function_privilege('anon', 'public.storage_wiki_key_clear()', 'EXECUTE')
      or pg_catalog.has_function_privilege('anon', 'public.storage_wiki_key_info()', 'EXECUTE')
    then '준비 완료 (권한 정리는 확인 필요: 이 화면을 Claude에게 보여 주세요)'
    else '준비 완료'
  end as "개골저장소 데이터베이스";
