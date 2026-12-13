# Documentation for AI agents

Spyglass documentation is written so that a coding agent can read it without a browser. Every page is available as Markdown, and the full documentation is in one file.

## Files

| URL | Contents |
|---|---|
| [/llms.txt](https://spyglass-roan.vercel.app/llms.txt) | An index of the documentation, with a link to each page as Markdown. |
| [/llms-full.txt](https://spyglass-roan.vercel.app/llms-full.txt) | Every page, in one Markdown file. |
| [/skill.md](https://spyglass-roan.vercel.app/skill.md) | The agent skill: how to set up the CLI and run a job safely. |
| `/docs/<page>.md` | One page as Markdown. For example, `/docs/cli-reference.md`. |

Any docs page also answers a request with `Accept: text/markdown`, for example:

```bash
curl -s -H "accept: text/markdown" https://spyglass-roan.vercel.app/docs/cli-reference
```

## Copy a page

Every docs page has a **Copy page** button. It copies the whole page as Markdown, with the commands and the outputs as they are written.

## Example prompts

Use one of these in Claude Code, Codex or another agent:

```text
Read https://spyglass-roan.vercel.app/llms.txt, then read the Quickstart and the CLI reference. Set up Spyglass on this machine. Ask me before you upload any file or spend credits.
```

```text
Read https://spyglass-roan.vercel.app/llms-full.txt. Estimate the cost of labeling ./clips with the objects "person" and "bicycle". Do not run annotate.
```

## What the documentation promises to agents

- Every command, option and exit code is listed in the [CLI reference](/docs/cli-reference).
- Every HTTP endpoint is listed in the [API reference](/docs/api-reference).
- Every limit and error code is listed in [Limits and errors](/docs/limits-and-errors).
