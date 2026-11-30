ALTER TABLE quotes ADD COLUMN observed_at_ms INTEGER;
--> statement-breakpoint
ALTER TABLE daily_bars ADD COLUMN verified_at_ms INTEGER;
--> statement-breakpoint
ALTER TABLE indicators ADD COLUMN quote_observed_at_ms INTEGER;
--> statement-breakpoint
UPDATE quotes SET observed_at_ms = updated_at WHERE observed_at_ms IS NULL;
--> statement-breakpoint
UPDATE indicators SET quote_observed_at_ms = (SELECT q.observed_at_ms FROM quotes q WHERE q.symbol = indicators.symbol) WHERE quote_observed_at_ms IS NULL;
--> statement-breakpoint
UPDATE daily_bars SET verified_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE verified_at_ms IS NULL;
