import { DatabaseSync } from "node:sqlite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { buildIndex } from "./search-index.ts";

const db = new DatabaseSync(":memory:");
const index = buildIndex(db);
db.close();
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __POSTINGS__: JSON.stringify(index) },
});
