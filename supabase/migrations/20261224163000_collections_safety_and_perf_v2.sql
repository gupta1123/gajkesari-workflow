-- Collections (Cash Discounts & Payment Follow-ups) safety & performance v2.
-- 1. Partial unique index on tally_bridge_commands.idempotency_key (queued/claimed only)
--    so failed or staged CD Debit Notes can be retried without permanent 23505 bricking.
-- 2. Targeted indexes for invoice_followup_pipelines (next_due_at) and
--    invoice_followup_attempts (provider_reference webhook lookup).
-- 3. Single-RPC list_followup_pipelines consolidating browser-binding, dataset resolution,
--    pipelines fetch, and bounded per-pipeline attempts into 1 DB round-trip.
-- Bank statement tables and RPCs are untouched.

begin;

-- 1. Active-command idempotency for durable CD Debit Note retries
alter table public.tally_bridge_commands
  add column if not exists idempotency_key text;

create unique index if not exists idx_tally_bridge_commands_active_idempotency
  on public.tally_bridge_commands (idempotency_key)
  where idempotency_key is not null and status in ('queued', 'claimed');

-- 2. Targeted follow-ups indexes
create index if not exists idx_followup_pipelines_owner_dataset_next_due
  on public.invoice_followup_pipelines (owner_user_id, company_dataset_id, next_due_at asc nulls last);

create index if not exists idx_followup_attempts_provider_ref
  on public.invoice_followup_attempts (provider_reference)
  where provider_reference is not null;

-- 3. Single-RPC pipelines + recent attempts listing (replaces 4 sequential DB hops & avoids 500-UUID IN URLs)
create or replace function public.list_followup_pipelines(
  p_owner uuid,
  p_binding_hash text,
  p_selected_dataset uuid default null,
  p_status text default null,
  p_company_name text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_dataset_ids uuid[];
  v_pipelines jsonb;
  v_attempts jsonb;
  v_company_trimmed text;
begin
  select array_agg(distinct d.id)
  into v_dataset_ids
  from public.tally_company_datasets as d
  join public.tally_browser_bindings as b
    on b.installation_id = d.installation_id
   and b.owner_user_id = d.owner_user_id
  where d.owner_user_id = p_owner
    and b.credential_hash = p_binding_hash
    and b.revoked_at is null
    and b.expires_at > now()
    and (p_selected_dataset is null or d.id = p_selected_dataset);

  if v_dataset_ids is null or array_length(v_dataset_ids, 1) is null then
    return jsonb_build_object('pipelines', '[]'::jsonb, 'attempts', '[]'::jsonb);
  end if;

  v_company_trimmed := nullif(trim(coalesce(p_company_name, '')), '');

  with matched_pipelines as (
    select p.*
    from public.invoice_followup_pipelines as p
    where p.owner_user_id = p_owner
      and p.company_dataset_id = any(v_dataset_ids)
      and (p_status is null or p.status = p_status)
      and (v_company_trimmed is null or p.company_name = v_company_trimmed)
    order by p.next_due_at asc nulls last
    limit 500
  ),
  recent_attempts as (
    select
      a.id,
      a.pipeline_id,
      a.status,
      a.recipient,
      a.outstanding,
      a.stage_index,
      a.error,
      a.created_at,
      a.finished_at,
      a.delivery_status,
      a.delivery_reason,
      a.delivery_updated_at
    from matched_pipelines as mp
    cross join lateral (
      select att.*
      from public.invoice_followup_attempts as att
      where att.pipeline_id = mp.id
        and att.owner_user_id = p_owner
      order by att.created_at desc
      limit 10
    ) as a
    order by a.created_at desc
    limit 300
  )
  select
    coalesce((select jsonb_agg(to_jsonb(mp) order by mp.next_due_at asc nulls last) from matched_pipelines mp), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(ra) order by ra.created_at desc) from recent_attempts ra), '[]'::jsonb)
  into v_pipelines, v_attempts;

  return jsonb_build_object(
    'pipelines', v_pipelines,
    'attempts', v_attempts
  );
end
$$;

revoke all on function public.list_followup_pipelines(
  uuid, text, uuid, text, text
) from public, anon, authenticated;
grant execute on function public.list_followup_pipelines(
  uuid, text, uuid, text, text
) to service_role;

commit;
