ALTER TABLE indicators ADD COLUMN dd252 REAL;
--> statement-breakpoint
ALTER TABLE indicators ADD COLUMN support REAL;
--> statement-breakpoint
ALTER TABLE indicators ADD COLUMN resistance REAL;
--> statement-breakpoint
ALTER TABLE alerts ADD COLUMN event_type TEXT NOT NULL DEFAULT 'intraday';
--> statement-breakpoint
ALTER TABLE alerts ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
--> statement-breakpoint
ALTER TABLE alerts ADD COLUMN state_key TEXT;
--> statement-breakpoint
ALTER TABLE alerts ADD COLUMN first_triggered_at INTEGER;
--> statement-breakpoint
ALTER TABLE alerts ADD COLUMN peak_value REAL;
--> statement-breakpoint
ALTER TABLE alerts ADD COLUMN current_value REAL;
--> statement-breakpoint
CREATE TABLE fundamentals (
  symbol TEXT PRIMARY KEY,
  pe REAL,
  forward_pe REAL,
  pe_percentile REAL,
  earnings_summary TEXT,
  guidance TEXT,
  estimate_change TEXT,
  source TEXT NOT NULL DEFAULT '',
  as_of TEXT,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE judgments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  content TEXT NOT NULL,
  basis_price REAL,
  basis_dd REAL,
  judged_date TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'report',
  ret_1d REAL,
  ret_5d REAL,
  ret_20d REAL,
  created_at INTEGER NOT NULL
);
