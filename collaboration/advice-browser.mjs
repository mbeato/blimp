// Used with the protocol 2 developers rehearsal (see Phase 21 notes).
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export async function checkAdvice(max, alex, viewer, hosts, frames, login) {
  const ask = async (page, i, expected) => {
    const draft = page.locator(".ch-composer-textarea:visible");
    const hint = page.locator(".model-advice:visible");
    const observed = page.waitForResponse(r => new URL(r.url()).pathname === "/models/advice");
    await draft.fill("Implement an unsent keyboard shortcut");
    const response = await observed;
    assert.equal(new URL(response.url()).port, String(hosts[i].port));
    assert.doesNotMatch(await response.text(), /Synthetic private|account_id|@example|weeklyLimit|unsent/);
    if (expected) {
      await hint.filter({hasText:expected}).waitFor();
      console.log(i, await hint.textContent());
    } else {
      await page.waitForTimeout(650);
      assert.equal(await hint.count(), 0);
    }
    assert.equal(await draft.textContent(), "Implement an unsent keyboard shortcut");
    await draft.fill("");
    await hint.waitFor({state:"hidden"});
  };
  await ask(max, 0, "Use Opus");
  await ask(alex, 1, "Use Astra 7");
  const file = hosts[1].home + "/.codex/auth.json";
  const original = readFileSync(file);
  try {
    writeFileSync(file, login("revoked"));
    await ask(alex, 1, null);
  } finally { writeFileSync(file, original); }
  assert.equal(await viewer.locator(".model-advice:visible").count(), 0);
  assert.doesNotMatch(frames.join(" "), /Use Opus|Use Astra|Synthetic private|unsent keyboard shortcut/);
  for (const h of hosts) assert.ok(!existsSync(h.home + "/calls"));
}

export async function checkProjectAdvice(page, host) {
  const draft = page.locator(".thread-shell:visible [role=textbox][aria-label=Message]");
  const response = page.waitForResponse(r => new URL(r.url()).pathname === "/models/advice");
  const before = readFileSync(host.home + "/calls", "utf8");
  await draft.fill("Review this diff for regressions");
  const url = new URL((await response).url());
  assert.equal(url.port, String(host.port));
  assert.equal(url.searchParams.get("writer"), "codex");
  await page.locator(".model-advice:visible").filter({hasText:"Opus"}).waitFor();
  assert.equal(readFileSync(host.home + "/calls", "utf8"), before);
  await draft.fill("");
}
