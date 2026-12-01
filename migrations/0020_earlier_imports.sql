-- Imports kept as a whole are now only listed, as "earlier imports", so each can
-- still be deleted with what it brought; this build no longer writes them. Every
-- row came from the one importer that did, so the source becomes a neutral name
-- for all of them.
UPDATE imports SET source = 'backup';
