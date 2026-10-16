-- App push (the native client program). Delivery obligations commit in the
-- same transaction as the event, like browser push (0014). No backfill.

-- Every live app device of the recipient owes a push for a new notification.
CREATE TRIGGER notification_enqueue_device_push AFTER INSERT ON notification
BEGIN
  INSERT INTO push_device_delivery (device_id, notification_id)
  SELECT device.id, NEW.id
  FROM push_device AS device
  JOIN session ON session.id = device.session_id
  WHERE device.user_id = NEW.recipient_id
    AND session.expires_at > cast(unixepoch('subsec') * 1000 as integer);
END;
--> statement-breakpoint
-- Every live app device of every other joined member owes one push per
-- conversation: a newer message replaces the pending one and restarts its
-- schedule, which is how a burst collapses. Requests, read state and blocks
-- are rechecked when the push is sent.
CREATE TRIGGER message_enqueue_device_push AFTER INSERT ON message
BEGIN
  INSERT INTO push_device_message (device_id, conversation_id, message_id)
  SELECT device.id, NEW.conversation_id, NEW.id
  FROM conversation_participant AS participant
  JOIN push_device AS device ON device.user_id = participant.user_id
  JOIN session ON session.id = device.session_id
  WHERE participant.conversation_id = NEW.conversation_id
    AND participant.user_id <> NEW.sender_id
    AND participant.membership = 'joined'
    AND session.expires_at > cast(unixepoch('subsec') * 1000 as integer)
  ON CONFLICT (device_id, conversation_id) DO UPDATE SET
    message_id = excluded.message_id,
    attempts = 0,
    next_attempt_at = excluded.next_attempt_at,
    lease = NULL;
END;
