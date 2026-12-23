import { strict as assert } from "node:assert";
import { existsSync, readFileSync, renameSync } from "node:fs";

export async function checkSpec(page, hosts, box, shot) {
  const [owner, other] = hosts;
  const button = name => page.getByRole("button", { name, exact: true });
  const brief = "Draft a spec for sorting my reading list";
  const calls = owner.home + "/spec-calls";
  const linger = () => process.env.SPEC_VIDEO && page.waitForTimeout(1500);
  if (process.env.SPEC_VIDEO) console.log("Demo begins", Date.now());
  await box.fill(brief);
  await button("Draft & review").click();
  await button("Start draft & review").waitFor();
  await shot("spec-confirm");
  await button("Cancel").click();
  assert.ok(!existsSync(calls));
  assert.equal(await box.textContent(), brief);
  await button("Draft & review").click();
  // The daemon commits but the renderer loses its acknowledgement.
  await page.route(/\/specs\/[a-f0-9-]+$/, async route => {
    if (route.request().method() !== "POST") return route.continue();
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    await route.abort();
  }, {times:1});
  await linger();
  const confirmation = page.waitForRequest(r => r.method() === "POST" && r.url().includes("/specs/"));
  await button("Start draft & review").click();
  const request = await confirmation;
  const url = new URL(request.url());
  assert.equal(url.port, String(owner.port));
  assert.ok(!JSON.stringify(request.postDataJSON()).includes("Synthetic private"));
  await button("Draft").waitFor();
  await shot("spec-progress");
  await page.reload();
  await button("Revision").waitFor();
  assert.equal(await box.textContent(), brief);
  await button("Revision").click();
  await page.getByText(/Order books by author, then by title/).waitFor();
  await page.getByText(/Confirm locale for sorting/).waitFor();
  await shot("spec-revision");
  await linger();
  await button("Close").click();
  await page.reload();
  await button("Review").click();
  await page.getByText(/Specify a tie-breaker/).waitFor();
  await linger();
  await button("Close").click();
  await button("Revision").click();
  await page.getByText(/Order books by author, then by title/).waitFor();
  await linger();
  await button("Close").click();
  if (process.env.SPEC_VIDEO) console.log("Demo ends", Date.now());
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n").map(v => JSON.parse(v)), [
    { model:"claude-sonnet-5-6", input:{brief} },
    { model:"claude-opus-9-1", input:{brief, draft:"# Reading list\n\nOrder books by author."} },
    { model:"claude-sonnet-5-6", input:{brief, draft:"# Reading list\n\nOrder books by author.", findings:"Specify a tie-breaker for books by the same author."} },
  ]);
  const headers = {Authorization:"Bearer " + other.token};
  for (const method of ["GET","POST"]) {
    const options = {method, headers, body: method === "POST" ? request.postData() : undefined};
    assert.equal((await fetch(url, options)).status, 401);
    const local = new URL(url.pathname, "http://127.0.0.1:" + other.port);
    const response = await fetch(local, options);
    if (method === "GET") assert.deepEqual(await response.json(), []);
    else assert.equal(response.status, 409);
  }
  assert.ok(!existsSync(other.home + "/spec-calls"));
  await button("Draft & review").click();
  await button("Start draft & review").click();
  await button("Stop spec").waitFor();
  await button("Draft").waitFor();
  await button("Stop spec").click();
  await page.getByText("Stopped", {exact:true}).waitFor();
  await page.waitForTimeout(1650);
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 4);
  await button("Draft & review").click();
  await button("Start draft & review").click();
  await button("Stop spec").waitFor();
  await button("Draft").waitFor();
  const login = owner.home + "/claude.json";
  renameSync(login, login + ".disabled");
  try {
    await page.getByText("Needs you", {exact:true}).waitFor();
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 5);
    await button("Draft & review").click();
    await page.getByText(/No eligible pair/).waitFor();
    assert.equal(await button("Start draft & review").count(), 0);
    await button("Cancel").click();
  } finally { renameSync(login + ".disabled", login); }
  await box.fill("");
  console.log("Private spec reopened. Three isolated turns. Other identity denied.");
}
