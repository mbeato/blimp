// Lines from a real agy 1.5.28 log (probe on 2026-12-10), conversation ids replaced.
const ID = "0000aaaa-1111-2222-3333-444455556666";

export const agyLog = {
  start: (pid: number) => `I1210 23:07:24.540983      32 server.go:3342] Starting language server process with pid ${pid}`,
  input: `I1210 23:09:16.034905    5453 input_loop.go:158] HandleUserInput called with text: "Run exactly this one shell command: python3 -c 'print(6*7)' . Do nothing else."`,
  surfaceBash: (step: number) => `I1210 23:09:25.319361    3082 tool_confirmation_manager.go:278] Surfacing tool confirmation: "Bash" at step ${step}`,
  respond: (step: number, approved: boolean) =>
    `I1210 23:09:40.046054     206 input_loop.go:1173] Responding to tool confirmation: convID=${ID}, stepIdx=${step}, approved=${approved}, sandboxOverride=false, scope=PERMISSION_SCOPE_UNSPECIFIED, persistGrants=[], denyGrants=[]`,
  confirmed: (step: number, approved: boolean) =>
    `I1210 23:09:40.046230    6195 server.go:3121] Tool confirmation for conversation ${ID} step ${step} (type=*gemini_coder_go_proto.Step_Generic approved=${approved})`,
  cancelInvocation: `I1210 23:10:16.198547    7055 rpcs_backend.go:994] CancelCascadeInvocation requested: cascade_id="${ID}" kill_background_tasks=false client="unknown" remote_control=false rc_transport=TRANSPORT_UNSPECIFIED rc_user_agent="" peer="" user_agent=""`,
  cancelResponse: `I1210 23:10:56.712822    7750 conversation_manager.go:2890] Cancelling in-progress response for conversation ${ID}`,
  cancelCascade: `I1210 23:10:56.712936    7750 cascade_manager.go:3057] Cancel requested for cascade ${ID} (kill_background_tasks=false)`,
  interruptCleared: `I1210 23:10:56.713219     206 input_loop.go:695] Interrupt cleared pending tool confirmation: "Bash"`,
  surfaceQuestion: (step: number) => `I1210 23:11:21.282575    7754 conversation_manager.go:2243] Surfacing ask_question at step ${step}`,
  answered: (step: number) => `I1210 23:11:34.222012    8442 server.go:3166] AskQuestion response for conversation ${ID} step ${step} (1 responses)`,
  quota: `I1210 23:11:37.192691     208 quota_manager.go:69] doRefreshQuota: starting reload (force=false)`,
  terminalGone: `I1210 23:11:45.917487     423 common.go:523] Terminal gone, shutting down`,
};

export const logText = (...lines: string[]) => lines.join("\n") + "\n";
