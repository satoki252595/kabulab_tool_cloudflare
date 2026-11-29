CREATE TABLE `yuho_issued_shares` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`doc_id` text NOT NULL,
	`doc_type_code` text NOT NULL,
	`form_code` text,
	`period_end` text NOT NULL,
	`basis_kind` text NOT NULL,
	`basis_date` text NOT NULL,
	`metric` text NOT NULL,
	`share_scope` text NOT NULL,
	`class_key` text NOT NULL,
	`shares` integer NOT NULL,
	`disclosed_at` integer NOT NULL,
	`submit_date_time` text NOT NULL,
	`source_zip_sha256` text NOT NULL,
	`archive_page_id` text,
	`license_tag` text NOT NULL,
	`fetched_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `yuho_issued_shares_doc_fact_uq` ON `yuho_issued_shares` (`doc_id`,`metric`,`basis_kind`,`class_key`);--> statement-breakpoint
CREATE INDEX `yuho_issued_shares_code_disclosed_idx` ON `yuho_issued_shares` (`code`,`disclosed_at`);--> statement-breakpoint
CREATE INDEX `yuho_issued_shares_code_period_idx` ON `yuho_issued_shares` (`code`,`period_end`);--> statement-breakpoint
CREATE TABLE `yuho_issued_shares_docs` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`doc_type_code` text NOT NULL,
	`period_end` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`fact_count` integer NOT NULL,
	`source_zip_sha256` text,
	`processed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `yuho_issued_shares_docs_code_period_idx` ON `yuho_issued_shares_docs` (`code`,`period_end`);