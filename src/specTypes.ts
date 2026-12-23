export type SpecPair = { id: string; writer: string; reviewer: string };
export type Result = { decision: string; text: string; unresolved?: string };
export type SpecRun = {
  id: string;
  brief: string;
  pair: string;
  writer: string;
  reviewer: string;
  state: "running" | "accepted" | "revised" | "stopped" | "paused";
  results: Result[];
  reason?: string;
};
