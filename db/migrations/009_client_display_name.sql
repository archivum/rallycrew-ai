-- A short company name for screens the client sees (the console header), e.g. "TaxAtoZ".
-- Falls back to legal_name when unset.
ALTER TABLE clients ADD COLUMN display_name text;
