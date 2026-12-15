-- A clinic's WhatsApp Business connection (Meta Embedded Signup). One per clinic. The access token is stored encrypted (AES-GCM, key held as a Worker secret), never returned to the browser.
CREATE TABLE whatsapp_connection (
  clinic_id        uuid PRIMARY KEY REFERENCES clinic (id) ON DELETE CASCADE,
  state            text NOT NULL CHECK (state IN ('connected', 'needs_attention', 'disconnected')),
  waba_id          text,
  phone_number_id  text,
  display_phone    text,
  business_name    text,
  token_enc        text,
  connected_at     timestamptz,
  checked_at       timestamptz,
  last_error       text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (state <> 'connected' OR (waba_id IS NOT NULL AND phone_number_id IS NOT NULL AND token_enc IS NOT NULL))
);
