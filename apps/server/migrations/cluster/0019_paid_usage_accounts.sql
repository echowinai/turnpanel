-- Automatic switching passes over an account that bills extra usage (overage) unless the person allows it
-- (harnesses.md section 6, "Several accounts"). `allow_paid` is that choice per service; `bills_extra_at` is when
-- TurnPanel last saw an account bill extra usage, or offer to once its plan's usage runs out.
alter table account_rotation add column allow_paid integer not null default 0;
alter table saved_accounts add column bills_extra_at text;
