update memory_maintenance
set reason = 'candidate', next_attempt_at = 0
where status = 'pending' and reason = 'budget';

delete from space_settings where key = 'memory.daily_budget';
