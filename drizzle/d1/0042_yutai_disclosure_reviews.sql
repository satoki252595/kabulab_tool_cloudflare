CREATE TABLE `yutai_disclosure_reviews` (
	`tdnet_id` text PRIMARY KEY NOT NULL,
	`stock_id` integer NOT NULL,
	`text_sha256` text NOT NULL,
	`outcome` text NOT NULL,
	`reason` text NOT NULL,
	`recheck_on` text,
	`contract_version` text NOT NULL,
	`reviewed_at` integer DEFAULT (unixepoch()) NOT NULL
);
