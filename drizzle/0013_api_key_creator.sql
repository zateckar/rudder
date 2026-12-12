-- Written by hand: drizzle-kit generated this ADD without the ON DELETE clause
-- the schema declares, and the cascade is what removes a user's keys with them.
ALTER TABLE `api_keys` ADD `created_by` text REFERENCES users(id) ON DELETE cascade;
