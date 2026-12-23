CREATE TABLE discount_codes (
  code TEXT PRIMARY KEY COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value INTEGER NOT NULL CHECK (value > 0 AND (kind = 'fixed' OR value <= 90)),
  last_day TEXT NOT NULL CHECK (last_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  max_uses INTEGER NOT NULL CHECK (max_uses > 0),
  uses INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE orders ADD COLUMN code TEXT REFERENCES discount_codes (code);
ALTER TABLE orders ADD COLUMN discount INTEGER NOT NULL DEFAULT 0;
