-- Message text stays immutable, with one exception: the text of a message its
-- sender deleted may be erased (docs/product.md, "Content people deleted").
CREATE OR REPLACE FUNCTION public.message_content_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.body IS DISTINCT FROM OLD.body
    AND NOT (NEW.body = '' AND OLD.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Message content is immutable';
  END IF;
  RETURN NEW;
END;
$$;
