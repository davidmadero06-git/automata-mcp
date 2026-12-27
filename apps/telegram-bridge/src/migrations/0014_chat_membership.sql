-- chats.is_member: whether this account is in the channel or supergroup, as
-- Telegram last said. A public channel can be read by anyone, so a restart kept
-- fetching ones the account had left. NULL for other chats, and until Telegram
-- next says (the channel's own entity, in an update, a difference or the dialog
-- list).
--
-- Only touches the catalog. The lock wait is capped as in 0012.
SET LOCAL lock_timeout = '5s';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS is_member boolean;
SET LOCAL lock_timeout = DEFAULT;
