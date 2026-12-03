-- A person's choice to see a pop-up in the app when one of their jobs needs them (notifications.md §3).
-- Kept on the person's `*` row beside quiet hours; null means the default, on.
alter table notification_preferences add column popups integer check (popups in (0, 1));
