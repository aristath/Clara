---
name: "Fetch Unprocessed Chat Reactions"
type: "shell"
timeout: 0
description: "Fetch recent unprocessed chat reactions with surrounding conversation context."
---
sqlite3 @/.sessions.sqlite -json "SELECT r.type, m.content AS message_content, (SELECT json_group_array(json_object('role', c.role, 'content', c.content)) FROM messages c WHERE c.session_id = m.session_id AND c.id BETWEEN m.id - 5 AND m.id + 5 ORDER BY c.created_at ASC) AS context_window FROM reactions r JOIN messages m ON m.id = r.message_id WHERE r.processed = 0 ORDER BY r.created_at DESC LIMIT 200"