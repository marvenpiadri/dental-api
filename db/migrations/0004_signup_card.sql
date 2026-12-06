-- The owner's chosen password, encrypted (AES-GCM, key = Worker secret SIGNUP_CARD_KEY), kept ONLY while the sign-up is pending so the operator
-- can hand it over once on a credentials card. Deleted at approval, with the clinic, and by the hourly purge after 30 days.
CREATE TABLE signup_card (
  clinic_id uuid PRIMARY KEY REFERENCES clinic(id) ON DELETE CASCADE,
  sealed text NOT NULL CHECK (length(sealed) <= 1000),
  created_at timestamptz NOT NULL
);
