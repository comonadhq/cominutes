# B10/S1 ExternalMcp acceptance

- [criterion:MCP-OAUTH-1] The OAuth 2.1 client uses S256 for PKCE. The client binds the token to the requested resource.
- [criterion:MCP-APPROVAL-1] A1 requires the vault owner to approve each write. The gateway rejects changed arguments and accepts each approval only once.
- [criterion:MCP-TAINT-1] A2 requires the owner to acknowledge each LocalOnly recording before an external call. The gateway blocks the transfer of LocalOnly text to a cloud provider unless the owner grants an override.
- [criterion:MCP-AUDIT-1] The gateway removes secrets from audit metadata and error messages. SQLite rejects updates and deletes in `api_audit_log`.
