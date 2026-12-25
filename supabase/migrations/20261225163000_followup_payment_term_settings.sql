-- Per-company Payment Follow-ups due date & reminder term settings.
-- Controls follow-up timing only (never alters Cash Discount debit-note calculations).

create table if not exists public.followup_payment_term_settings (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null,
  company_name_key text not null,
  company_name text not null,
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint followup_payment_term_settings_owner_company_unique unique (owner_user_id, company_name_key)
);

create index if not exists idx_followup_payment_term_settings_owner
  on public.followup_payment_term_settings (owner_user_id, updated_at desc);

alter table public.followup_payment_term_settings enable row level security;
