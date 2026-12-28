-- How long a model call waited for the gateway's first byte (body chunk), in
-- ms: the time to first token on a stream — what the hub's call audit could
-- not tell apart from the stream's own length before (`ms` is the whole call).
-- NULL for a call that never got a byte (refused, failed before the answer).
ALTER TABLE `model_call_audit`
  ADD COLUMN `first_byte_ms` BIGINT NULL;
