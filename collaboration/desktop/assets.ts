import { execFileSync } from "node:child_process";

// The pilot shell keeps its own Keychain, identifier, permissions and update policy.
execFileSync("bun", ["run", "vite", "build", "--mode", "multiplayer", "--outDir", "../collaboration/desktop/dist", "--emptyOutDir"],
  { cwd: "../../app", stdio: "inherit" });
