import { hydrateRoot } from "react-dom/client";
import { loadAnalytics } from "./analytics";
import { home } from "./home";
import { Site } from "./Pages";
import "./style.css";

const root = document.getElementById("root");
const path = root?.dataset.route;
if (!root || !path) throw new Error("Missing pre-rendered page root");
hydrateRoot(root, <Site path={path} home={home} />);
loadAnalytics(document, window.location.hostname);
