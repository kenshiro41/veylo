CREATE TABLE `write_budgets` (
	`scope` text PRIMARY KEY NOT NULL,
	`window` integer NOT NULL,
	`used` integer NOT NULL,
	`capacity` integer NOT NULL,
	CONSTRAINT "write_budget_exceeded" CHECK("write_budgets"."used" <= "write_budgets"."capacity")
);
