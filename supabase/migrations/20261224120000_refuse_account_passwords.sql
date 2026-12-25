-- SECURITY: no account can hold a password.
--
-- The app signs in only with emailed codes, but the auth API's password sign-up
-- is open to anyone holding the anon key. GoTrue keeps the password given at
-- sign-up when the address is later confirmed by a code, so whoever signed up
-- first with someone's address could sign in as them after they confirmed it.
--
-- Turning email sign-up off would turn the code flow off with it, so the
-- password is dropped where it is stored. GoTrue refuses a password sign-in for
-- an account that has none.

create or replace function private.clear_account_password() returns trigger
    language plpgsql
    set search_path to ''
    as $$
begin
  NEW.encrypted_password := null;
  return NEW;
end $$;

alter function private.clear_account_password() owner to postgres;
revoke execute on function private.clear_account_password() from public;

create trigger clear_account_password_trg
  before insert or update on auth.users
  for each row
  when (NEW.encrypted_password is not null)
  execute function private.clear_account_password();

-- A planted hash can't be told from the random one GoTrue sets for a code
-- sign-up, so every stored one goes.
update auth.users set encrypted_password = null where encrypted_password is not null;

-- A session opened with a password outlives it. The app opens none, so any that
-- exist end here; the count is the only sign one was ever used. The tables are
-- GoTrue's own, and absent where these migrations run before it starts.
do $$
declare
  v_ended bigint;
begin
  if to_regclass('auth.sessions') is null or to_regclass('auth.mfa_amr_claims') is null then
    return;
  end if;
  execute $sql$
    delete from auth.sessions s
    using auth.mfa_amr_claims c
    where c.session_id = s.id and c.authentication_method = 'password'
  $sql$;
  get diagnostics v_ended = row_count;
  raise notice 'ended % session(s) opened with a password', v_ended;
end $$;
