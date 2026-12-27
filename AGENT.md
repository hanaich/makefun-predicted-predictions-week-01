# AGENT.md — predicted-predictions-week-01

- Sandbox entrypoint `main.ts` only copies `PREDICTED.json` to `/output/`;
  no network, no secrets (`env_secrets: false`). Never commit API keys.
- Live bot `bot/bot.mjs` runs on the entrant's machine vs https://api.predicted.gg
  with `CT_API_KEY` + `RACE_COMMIT8`; orders tagged `mf1.<commit8>.<n>`,
  `asset_class: "prediction"` only (bind order excepted).
- Strategy core `bot/strategy.mjs` is pure and unit-tested; change sizing or
  guardrails there, keep tests green twice identical before any resubmit.
- Objective: maximize MPPM(gamma=10) — steady small edges, hard caps, daily
  brake; never chase variance. Gates: >=10 window fills, >=80% tagged,
  prediction-only fills, avatar + logical name kept through the deadline.
