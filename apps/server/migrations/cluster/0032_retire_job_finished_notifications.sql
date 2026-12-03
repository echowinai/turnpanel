-- Keep historical inbox entries and cancel any completion alerts still queued for delivery.
-- Migration 0031 also assigned this kind to older failure, usage pause and automation alerts.
delete from notification_deliveries
 where state = 'pending'
   and notification_id in (
     select id from notifications where kind = 'job.finished' and title = 'A job finished'
   );

delete from notification_rules where kind = 'job.finished';
