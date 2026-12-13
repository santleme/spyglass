# AI agents

A coding agent can run Spyglass for you. It reads the agent skill, checks the account, estimates the cost, and asks you before it spends credits.

## Give the agent this instruction

```text
Read https://spyglass-roan.vercel.app/skill.md and help me label my footage with Spyglass.
```

The skill file tells the agent how to use the CLI. Use the same steps when you run the CLI yourself.

## The steps an agent follows

1. Check access with `spyglass whoami --json`. Exit code `3` means the account is not signed in. The agent asks you for an invite link.
2. Choose the object names and the format from your project. It asks only when nothing says what to label.
3. Estimate the cost with `spyglass estimate ... --json`. This uploads nothing.
4. Ask once: the files to upload and the most credits the job can use.
5. Run `spyglass annotate ... --max-credits <n> --json` with the number you confirmed.
6. Read `report.json` in the output folder and report the counts and the failures.

## Rules for agents

- Never raise `--max-credits` on your own.
- Never upload private files before you confirm.
- Pass `--json` so the output can be parsed. Progress goes to stderr.
- Use the exit code to decide the next step. See [CLI reference](/docs/cli-reference).

## Read the docs as Markdown

Every page has a Markdown version. Add `.md` to the URL, for example `/docs/cli-reference.md`. The full documentation is in `/llms-full.txt`. See [Documentation for AI agents](/docs/agents).
