# Agent notes

Verify changes with:

```
bun run typecheck && bun run lint && bun run lint:boundaries && bun run format:check && bun run test && bun run build
```

Packages under `src/packages/` expose root entry points and private subfolders (`lib/`, `tests/`).
