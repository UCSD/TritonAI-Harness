# Team memory and skills

Teams joins three owners that must not trust each other's cached answers: the campus account
service (who belongs to a team), SharePoint through Microsoft Graph (the files), and this
environment (which local projects are linked). The rules below hold across all of them.

## Access

- A project link is local metadata, not a permission. Every operation rechecks the campus identity,
  membership, role, and the exact storage folder recorded with the link.
- Only a definite answer ends access: signed out, another account, not a member, archived, or the
  folder refused. When a check can't complete, reads and copies stay as they are and sends fail.
- Team text in a message is issued by the server and bound to that message. It is rechecked right
  before each provider or model request, because a queued message can outlive its sender's access.
  Text derived from such a message, such as a side chat digest or a generated title, needs the same
  check or must leave the message out.
- Team content is never written into workspaces, provider homes, or installed skills. A skill
  reaches an agent only as message text, in a project where that sender turned it on. Its files are
  unpacked only into Harness's own folder, under the attachments folder agents can already read,
  and only for a sender who allowed its scripts.

## Skills

- A skill that is on follows the team's copy: an edit reaches everyone's next message without
  approval. Any member can therefore change what teammates' agents are told. David chose this over
  approving each version (2026-12-29); the composer names the editor and shows the change instead.
- Scripts are the exception, because they run as the user. Each user allows exact script contents,
  and a version with other scripts waits while the last allowed text and files stay in use together.
  Anything not known to be inert counts as a script, so an unfamiliar file type asks rather than
  slips through.
- A skill's document names its files by hash, so its version covers them and files swapped in
  SharePoint are refused. Files are saved before the document that names them and older ones removed
  after, so a reader never finds a document without its files for long.
- A shared skill moves one way, from its owner's file to the team. The other way would let a team
  edit install instructions on someone's computer.
- An update is written only over the text Harness last saved. Anything else is a teammate's edit,
  which stays until the owner chooses to replace it.
- An edited file is published only once it holds still for a pass, so a half-written edit from an
  agent or editor doesn't reach the team.

## Daily memory

- Only this device writes its own daily file. Only work in linked projects, done after the link
  began sharing and in threads still shared, reaches the summarizing model. The model can read no
  file here: thread text can carry instructions, and its answer goes to a whole team.
- Side chats, delegated tasks, and workflow steps on this environment follow the Don't share and
  deletion of the thread they started from. A fork copies the choice when made, then has its own.
- An agent's answer can quote another team's copy, so the summary leaves out what came from team
  notes. Only the prompt enforces that; the memory evals cover it.
- The local record keeps the text last published for each thread. Unlinking a project keeps
  published text and never adds to it; choosing Don't share removes it. Unpublished text from a
  thread that no longer qualifies is dropped for good, even if the thread qualifies again.
- When access ends, published files stay with the team. The record waits, unused, until the same
  account returns, as it does after signing out; another account never reads or writes with it.
- Sharing starts over when access returns, as if the project were linked again. Work done while the
  account was out of the team is never shared.
- A new file is reserved empty and memory is written only with `If-Match`. Otherwise a write whose
  answer was lost could recreate a file that was removed.

## Local copies

- Copies are read-only and never sync to OneDrive. Team work holds its own lock, so a slow team
  folder can't delay personal memory and a slow summary can't delay a withdrawal.
- Daily memory grows by a file per member each day, so a pass lists recent months plus older months
  that a member's change marker reports. A month that wasn't listed is unknown, not deleted.
