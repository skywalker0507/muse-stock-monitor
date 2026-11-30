UPDATE watchlist SET grp = 'core' WHERE symbol IN ('QQQM', 'VOO') AND grp <> 'core';
--> statement-breakpoint
ALTER TABLE fundamentals ADD COLUMN pe_period TEXT;
--> statement-breakpoint
ALTER TABLE fundamentals ADD COLUMN pe_source TEXT;
--> statement-breakpoint
ALTER TABLE fundamentals ADD COLUMN pe_valid INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE fundamentals ADD COLUMN pe_note TEXT;
--> statement-breakpoint
ALTER TABLE fundamentals ADD COLUMN eps_period TEXT;
--> statement-breakpoint
ALTER TABLE fundamentals ADD COLUMN quality_note TEXT;
--> statement-breakpoint
CREATE TABLE evolution_items (
  code TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '待办',
  priority TEXT NOT NULL DEFAULT '中',
  impact TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  acceptance TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  discovered_at TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
