-- The Super Space is shown to people as "Computer" (decided 2026-10-26). A node's own space keeps a name a
-- person gave it; only the old default "Super Space on <node>" is renamed: to "Computer" when the workspace has
-- one such space, and to "Computer on <node>" when several nodes each have one.
update spaces
set name = case
  when (select count(*) from spaces where kind = 'super') = 1 then 'Computer'
  else 'Computer on ' || substr(name, length('Super Space on ') + 1)
end
where kind = 'super' and name like 'Super Space on %';
