ALTER TABLE recurring_reminders ADD COLUMN IF NOT EXISTS max_cost_usd numeric(10, 2);
ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS max_cost_usd numeric(10, 2);
