-- A webhook's signature is an HMAC keyed with the secret itself, so the server keeps the secret encrypted
-- (under the node key) beside the SHA-256 it compares bearer tokens with.
alter table automations add column webhook_secret_ciphertext blob;
alter table automations add column webhook_secret_nonce blob;
