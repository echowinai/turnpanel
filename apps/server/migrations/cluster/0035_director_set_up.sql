-- When a person finished Director's setup (director.md section 11). A Director that already ran counts as set up.
alter table director_settings add column set_up_at text;
update director_settings set set_up_at = updated_at where job_id is not null;
