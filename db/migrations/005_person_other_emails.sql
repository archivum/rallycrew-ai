-- A person can write from more than one email address (e.g. personal and business).
-- people.email stays the main one (used to contact them); other_emails are also
-- recognised as them. Stored lowercased.
ALTER TABLE people ADD COLUMN other_emails text[] NOT NULL DEFAULT '{}';
CREATE INDEX people_other_emails_idx ON people USING gin (other_emails);
