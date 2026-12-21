// Synthetic policy and account-local usage for a disposable project-machine.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { openUsage } from "../src/usage/db";
import { codexAccount } from "../src/usage/scan";
import { saveLimits } from "../src/usage/statusline";

export function adviceFixture(home: string, full: boolean) {
  const base = home + "/daemon";
  const usage = base + "/usage";
  const now = Date.now();
  const auth = home + "/.codex/auth.json";
  if (!JSON.parse(readFileSync(auth, "utf8")).tokens)
    writeFileSync(auth, JSON.stringify({auth_mode:"chatgpt", tokens:{account_id:"team"}}));
  const codex = { kind:"codex", model:"gpt-7-astra", effort:"high" };
  const claude = { kind:"claude", model:"claude-opus-9-1", effort:"high" };
  const evidence = "Synthetic private fixture";
  writeFileSync(home + "/.codex/models_cache.json", JSON.stringify([{slug:codex.model, display_name:"Astra 7"}]));
  writeFileSync(base + "/model-routing.json", JSON.stringify({ version:1, routes:{
    build:{primary:claude, backup:codex, evidence:"Opus fastest. " + evidence}, plan:{primary:claude, evidence},
    review:{primary:codex, backup:claude, evidence}, optimize:{primary:codex, evidence},
  }}));
  const db = openUsage(usage)!;
  try {
    const row = db.query("insert into rows values (?, ?, ?, '', 0, '', 1, 10, 5, 0, 0, 0)");
    const hour = Math.floor(now / 3_600_000);
    const account = codexAccount("team");
    row.run(hour, account, codex.model);
    const resets_at = Math.floor(now / 1000) + 86400;
    db.run("insert into meta values ('codexLimit', ?)", [JSON.stringify({ at:now, account,
      secondary:{used_percent:36, window_minutes:10080, resets_at} })]);
    if (!full) return;
    const file = home + "/claude.json";
    if (!existsSync(file)) {
      writeFileSync(file, JSON.stringify({loggedIn:true, authMethod:"claude.ai", email:"test@example.invalid"}));
      writeFileSync(home + "/claude", '#!/bin/sh\n[ "$*" = "auth status --json" ] || exit 1\ncat "$HOME/claude.json"\n', {mode:0o700});
    }
    const { email } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(home + "/.claude.json", JSON.stringify({ oauthAccount:{accountUuid:"fixture", emailAddress:email} }));
    row.run(hour, "fixture", claude.model);
    saveLimits({ rate_limits:{seven_day:{used_percentage:41, resets_at}} }, {usage, account:"fixture", accounts:base + "/accounts"});
  } finally { db.close(); }
}
