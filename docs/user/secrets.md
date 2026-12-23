# Secrets

## Save a secret

In the web or desktop app, select the environment that should hold the secret. Open **Settings → Secrets → Add secret**. Enter a name such as `Campus reports` and type or paste the secret. You can paste multiple lines. Agents can list the names, so keep private information out of the name.

Harness encrypts the value in that environment. You can replace the value in Settings but cannot reveal it there. You can store any text secret, including a file password or database key. The built-in tool currently supports authenticated HTTPS requests. Saving a password alone does not let an agent open files, connect to databases or read the value in a shell.

## Approve a request

Ask the agent to use a saved secret by name. For example, “Use Campus reports to get the first page from https://api.example.org/v1/reports using a Bearer token.” The agent proposes the request based on your instructions or the service’s documentation. Harness adds the header. A Bearer token goes in `Authorization`, while `X-API-Key` and `Api-Key` take the value directly. HTTP use requires a single line of 8 to 4,096 printable ASCII characters without spaces.

Check the **full address, authentication header and request body** in the thread, even in Full Access mode. Approve only services you trust. The service receives the secret, and the agent receives the response, which may include sensitive data. Harness blocks redirects and private network addresses. It also withholds responses that visibly repeat the secret in common formats.

- **Allow once** approves just the displayed request.
- **Allow reads for 4 hours** or **Allow reads across the thread** lets the main thread and all its active local subagents repeat GET and HEAD requests with that secret at the same host, port, path and header. This includes the parent and other local subagents when a subagent asks first. Query parameters can change, for example to fetch the next page. A different path or header needs a new approval. Writes always ask.
- **Deny** cancels the request. An unanswered request expires after five minutes.

Approvals stay in the originating environment. Other threads, forks, linked agents, scheduled tasks and workflows do not inherit them. Start with a fresh message from the app if a turn was interrupted, edited by another agent or mixed with automated messages.

Settling or archiving the thread, changing modes or restarting the server ends reuse. **Revoke approvals** keeps the secret and ends access. Editing or deleting a secret also cancels approvals. Existing secrets with a saved destination and header keep those restrictions. Revoking access cannot undo a request already sent. To invalidate the secret itself, revoke it with the service that issued it.

The following 1Password features are available in builds with secret providers enabled.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Enter a name and the 1Password account shorthand, sign-in address (without `https://`), or ID from `op account list`.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your 1Password provider and paste a reference like `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If 1Password is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- Removing a secret provider clears fields referencing it in T3 Code without touching 1Password.

## When an agent asks for a secret

When an agent calls `request_secret`, T3 Code displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

- Enter a value (or pick a 1Password reference if configured and permitted) and click **Save securely**, or **Decline**.
- Values never appear in conversation history. For T3 tools, the secret is passed directly without exposing it to the agent; for shell commands, the card tells you that the value is written to a private temporary file readable by the agent's commands for ~24 hours.
