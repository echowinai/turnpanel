-- First-run onboarding (screens.md section 3): what an admin did with each setup page, so the wizard resumes where it
-- was left on any device. A page with no row is still to do.
create table onboarding_steps (
  step text not null primary key,
  status text not null check (status in ('done', 'skipped')),
  person_id text,
  updated_at text not null
);
