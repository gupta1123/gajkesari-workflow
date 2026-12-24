-- Collections (Cash Discounts & Payment Follow-ups) performance RPC and indexes.
-- Consolidates browser-binding + connection + company-dataset resolution into 1 DB round-trip
-- (replacing 4-8 sequential Supabase queries per request) and adds targeted indexes for
-- debit_note_proposals and invoice_followup_pipelines / attempts.
-- Bank statement tables and RPCs are untouched.

begin;

create or replace function public.resolve_collections_tally_target(
  p_owner uuid,
  p_connection uuid,
  p_binding_hash text,
  p_company_name text default null,
  p_selected_dataset uuid default null,
  p_require_online boolean default true
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  connection_row public.tally_connections;
  dataset_row public.tally_company_datasets;
  matching_company jsonb;
  matching_count integer;
  normalized_guid text;
  company_trimmed text;
begin
  select connection.*
  into connection_row
  from public.tally_connections as connection
  where connection.id = p_connection
    and connection.owner_user_id = p_owner
    and connection.control_token_hash = p_binding_hash
    and connection.revoked_at is null
    and exists (
      select 1
      from public.tally_browser_bindings as binding
      where binding.owner_user_id = p_owner
        and binding.installation_id = connection.installation_ref
        and binding.credential_hash = p_binding_hash
        and binding.revoked_at is null
        and binding.expires_at > now()
    );
  if not found then
    raise exception 'Pair this browser with its local connector first.';
  end if;

  if p_require_online and (
    connection_row.last_heartbeat_at is null
    or connection_row.last_heartbeat_at < now() - interval '45 seconds'
  ) then
    raise exception 'The paired connector is offline.';
  end if;

  company_trimmed := nullif(trim(coalesce(p_company_name, '')), '');
  if company_trimmed is not null then
    select count(*), jsonb_agg(company.value)->0
    into matching_count, matching_company
    from jsonb_array_elements(coalesce(connection_row.last_companies_snapshot, '[]'::jsonb)) as company(value)
    where company.value->>'companyName' = company_trimmed
      and nullif(trim(company.value->>'guid'), '') is not null;

    if matching_count <> 1 then
      raise exception 'The company GUID is missing or ambiguous. Refresh Tally companies.';
    end if;

    normalized_guid := lower(trim(matching_company->>'guid'));
    select dataset.*
    into dataset_row
    from public.tally_company_datasets as dataset
    where dataset.owner_user_id = p_owner
      and dataset.installation_id = connection_row.installation_ref
      and dataset.company_guid = normalized_guid;
    if not found then
      raise exception 'The selected Tally company dataset was not found.';
    end if;

    if p_selected_dataset is not null and p_selected_dataset <> dataset_row.id then
      raise exception 'The selected company identity changed. Refresh and select the company again.';
    end if;
  end if;

  return jsonb_build_object(
    'installationId', connection_row.installation_ref,
    'companyDatasetId', dataset_row.id,
    'connectionId', connection_row.id,
    'sessionGeneration', connection_row.session_generation,
    'companyGuid', normalized_guid,
    'companyName', company_trimmed,
    'bridgeVersion', connection_row.bridge_version,
    'status', connection_row.status,
    'lastHeartbeatAt', connection_row.last_heartbeat_at
  );
end
$$;

revoke all on function public.resolve_collections_tally_target(
  uuid, uuid, text, text, uuid, boolean
) from public, anon, authenticated;
grant execute on function public.resolve_collections_tally_target(
  uuid, uuid, text, text, uuid, boolean
) to service_role;

-- Targeted indexes for Cash Discounts & Payment Follow-ups
create index if not exists idx_debit_note_proposals_created_fy
  on public.debit_note_proposals (owner_user_id, company_name, status, financial_year)
  where status = 'created_in_tally';

create index if not exists idx_debit_note_proposals_party_invoice
  on public.debit_note_proposals (owner_user_id, company_name, party_ledger_name, linked_invoice_number)
  where status = 'created_in_tally';

create index if not exists idx_followup_pipelines_owner_updated
  on public.invoice_followup_pipelines (owner_user_id, updated_at desc);

create index if not exists idx_followup_pipelines_active_lookup
  on public.invoice_followup_pipelines (owner_user_id, company_dataset_id, customer)
  where status in ('active', 'paused');

create index if not exists idx_followup_attempts_pipeline_created
  on public.invoice_followup_attempts (pipeline_id, created_at desc);

commit;
