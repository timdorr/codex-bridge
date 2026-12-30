# Codex Bridge

- Keep this a single private package for one Linux user in WSL. Use mise, Node 26, pnpm 12 and strict TypeScript 7.1. Run ESM source directly with explicit `.ts` imports and erasable syntax.
- Prefer functions, small modules, Node built-ins, descriptive names and straightforward control flow. Use named types where they clarify the code. Write JSDoc for public APIs and non-obvious behavior.
- Use single quotes, no semicolons, two spaces, 120 columns and explicit type imports. Group imports as in Redux Waypoint. Separate logical steps with blank lines and keep related guards and lookups together.
- Run `pnpm format` and `pnpm check`. Deliberately skip tests. Do not add test files, fixtures, frameworks, coverage, test scripts or CI.
- Use the installed Codex protocol and the shared daemon. Never manage its lifecycle, change permission settings, answer approvals, or read session files. Inspect existing threads read-only during setup.
- Keep project access scoped to configured roots and HTTP bound to loopback. Never log prompt text, results or credentials. Keep `.env`, `config.json` and runtime state out of Git.
