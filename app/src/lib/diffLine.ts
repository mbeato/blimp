// Shared by Markdown's worker and the private patch viewer. Keep the syntax
// highlighter and its language definitions out of the renderer.
export function diffLineClass(line: string) {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) return "tc";
  if (line.startsWith("@@")) return "tk";
  if (line.startsWith("+")) return "td-add";
  if (line.startsWith("-")) return "td-del";
}
