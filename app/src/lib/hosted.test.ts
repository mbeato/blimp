import { expect, test } from "bun:test";
import { invitationCode } from "./hosted";

const code = "bc_inv_" + "a".repeat(64);
const origin = "https://house.test:8443";
test("paste a code or an invitation from this exact installation only", () => {
  expect(invitationCode(" " + code + "\n", origin)).toBe(code);
  expect(invitationCode(origin + "/#join=" + code, origin)).toBe(code);
  for (const other of ["https://house.test", "https://office.test:8443", "https://house.test:8443@other.test", origin + "/other"])
    expect(invitationCode(other + "/#join=" + code, origin)).toBe("");
  expect(invitationCode(origin + "/?join=" + code, origin)).toBe("");
  expect(invitationCode("bc_dev_" + "a".repeat(64), origin)).toBe("");
});
