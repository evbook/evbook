-- The MCP server's on/off switch (docs/mcp.md), now a setting the owner flips in
-- Settings → Features rather than a deploy-time variable. Off until they do.
ALTER TABLE settings ADD COLUMN mcp_enabled INTEGER NOT NULL DEFAULT 0;
