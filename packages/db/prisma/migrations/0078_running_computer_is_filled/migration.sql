CREATE FUNCTION computer_runs_filled() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  DELETE FROM computer_meta WHERE computer = NEW.computer AND key IN ('unfilled', 'save_unreadable');
  RETURN NULL;
END $$;
CREATE TRIGGER computer_runs_filled AFTER INSERT OR UPDATE ON computer_meta
  FOR EACH ROW WHEN (NEW.key = 'state' AND NEW.value = 'running')
  EXECUTE FUNCTION computer_runs_filled();
