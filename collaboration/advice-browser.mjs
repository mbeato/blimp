// Used with the protocol 2 developers rehearsal (see Phase 21 notes).
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export async function checkAdvice(max, alex, viewer, hosts, frames, login) {
  const ask = async (page, i, expected) => {
    const draft = page.locator(".ch-composer-textarea:visible");
    await draft.fill("@astra unsent");
    await page.getByRole("button", {name:"Suggest a model"}).click();
    await page.getByLabel("Job type").selectOption("build");
    const observed = page.waitForResponse(r => new URL(r.url()).pathname === "/models/advice");
    await page.getByRole("button", {name:"Get suggestion"}).click();
    const response = await observed;
    assert.equal(new URL(response.url()).port, String(hosts[i].port));
    assert.doesNotMatch(await response.text(), /Synthetic private|account_id|@example|weeklyLimit|unsent/);
    await page.locator(".advice-fields [role=status]").filter({hasText:expected}).waitFor();
    console.log(i, await page.locator(".advice-fields [role=status]").textContent());
    await page.getByRole("button",{name:"Close suggestion"}).click();
    assert.equal(await draft.textContent(), "@astra unsent");
  };
  await ask(max, 0, "Fallback: Astra 7");
  await ask(alex, 1, "Try Astra 7");
  const file = hosts[1].home + "/.codex/auth.json";
  const original = readFileSync(file);
  try {
    writeFileSync(file, login("revoked"));
    await ask(alex, 1, "Check AI Accounts");
  } finally { writeFileSync(file, original); }
  assert.equal(await viewer.getByRole("button",{name:"Suggest a model"}).count(), 0);
  assert.doesNotMatch(frames.join(" "), /Try Opus|Try Astra|Synthetic private|@astra unsent|Check AI Accounts/);
  for (const h of hosts) assert.ok(!existsSync(h.home + "/calls"));
}

export async function checkProjectAdvice(page, host) {
  const picker = page.locator(".thread-shell:visible").getByRole("button",{name:"Switch model"});
  await picker.click();
  const menu = page.locator(".model-menu:visible");
  await menu.locator("summary").click();
  await menu.getByLabel("Job type").selectOption("review");
  const response = page.waitForResponse(r => new URL(r.url()).pathname === "/models/advice");
  const before = readFileSync(host.home + "/calls", "utf8");
  await menu.getByRole("button",{name:"Get suggestion"}).click();
  const url = new URL((await response).url());
  assert.equal(url.port, String(host.port));
  assert.equal(url.searchParams.get("writer"), "codex");
  await menu.locator(".advice-fields [role=status]").filter({hasText:"Try Opus"}).waitFor();
  assert.equal(readFileSync(host.home + "/calls", "utf8"), before);
  await page.keyboard.press("Escape");
}
