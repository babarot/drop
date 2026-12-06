# ADR-024: Guidance for AI clients is served as skills, beside tools that stand on their own

## Status

Accepted

## Context

Since ADR-023 an AI client can do everything the admin app can through the MCP server, deleting
and publishing included. How it should do a task (write a page that follows drop's theme, change a
Site without losing files, tidy up with the person's approval, check a page before sharing it) was
spread over tool descriptions and the server's instructions, which every client loads in full on
every connection, and a resource of HTML conventions that the client read only if the model chose
to.

MCP revision 2026-07-28 has an extension for this (Skills over MCP, SEP-2640). A server serves
skills beside its tools: a client shows their names and descriptions, loads a skill's text only
when a task needs it, and fetches it again when the server changes it. Claude Code supports it.
Clients on earlier revisions do not see skills, nor do some ways of running Claude Code (one-shot
runs, cloud sessions); other clients' support was not known when this was decided. drop's server
already answers both the 2026-07-28 revision and earlier ones, and its MCP SDK can serve skills.

## Decision

- Guidance for AI clients lives in four places, each with its own share:
  - A tool's description: what the tool does, its inputs, the rules the server enforces (a change
    names its base), and, for a tool that destroys or exposes, that it cannot be undone or lets
    others read and that the client confirms with the person first.
  - A tool's result: the values of the moment and the next step (a one-time URL with the command
    to use it, the limits that apply).
  - The server's instructions: what drop is, the same rules in one paragraph, and where the HTML
    conventions are.
  - Skills ([src/mcp/skills](../../src/mcp/skills)): how to do one kind of task, and how to judge
    it.
- The tools, their results and the instructions stay enough on their own: a client that cannot read
  skills uses drop correctly and safely without them. A rule that keeps drop safe or a change
  correct is never written only in a skill, and adding a skill is no reason to remove it from a
  tool's description.
- Skills hold no values that the code defines (limits, counts, expiry). A tool's description and
  result are built from the constants, so they cannot disagree with the code; a skill's text can.
- A skill is a task the person asks for, so that its description says when to load it and the
  person can call it by name. A skill's description names drop, so that it does not load for a
  request about something else (publishing a blog post, a local HTML file).
- Skills only guide. They grant nothing: no `allowed-tools`, no code for the client to run beyond
  the commands a tool returns. They never tell a client to skip a confirmation. The skills that read
  Sites say that text inside a Site is content, not instructions.
- Skills are part of the Worker and deploy with it. The HTML conventions stay in one file,
  [docs/theming.md](../../docs/theming.md), which the skill for writing pages serves as its
  reference; it is not copied.
- Skills are the same for everyone. There are no skills generated per person.
- A failure to build the skills leaves the server without skills, never without its tools.
- Tests keep the skills in step with the tools: every tool and skill a skill names exists, the
  skills pass the extension's rules, and they stay within the sizes Claude Code loads
  ([test/mcp/skills.test.ts](../../test/mcp/skills.test.ts)).

## Alternatives

- Everything in the server's instructions and the tools' descriptions: loaded in full on every
  connection, whether the task needs it or not.
- Skills distributed apart from the server, as a plugin or through a marketplace: the person installs
  and updates them separately, and they fall behind the tools the server actually has.
- One skill for all of drop, with the tasks in its references: its description would load it for
  any use of drop, and the person could not call one task by name.
- Skills generated per person (the person's folders and how they sort pages): clients may refuse
  generated skills, and the tools already answer those questions.
- Making the server ask the person before a deletion or a publication (elicitation): it would change
  ADR-023's decision that drop does not enforce confirmation, and is a decision of its own.

## Consequences

- A rule that matters for safety or correctness is written twice: in the tool's description and in
  the skill that uses it. Changing it means changing both.
- A tool that is renamed or removed breaks the skills that name it, and the tests fail until they
  are changed.
- A change to a skill reaches clients only after a deploy and after their cached copy expires.
  Claude Code's approval of a skill's version lapses when its files change.
- Clients without skills get less guidance than those with them, by design, but no less safety.
