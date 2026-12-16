import { createRoot } from "react-dom/client";

import "./styles/theme.css";
import "./styles/app.css";
import "./styles/channels.css";

const root = createRoot(document.getElementById("root")!);
if (import.meta.env.MODE === "multiplayer") {
  void import("./MultiplayerApp").then(({ MultiplayerApp }) => root.render(<MultiplayerApp />));
} else {
  void import("./App").then(({ App }) => root.render(<App />));
}
