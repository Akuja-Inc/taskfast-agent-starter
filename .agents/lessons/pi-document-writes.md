# Writing to a Pi document

- A Pi document draft stores a copy of an assigned object, so `(doc.map ??= {})[key] = value` writes to the discarded original and the key is lost. Assign the object in one statement, then write `doc.map[key]`. (chord 1.9.0, issue #328)
