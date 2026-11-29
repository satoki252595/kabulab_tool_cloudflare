CREATE TABLE `stock_sync_failures` (
	`code` text NOT NULL,
	`trading_date` text NOT NULL,
	`category` text NOT NULL,
	`error` text NOT NULL,
	`run_id` text NOT NULL,
	`observed_at` text NOT NULL,
	PRIMARY KEY(`code`, `trading_date`)
);
